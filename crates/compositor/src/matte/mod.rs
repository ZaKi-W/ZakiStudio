//! Matte helper — generates the grey-scale alpha video for one camera file.
//!
//! Runs as a separate process driven over stdio by `electron/matte/helperProcess.ts`:
//! the request arrives as one JSON argument, events go out as JSON lines on stdout,
//! a `{"type":"cancel"}` line on stdin stops the run. See `protocol.rs` for the wire
//! contract and `electron/matte/helperProtocol.ts` for its TypeScript half.
//!
//! One decoder and one encoder run in source order. Each segmentation worker
//! owns a request and receives frames in order, with a bounded amount of read-ahead.

pub mod decode;
pub mod encode;
pub mod protocol;
pub mod segment;

#[cfg(target_os = "macos")]
pub mod vision;

use anyhow::{anyhow, bail, Result};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use decode::{CameraDecoder, CameraFrame};
use encode::MatteEncoder;
use protocol::{emit, MatteHelperControl, MatteHelperEvent, MatteHelperRequest, ProgressPhase};
use segment::{AlphaPlane, Segmenter};

/// Longest gap between two progress events. Frames arrive far faster than a progress
/// bar can usefully show, and every event is a line the parent has to parse and
/// forward over IPC.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Mirrors `resolveMatteDimensions` in `electron/matte/spec.ts`.
///
/// The two MUST agree: the TypeScript side uses it to size the shader's outline
/// radius in matte texels, this side uses it to size the file. A divergence would
/// not fail — it would draw the outline at the wrong width.
fn resolve_matte_dimensions(source_w: u32, source_h: u32, long_edge_px: u32) -> (u32, u32) {
    const MIN_LONG_EDGE: u32 = 64;
    const MAX_LONG_EDGE: u32 = 3840;

    let src_w = source_w.max(1);
    let src_h = source_h.max(1);
    let src_long_edge = src_w.max(src_h);
    let requested = long_edge_px.clamp(MIN_LONG_EDGE, MAX_LONG_EDGE);

    // Never upscale: a matte larger than its source carries no information the model
    // produced, and the extra pixels would only cost preview decode time.
    if src_long_edge <= requested {
        return (to_even(src_w), to_even(src_h));
    }
    let scale = requested as f64 / src_long_edge as f64;
    (
        to_even((src_w as f64 * scale).round() as u32),
        to_even((src_h as f64 * scale).round() as u32),
    )
}

/// H.264 4:2:0 subsamples chroma at half resolution on both axes, so an odd dimension
/// has no valid subsampling and the encoder either rejects it or pads silently.
fn to_even(value: u32) -> u32 {
    ((value / 2) * 2).max(2)
}

fn segmenter() -> Result<Box<dyn Segmenter + Send>> {
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(vision::VisionSegmenter::new()?))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(anyhow!(
            "no matte segmentation engine is wired for this platform yet"
        ))
    }
}

/// Entry point for the helper binary. Returns the process exit code.
pub fn run_from_args(args: &[String]) -> Result<i32> {
    let request_json = args
        .get(1)
        .ok_or_else(|| anyhow!("expected a JSON request as argv[1]"))?;
    let request: MatteHelperRequest =
        serde_json::from_str(request_json).map_err(|e| anyhow!("invalid matte request: {e}"))?;

    let cancelled = Arc::new(AtomicBool::new(false));
    spawn_cancel_reader(cancelled.clone());

    let segmenter = segmenter()?;
    if segmenter.engine_version() != request.expected_engine_version {
        bail!(
            "engine version mismatch: the parent expects \"{}\" but this helper is \"{}\". \
             The matte cache key would not change with the engine, so this run is refused \
             rather than publishing a file under a key that no longer identifies it.",
            request.expected_engine_version,
            segmenter.engine_version()
        );
    }
    emit(&MatteHelperEvent::Ready {
        engine: segmenter.engine_id().to_string(),
        version: segmenter.engine_version().to_string(),
    });

    let result = generate(&request, segmenter, &cancelled);

    match result {
        Ok(Outcome::Completed {
            frames,
            width,
            height,
        }) => {
            emit(&MatteHelperEvent::Done {
                frames,
                width,
                height,
            });
            Ok(0)
        }
        Ok(Outcome::Cancelled) => {
            // Remove the half-written file: a `.partial` that survives would be
            // mistaken for progress by the next run on the same key.
            let _ = std::fs::remove_file(&request.output_path);
            emit(&MatteHelperEvent::Cancelled);
            Ok(0)
        }
        Err(error) => {
            let _ = std::fs::remove_file(&request.output_path);
            emit(&MatteHelperEvent::Error {
                message: format!("{error:#}"),
            });
            Ok(1)
        }
    }
}

enum Outcome {
    Completed {
        frames: u64,
        width: u32,
        height: u32,
    },
    Cancelled,
}

fn generate(
    request: &MatteHelperRequest,
    first_segmenter: Box<dyn Segmenter + Send>,
    cancelled: &AtomicBool,
) -> Result<Outcome> {
    emit(&MatteHelperEvent::Progress {
        phase: ProgressPhase::Preparing,
        processed_frames: 0,
        total_frames: 0,
    });

    let mut decoder = CameraDecoder::open(&request.input_path)?;
    let source_w = decoder.width();
    let source_h = decoder.height();
    if source_w == 0 || source_h == 0 {
        bail!("camera file reports no dimensions");
    }
    let (out_w, out_h) = resolve_matte_dimensions(source_w, source_h, request.long_edge_px);

    let mut encoder = MatteEncoder::open(
        &request.output_path,
        out_w,
        out_h,
        decoder.time_base(),
        decoder.fps(),
        request.max_gop_frames,
    )?;

    let progress_hint = decoder.total_frames_hint();
    let mut processed: u64 = 0;
    let mut last_progress = Instant::now();

    let workers = 4;
    let mut engines = vec![first_segmenter];
    for _ in 1..workers {
        engines.push(segmenter()?);
    }
    let segments = engines
        .into_iter()
        .map(|mut engine| move |bgra: &[u8]| engine.segment(bgra, source_w, source_h))
        .collect();
    run_pipeline(
        cancelled,
        |buffer| decoder.next_frame(buffer),
        segments,
        |alpha, pts| {
            encoder.write(&alpha.data, alpha.width, alpha.height, pts)?;
            processed += 1;
            if last_progress.elapsed() >= PROGRESS_INTERVAL {
                last_progress = Instant::now();
                emit(&MatteHelperEvent::Progress {
                    phase: ProgressPhase::Processing,
                    processed_frames: processed,
                    total_frames: progress_hint.estimate(processed, pts),
                });
            }
            Ok(())
        },
    )?;

    if cancelled.load(Ordering::Relaxed) {
        return Ok(Outcome::Cancelled);
    }

    emit(&MatteHelperEvent::Progress {
        phase: ProgressPhase::Finalizing,
        processed_frames: processed,
        total_frames: processed,
    });
    encoder.finish()?;

    Ok(Outcome::Completed {
        frames: encoder.frames_written(),
        width: out_w,
        height: out_h,
    })
}

/// Dispatch and collect in the same round-robin order. Even if one worker
/// stalls, results cannot accumulate or overtake earlier presentation times.
/// Each worker shares two reusable BGRA allocations with the single decoder.
fn run_pipeline(
    cancelled: &AtomicBool,
    mut decode: impl FnMut(Vec<u8>) -> Result<Option<CameraFrame>> + Send,
    segments: Vec<impl FnMut(&[u8]) -> Result<AlphaPlane> + Send>,
    mut encode: impl FnMut(AlphaPlane, Option<i64>) -> Result<()>,
) -> Result<()> {
    use std::sync::mpsc::sync_channel;

    if segments.is_empty() {
        bail!("matte pipeline requires at least one segmenter");
    }

    std::thread::scope(|scope| {
        let mut inputs = Vec::new();
        let mut outputs = Vec::new();
        let mut workers = Vec::new();
        for mut segment in segments {
            let (recycle, buffers) = sync_channel(2);
            let (decoded, frames) = sync_channel::<CameraFrame>(1);
            let (masks, pending) = sync_channel(1);
            for _ in 0..2 {
                recycle.send(Vec::new()).expect("decoder receiver exists");
            }
            inputs.push((buffers, decoded));
            outputs.push(pending);
            workers.push(scope.spawn(move || -> Result<()> {
                for frame in frames {
                    if cancelled.load(Ordering::Relaxed) {
                        break;
                    }
                    let alpha = segment(&frame.bgra)?;
                    // EOF can close the recycle channel before the last mask.
                    let _ = recycle.send(frame.bgra);
                    if masks.send((alpha, frame.pts)).is_err() {
                        break;
                    }
                }
                Ok(())
            }));
        }

        let reader = scope.spawn(move || -> Result<()> {
            for (buffers, decoded) in inputs.iter().cycle() {
                let Ok(buffer) = buffers.recv() else { break };
                if cancelled.load(Ordering::Relaxed) {
                    break;
                }
                let Some(frame) = decode(buffer)? else { break };
                if decoded.send(frame).is_err() {
                    break;
                }
            }
            Ok(())
        });

        // The next expected worker disconnecting marks EOF, including when
        // the last group has fewer frames than workers. Check all worker
        // results to distinguish this from a decoder or segmentation error.
        let mut result = Ok(());
        for pending in outputs.iter().cycle() {
            let Ok((alpha, pts)) = pending.recv() else {
                break;
            };
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            if let Err(error) = encode(alpha, pts) {
                result = Err(error);
                break;
            }
        }
        // Wake blocked senders before joining, including on encoder failure.
        drop(outputs);
        for worker in workers {
            result = result.and(
                worker
                    .join()
                    .map_err(|_| anyhow!("matte segmenter panicked"))?,
            );
        }
        result.and(
            reader
                .join()
                .map_err(|_| anyhow!("matte decoder panicked"))?,
        )
    })
}

/// Reads control messages from stdin and raises the cancel flag.
///
/// A dedicated thread because the main loop only ever checks the flag between
/// frames: blocking on stdin in the main thread would stall the run until the
/// parent wrote something.
fn spawn_cancel_reader(cancelled: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(MatteHelperControl::Cancel) =
                serde_json::from_str::<MatteHelperControl>(trimmed)
            {
                cancelled.store(true, Ordering::Relaxed);
                // Keep reading: the parent closes stdin right after, and exiting the
                // thread early would leave the pipe unread.
            }
        }
    });
}

/// Thin binary wrapper around [`run_from_args`].
pub fn main_entry() -> ! {
    let args: Vec<String> = std::env::args().collect();
    let code = match run_from_args(&args) {
        Ok(code) => code,
        Err(error) => {
            emit(&MatteHelperEvent::Error {
                message: format!("{error:#}"),
            });
            1
        }
    };
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_mask(bgra: &[u8]) -> Result<AlphaPlane> {
        Ok(AlphaPlane {
            width: 1,
            height: 1,
            data: vec![bgra[0]],
        })
    }

    #[test]
    fn pipeline_recycles_buffers_and_preserves_frame_order_and_raw_timestamps() {
        // Make the first mask wait for the second worker: serial work or
        // blindly accepting whichever result arrives first would fail.
        let (tx, rx) = std::sync::mpsc::channel();
        let rx = std::sync::Mutex::new(rx);
        let segment = |bgra: &[u8]| {
            match bgra[0] {
                0 => rx.lock().unwrap().recv_timeout(Duration::from_secs(5))?,
                1 => tx.send(())?,
                _ => (),
            }
            test_mask(bgra)
        };
        let timestamps = [Some(45), Some(79), None, Some(145), Some(190)];
        let mut index = 0;
        let mut allocations = 0;
        let mut output = Vec::new();
        run_pipeline(
            &AtomicBool::new(false),
            |mut bgra| {
                let Some(&pts) = timestamps.get(index) else {
                    return Ok(None);
                };
                if bgra.is_empty() {
                    allocations += 1;
                }
                bgra.resize(4, 0);
                bgra[0] = index as u8;
                index += 1;
                Ok(Some(CameraFrame { bgra, pts }))
            },
            vec![segment; 2],
            |alpha, pts| {
                output.push((alpha.data[0], pts));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(allocations, 4);
        assert_eq!(
            output,
            vec![
                (0, Some(45)),
                (1, Some(79)),
                (2, None),
                (3, Some(145)),
                (4, Some(190))
            ]
        );
    }

    #[test]
    fn pipeline_drains_short_input_even_when_some_workers_receive_nothing() {
        for workers in [1, 4] {
            let mut input = Some(173);
            let mut output = Vec::new();
            run_pipeline(
                &AtomicBool::new(false),
                |mut bgra| {
                    Ok(input.take().map(|value| {
                        bgra.resize(4, value);
                        CameraFrame { bgra, pts: Some(1) }
                    }))
                },
                vec![test_mask; workers],
                |alpha, _| {
                    output.push(alpha.data[0]);
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(output, [173]);
        }
    }

    #[test]
    fn pipeline_propagates_each_stage_error_and_unblocks_other_workers() {
        for stage in ["decode", "segment", "encode"] {
            let result = run_pipeline(
                &AtomicBool::new(false),
                |mut bgra| {
                    if stage == "decode" {
                        bail!("decode");
                    }
                    bgra.resize(4, 0);
                    Ok(Some(CameraFrame { bgra, pts: None }))
                },
                vec![
                    |bgra: &[u8]| {
                        if stage == "segment" {
                            bail!("segment");
                        }
                        test_mask(bgra)
                    };
                    4
                ],
                |_, _| bail!("encode"),
            );
            assert_eq!(result.unwrap_err().to_string(), stage);
        }
    }

    #[test]
    fn pipeline_stops_on_cancellation_without_writing_pending_masks() {
        let cancelled = AtomicBool::new(false);
        run_pipeline(
            &cancelled,
            |mut bgra| {
                bgra.resize(4, 0);
                Ok(Some(CameraFrame { bgra, pts: None }))
            },
            vec![
                |bgra: &[u8]| {
                    cancelled.store(true, Ordering::Relaxed);
                    test_mask(bgra)
                };
                4
            ],
            |_, _| bail!("unexpected frame after cancellation"),
        )
        .unwrap();
    }

    #[test]
    fn keeps_the_source_size_when_it_is_already_within_the_target() {
        assert_eq!(resolve_matte_dimensions(1280, 720, 1280), (1280, 720));
        assert_eq!(resolve_matte_dimensions(640, 480, 1280), (640, 480));
    }

    #[test]
    fn scales_the_long_edge_down_preserving_the_aspect_ratio() {
        assert_eq!(resolve_matte_dimensions(1920, 1080, 1280), (1280, 720));
        assert_eq!(resolve_matte_dimensions(3840, 2160, 1280), (1280, 720));
        // Portrait camera: the long edge is the height.
        assert_eq!(resolve_matte_dimensions(1080, 1920, 1280), (720, 1280));
    }

    #[test]
    fn clamps_a_requested_long_edge_into_the_supported_range() {
        let (w, _) = resolve_matte_dimensions(3840, 2160, 1);
        assert!(w >= 64);
        let (w, _) = resolve_matte_dimensions(7680, 4320, 999_999);
        assert!(w <= 3840);
    }

    #[test]
    fn always_returns_even_dimensions() {
        for (sw, sh, long) in [
            (1921, 1081, 1280),
            (1366, 768, 1000),
            (777, 555, 300),
            (3, 3, 64),
        ] {
            let (w, h) = resolve_matte_dimensions(sw, sh, long);
            assert_eq!(w % 2, 0, "width {w} from {sw}x{sh}@{long}");
            assert_eq!(h % 2, 0, "height {h} from {sw}x{sh}@{long}");
            assert!(w >= 2 && h >= 2);
        }
    }

    #[test]
    fn survives_a_degenerate_source_size() {
        assert_eq!(resolve_matte_dimensions(0, 0, 1280), (2, 2));
    }
}
