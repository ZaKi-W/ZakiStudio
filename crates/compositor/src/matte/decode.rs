//! Camera decoding for the matte helper.
//!
//! Deliberately SOFTWARE-only, and that is a measured choice rather than a
//! simplification: `pipeline_macos::Decoder` already measured that for the H.264
//! Baseline profile MediaRecorder emits, libavcodec's software decoder is ~13x
//! faster than VideoToolbox (3000 fps vs 215 fps at 1080p60) because the hardware
//! path pays a fixed per-frame latency and an IOSurface allocation, while a trivial
//! profile decodes in hundreds of microseconds across many cores.
//!
//! A matte run is a batch job whose bottleneck is the segmentation model on the
//! Neural Engine, so trading decode throughput for zero-copy would be the wrong
//! direction. It also keeps this module free of any GPU/device dependency, which is
//! what lets the helper be a plain CLI.

use anyhow::{anyhow, bail, Result};
use std::ffi::CString;
use std::ptr;

use crate::ffi;

/// One decoded camera frame, converted to BGRA at the source resolution.
pub struct CameraFrame {
    /// Tightly packed BGRA, `width * height * 4` bytes.
    pub bgra: Vec<u8>,
    /// Presentation timestamp in the source stream's own `time_base`, or `None` when
    /// the container carries none.
    ///
    /// Kept as the RAW value rather than seconds so the encoder can reuse the source
    /// time base verbatim: converting to seconds and back is where a matte silently
    /// drifts half a frame away from the camera it belongs to.
    pub pts: Option<i64>,
}

pub struct CameraDecoder {
    fmt: *mut ffi::AVFormatContext,
    dctx: *mut ffi::AVCodecContext,
    vidx: i32,
    pkt: *mut ffi::AVPacket,
    frame: *mut ffi::AVFrame,
    sws: *mut ffi::SwsContext,
    /// Source format/size the cached `sws` was built for. A mid-stream change
    /// (rare, but legal) invalidates it.
    sws_key: (i32, i32, i32),
    width: i32,
    height: i32,
    time_base: ffi::AVRational,
    fps: f64,
    total_frames_hint: FrameCountHint,
    /// True once the demuxer hit EOF and the decoder was flushed.
    flushed: bool,
}

// SAFETY: every field is an ffmpeg-owned pointer with no thread affinity; the
// decoder is only ever touched from the one thread that owns it.
unsafe impl Send for CameraDecoder {}

impl CameraDecoder {
    pub fn open(path: &str) -> Result<CameraDecoder> {
        unsafe {
            let cpath = CString::new(path)?;
            let mut fmt: *mut ffi::AVFormatContext = ptr::null_mut();
            ffi::averr(
                ffi::avformat_open_input(&mut fmt, cpath.as_ptr(), ptr::null_mut(), ptr::null_mut()),
                "open_input",
            )?;
            ffi::averr(
                ffi::avformat_find_stream_info(fmt, ptr::null_mut()),
                "find_stream_info",
            )?;

            let vidx = ffi::av_find_best_stream(
                fmt,
                ffi::AVMediaType::AVMEDIA_TYPE_VIDEO,
                -1,
                -1,
                ptr::null_mut(),
                0,
            );
            if vidx < 0 {
                bail!("no video stream in {path}");
            }
            let stream = ffi::sn_fmt_stream(fmt, vidx);
            let codecpar = (*stream).codecpar;
            let dec = ffi::avcodec_find_decoder((*codecpar).codec_id);
            if dec.is_null() {
                bail!("no decoder for the camera stream in {path}");
            }
            let dctx = ffi::avcodec_alloc_context3(dec);
            if dctx.is_null() {
                bail!("avcodec_alloc_context3");
            }
            ffi::averr(
                ffi::avcodec_parameters_to_context(dctx, codecpar),
                "params_to_ctx",
            )?;
            ffi::averr(ffi::avcodec_open2(dctx, dec, ptr::null_mut()), "avcodec_open2")?;

            let time_base = (*stream).time_base;
            let fps = stream_fps(stream, dctx);
            let total_frames_hint = stream_frame_count(fmt, stream, fps);

            Ok(CameraDecoder {
                fmt,
                dctx,
                vidx,
                pkt: ffi::av_packet_alloc(),
                frame: ffi::av_frame_alloc(),
                sws: ptr::null_mut(),
                sws_key: (i32::MIN, 0, 0),
                width: (*dctx).width,
                height: (*dctx).height,
                time_base,
                fps,
                total_frames_hint,
                flushed: false,
            })
        }
    }

    pub fn width(&self) -> u32 {
        self.width.max(0) as u32
    }

    pub fn height(&self) -> u32 {
        self.height.max(0) as u32
    }

    pub fn fps(&self) -> f64 {
        self.fps
    }

    /// The source stream's own time base — the one `CameraFrame::pts` is expressed in.
    pub fn time_base(&self) -> ffi::AVRational {
        self.time_base
    }

    /// Progress metadata travels separately from the encoder's frame rate and PTS.
    pub fn total_frames_hint(&self) -> FrameCountHint {
        self.total_frames_hint
    }

    /// Decodes the next frame, or `None` at end of stream.
    /// The caller lends the decoder an empty or recycled allocation for swscale.
    pub fn next_frame(&mut self, mut bgra: Vec<u8>) -> Result<Option<CameraFrame>> {
        unsafe {
            loop {
                let ret = ffi::avcodec_receive_frame(self.dctx, self.frame);
                if ret == 0 {
                    self.convert_to_bgra(&mut bgra)?;
                    let raw = (*self.frame).best_effort_timestamp;
                    let pts = if raw == i64::MIN { None } else { Some(raw) };
                    return Ok(Some(CameraFrame {
                        bgra,
                        pts,
                    }));
                }
                if ret == ffi::AVERROR_EOF {
                    return Ok(None);
                }
                if ret != ffi::AVERROR_EAGAIN {
                    bail!("avcodec_receive_frame failed (ret={ret})");
                }

                // The decoder wants more input.
                if self.flushed {
                    // Already sent the flush packet and still no frame: nothing left.
                    return Ok(None);
                }
                let read = ffi::av_read_frame(self.fmt, self.pkt);
                if read < 0 {
                    if read != ffi::AVERROR_EOF {
                        bail!("av_read_frame failed (ret={read})");
                    }
                    // EOF: flush the
                    // decoder so its trailing frames still come out.
                    self.flushed = true;
                    let flush = ffi::avcodec_send_packet(self.dctx, ptr::null());
                    if flush < 0 && flush != ffi::AVERROR_EOF {
                        bail!("avcodec_send_packet(flush) failed (ret={flush})");
                    }
                    continue;
                }
                if (*self.pkt).stream_index != self.vidx {
                    ffi::av_packet_unref(self.pkt);
                    continue;
                }
                let sent = ffi::avcodec_send_packet(self.dctx, self.pkt);
                ffi::av_packet_unref(self.pkt);
                if sent < 0 && sent != ffi::AVERROR_EAGAIN {
                    bail!("avcodec_send_packet failed (ret={sent})");
                }
            }
        }
    }

    /// Converts the current `self.frame` into the reusable BGRA buffer.
    unsafe fn convert_to_bgra(&mut self, bgra: &mut Vec<u8>) -> Result<()> {
        let src_w = (*self.frame).width;
        let src_h = (*self.frame).height;
        let src_fmt = (*self.frame).format;
        if src_w <= 0 || src_h <= 0 {
            bail!("decoded frame has no dimensions");
        }

        let key = (src_fmt, src_w, src_h);
        if self.sws.is_null() || self.sws_key != key {
            if !self.sws.is_null() {
                ffi::sws_freeContext(self.sws);
            }
            self.sws = ffi::sws_getCachedContext(
                ptr::null_mut(),
                src_w,
                src_h,
                src_fmt as ffi::AVPixelFormat::Type,
                src_w,
                src_h,
                ffi::AVPixelFormat::AV_PIX_FMT_BGRA,
                // Bilinear, not bicubic/lanczos: this is a colour-space conversion at
                // 1:1 scale, where the filter choice does not change the result and the
                // cheaper kernel keeps the batch run moving.
                ffi::SwsFlags::SWS_BILINEAR as i32,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            if self.sws.is_null() {
                return Err(anyhow!("sws_getCachedContext failed for format {src_fmt}"));
            }
            self.sws_key = key;
        }

        let stride = (src_w as usize) * 4;
        let needed = stride * (src_h as usize);
        if bgra.len() != needed {
            bgra.resize(needed, 0);
        }

        let src_data = (*self.frame).data.as_ptr() as *const *const u8;
        let src_stride = (*self.frame).linesize.as_ptr();
        let mut dst_data = [bgra.as_mut_ptr()];
        let dst_stride = [stride as i32];
        let scaled = ffi::sws_scale(
            self.sws,
            src_data,
            src_stride,
            0,
            src_h,
            dst_data.as_mut_ptr() as *const *mut u8,
            dst_stride.as_ptr(),
        );
        if scaled <= 0 {
            bail!("sws_scale failed (ret={scaled})");
        }
        Ok(())
    }
}

impl Drop for CameraDecoder {
    fn drop(&mut self) {
        unsafe {
            if !self.sws.is_null() {
                ffi::sws_freeContext(self.sws);
            }
            if !self.frame.is_null() {
                ffi::av_frame_free(&mut self.frame);
            }
            if !self.pkt.is_null() {
                ffi::av_packet_free(&mut self.pkt);
            }
            if !self.dctx.is_null() {
                ffi::avcodec_free_context(&mut self.dctx);
            }
            if !self.fmt.is_null() {
                ffi::avformat_close_input(&mut self.fmt);
            }
        }
    }
}

fn rational_to_f64(r: ffi::AVRational) -> f64 {
    if r.den == 0 {
        0.0
    } else {
        r.num as f64 / r.den as f64
    }
}

unsafe fn stream_fps(stream: *mut ffi::AVStream, dctx: *mut ffi::AVCodecContext) -> f64 {
    // `avg_frame_rate` is the honest number for a VFR camera file; `r_frame_rate` is
    // the container's tick rate and can be wildly wrong for MediaRecorder output.
    let avg = rational_to_f64((*stream).avg_frame_rate);
    if avg > 0.0 {
        return avg;
    }
    let r = rational_to_f64((*stream).r_frame_rate);
    if r > 0.0 {
        return r;
    }
    let fr = rational_to_f64((*dctx).framerate);
    if fr > 0.0 {
        return fr;
    }
    // Nothing usable: fall back to the default camera cadence.
    30.0
}

#[derive(Clone, Copy)]
pub enum FrameCountHint {
    Fixed(u64),
    Timed {
        start_pts: i64,
        duration_ticks: f64,
        fallback: u64,
    },
}

impl FrameCountHint {
    fn timed(start_pts: i64, duration_ticks: f64, tick: f64, fps: f64) -> Self {
        // Before we have two timestamps, ignore implausible camera frame rates.
        let fallback_fps = if fps > 240.0 { 30.0 } else { fps };
        Self::Timed {
            start_pts,
            duration_ticks,
            fallback: (duration_ticks * tick * fallback_fps).round() as u64,
        }
    }

    /// MediaRecorder WebM can report the 1000 Hz time base as r_frame_rate.
    /// Use actual presentation times for progress, including on variable-rate video.
    pub fn estimate(self, processed: u64, pts: Option<i64>) -> u64 {
        match self {
            Self::Fixed(total) => total,
            Self::Timed {
                start_pts,
                duration_ticks,
                fallback,
            } => {
                let elapsed = pts.unwrap_or(start_pts).saturating_sub(start_pts);
                if elapsed <= 0 || processed <= 1 {
                    return fallback;
                }
                // The first frame is at t=0, so N frames span N-1 intervals.
                let estimate = (processed - 1) as f64 * duration_ticks / elapsed as f64;
                (estimate.round() as u64).max(processed + 1)
            }
        }
    }
}

unsafe fn stream_frame_count(
    fmt: *mut ffi::AVFormatContext,
    stream: *mut ffi::AVStream,
    fps: f64,
) -> FrameCountHint {
    let nb = (*stream).nb_frames;
    if nb > 0 {
        return FrameCountHint::Fixed(nb as u64);
    }
    let tick = rational_to_f64((*stream).time_base);
    if tick <= 0.0 {
        return FrameCountHint::Fixed(0);
    }
    let duration_ticks = if (*stream).duration > 0 {
        (*stream).duration as f64
    } else if (*fmt).duration > 0 {
        // Container duration is in microseconds, independent of the time base.
        (*fmt).duration as f64 / 1_000_000.0 / tick
    } else {
        return FrameCountHint::Fixed(0);
    };
    let start_pts = match (*stream).start_time {
        i64::MIN => 0,
        pts => pts,
    };
    FrameCountHint::timed(start_pts, duration_ticks, tick, fps)
}

#[cfg(test)]
mod tests {
    use super::FrameCountHint;

    #[test]
    fn webm_progress_tracks_elapsed_time_instead_of_millisecond_ticks() {
        let hint = FrameCountHint::timed(0, 15_274.0, 0.001, 1000.0);
        assert_eq!(hint.estimate(1, Some(0)), 458);
        assert_eq!(hint.estimate(228, Some(7_637)), 454);
        assert_eq!(hint.estimate(454, Some(15_214)), 455);
    }

    #[test]
    fn handles_offsets_missing_pts_and_exact_frame_counts() {
        let hint = FrameCountHint::timed(500, 10_000.0, 0.001, 30.0);
        assert_eq!(hint.estimate(301, Some(5_500)), 600);
        assert_eq!(hint.estimate(20, None), 300);
        assert_eq!(FrameCountHint::Fixed(454).estimate(20, Some(600)), 454);
    }
}
