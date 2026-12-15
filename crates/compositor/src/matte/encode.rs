//! Matte encoding: grey-scale alpha as an H.264 yuv420p stream.
//!
//! The output contract is defined once in `electron/matte/spec.ts`; this is its
//! writing half:
//!
//!   * **Y carries the alpha**, in BT.709 LIMITED range (16..235) — the same range
//!     every other video this app decodes uses, so the renderers read it through the
//!     `yuv709_limited` Y normalisation they already have and no second colour
//!     convention exists to get wrong.
//!   * **U and V are constant 128.** Alpha has no colour; neutral chroma keeps the
//!     encoder from spending bits on it and keeps a decoder's chroma upsampling from
//!     bleeding into the luma it is derived from.
//!   * **No B-frames, short GOP.** Baseline profile enforces the first structurally
//!     (Baseline has no B-frames at all), which is a stronger guarantee than hoping
//!     the encoder honours `max_b_frames`. The second is what keeps the preview's two
//!     `<video>` elements from drifting apart on a seek.

use anyhow::{bail, Result};
use std::ffi::CString;
use std::ptr;

use crate::ffi;

/// H.264 Baseline: no B-frames, by definition of the profile.
const FF_PROFILE_H264_BASELINE: i32 = 66;

pub struct MatteEncoder {
    octx: *mut ffi::AVFormatContext,
    ectx: *mut ffi::AVCodecContext,
    ostream: *mut ffi::AVStream,
    pkt: *mut ffi::AVPacket,
    frame: *mut ffi::AVFrame,
    sws: *mut ffi::SwsContext,
    sws_key: (i32, i32),
    /// Scratch for the scaled alpha plane before it is written into the Y rows.
    alpha: Vec<u8>,
    width: i32,
    height: i32,
    time_base: ffi::AVRational,
    fps: f64,
    frames_written: u64,
    last_input_pts: Option<i64>,
    last_written_dts: Option<i64>,
}

// SAFETY: ffmpeg-owned pointers with no thread affinity; the encoder is only ever
// touched from the thread that owns it.
unsafe impl Send for MatteEncoder {}

impl MatteEncoder {
    /// Opens the output and writes the container header.
    ///
    /// `time_base` must be the SOURCE stream's, and `write` must be fed that
    /// source's raw pts — reusing both verbatim is what keeps a matte frame locked
    /// to the camera frame it was derived from.
    pub fn open(
        output_path: &str,
        width: u32,
        height: u32,
        time_base: ffi::AVRational,
        fps: f64,
        max_gop_frames: u32,
    ) -> Result<MatteEncoder> {
        if width < 2 || height < 2 {
            bail!("matte dimensions must be at least 2x2 (got {width}x{height})");
        }
        let (w, h) = (width as i32, height as i32);
        let fps = if fps > 0.0 { fps } else { 30.0 };
        let time_base = if time_base.num > 0 && time_base.den > 0 {
            time_base
        } else {
            ffi::AVRational { num: 1, den: 90_000 }
        };

        unsafe {
            let cpath = CString::new(output_path)?;
            // The container is named EXPLICITLY. `output_path` ends in `.mp4.partial`
            // (the service renames it only after the file is known good), and ffmpeg
            // guesses the muxer from the extension — so leaving this to detection
            // fails on every single run with "Unable to choose an output format".
            let cformat = CString::new("mp4")?;
            let mut octx: *mut ffi::AVFormatContext = ptr::null_mut();
            ffi::averr(
                ffi::avformat_alloc_output_context2(
                    &mut octx,
                    ptr::null(),
                    cformat.as_ptr(),
                    cpath.as_ptr(),
                ),
                "alloc_output_context2",
            )?;
            if octx.is_null() {
                bail!("avformat_alloc_output_context2 produced no context");
            }

            // VideoToolbox is the only H.264 encoder in the vendored LGPL build (no
            // libx264 / libopenh264 — those come in with --enable-gpl, which this
            // project refuses). Name it explicitly rather than resolving AV_CODEC_ID_H264,
            // so a future build that gains a software encoder does not silently change
            // the matte's characteristics.
            let cname = CString::new("h264_videotoolbox")?;
            let enc = ffi::avcodec_find_encoder_by_name(cname.as_ptr());
            if enc.is_null() {
                bail!("this ffmpeg build has no h264_videotoolbox encoder");
            }
            let ectx = ffi::avcodec_alloc_context3(enc);
            if ectx.is_null() {
                bail!("avcodec_alloc_context3");
            }

            (*ectx).width = w;
            (*ectx).height = h;
            (*ectx).pix_fmt = ffi::AVPixelFormat::AV_PIX_FMT_YUV420P;
            (*ectx).time_base = time_base;
            (*ectx).framerate = ffi::AVRational {
                num: fps.round().max(1.0) as i32,
                den: 1,
            };
            (*ectx).profile = FF_PROFILE_H264_BASELINE;
            // Belt and braces: Baseline already forbids B-frames, but an encoder that
            // ignored the profile would still have to honour this.
            (*ectx).max_b_frames = 0;
            (*ectx).gop_size = max_gop_frames.max(1) as i32;
            // A matte is a smooth single-channel field; it needs far less than the
            // camera it came from. This is a ceiling, not a target — the encoder
            // spends what the content needs.
            (*ectx).bit_rate = (((w as i64) * (h as i64) * (fps as i64)) / 16).max(200_000);
            (*ectx).flags |= ffi::AV_CODEC_FLAG_GLOBAL_HEADER as i32;
            // Tag the stream so a decoder does not guess: the renderers assume limited
            // range BT.709, and an untagged stream is free to be interpreted as full
            // range by some players.
            (*ectx).color_range = ffi::AVColorRange::AVCOL_RANGE_MPEG;
            (*ectx).colorspace = ffi::AVColorSpace::AVCOL_SPC_BT709;
            (*ectx).color_primaries = ffi::AVColorPrimaries::AVCOL_PRI_BT709;
            (*ectx).color_trc = ffi::AVColorTransferCharacteristic::AVCOL_TRC_BT709;

            ffi::averr(ffi::avcodec_open2(ectx, enc, ptr::null_mut()), "avcodec_open2")?;

            let ostream = ffi::avformat_new_stream(octx, ptr::null());
            if ostream.is_null() {
                bail!("avformat_new_stream");
            }
            ffi::averr(
                ffi::avcodec_parameters_from_context((*ostream).codecpar, ectx),
                "params_from_ctx",
            )?;
            (*ostream).time_base = (*ectx).time_base;

            let mut pb: *mut ffi::AVIOContext = ptr::null_mut();
            ffi::averr(
                ffi::avio_open(&mut pb, cpath.as_ptr(), ffi::AVIO_FLAG_WRITE as i32),
                "avio_open",
            )?;
            ffi::sn_fmt_set_pb(octx, pb);

            ffi::averr(
                ffi::avformat_write_header(octx, ptr::null_mut()),
                "write_header",
            )?;

            let frame = ffi::av_frame_alloc();
            if frame.is_null() {
                bail!("av_frame_alloc");
            }
            (*frame).format = ffi::AVPixelFormat::AV_PIX_FMT_YUV420P as i32;
            (*frame).width = w;
            (*frame).height = h;
            ffi::averr(ffi::av_frame_get_buffer(frame, 32), "av_frame_get_buffer")?;

            Ok(MatteEncoder {
                octx,
                ectx,
                ostream,
                pkt: ffi::av_packet_alloc(),
                frame,
                sws: ptr::null_mut(),
                sws_key: (0, 0),
                alpha: Vec::new(),
                width: w,
                height: h,
                time_base,
                fps,
                frames_written: 0,
                last_input_pts: None,
                last_written_dts: None,
            })
        }
    }

    pub fn frames_written(&self) -> u64 {
        self.frames_written
    }

    /// Appends one alpha plane.
    ///
    /// `alpha` is `src_w * src_h` bytes, one per pixel, 0 = background / 255 =
    /// person. It is scaled to the output size here, so the segmenter is free to
    /// return whatever resolution its model produced.
    pub fn write(&mut self, alpha: &[u8], src_w: u32, src_h: u32, pts: Option<i64>) -> Result<()> {
        if src_w == 0 || src_h == 0 {
            bail!("alpha plane has no dimensions");
        }
        if alpha.len() < (src_w as usize) * (src_h as usize) {
            bail!(
                "alpha plane is {} bytes, expected {}",
                alpha.len(),
                (src_w as usize) * (src_h as usize)
            );
        }

        unsafe {
            self.scale_alpha(alpha, src_w as i32, src_h as i32)?;
            ffi::averr(
                ffi::av_frame_make_writable(self.frame),
                "av_frame_make_writable",
            )?;

            let w = self.width as usize;
            let h = self.height as usize;
            let y_stride = (*self.frame).linesize[0] as usize;
            let u_stride = (*self.frame).linesize[1] as usize;
            let v_stride = (*self.frame).linesize[2] as usize;
            let y = (*self.frame).data[0];
            let u = (*self.frame).data[1];
            let v = (*self.frame).data[2];
            if y.is_null() || u.is_null() || v.is_null() {
                bail!("matte frame has no planes");
            }

            // Y: map 0..255 onto limited-range 16..235 so the renderers' existing
            // `(y*255 - 16) / 219` normalisation recovers the alpha they expect.
            for row in 0..h {
                let src = &self.alpha[row * w..(row + 1) * w];
                let dst = std::slice::from_raw_parts_mut(y.add(row * y_stride), w);
                for (d, a) in dst.iter_mut().zip(src.iter()) {
                    *d = 16 + ((*a as u32 * 219 + 127) / 255) as u8;
                }
            }

            // Neutral chroma. Both planes are half resolution.
            let chroma_rows = h.div_ceil(2);
            let chroma_cols = w.div_ceil(2);
            for row in 0..chroma_rows {
                let u_row = std::slice::from_raw_parts_mut(u.add(row * u_stride), chroma_cols);
                let v_row = std::slice::from_raw_parts_mut(v.add(row * v_stride), chroma_cols);
                u_row.fill(128);
                v_row.fill(128);
            }

            let mut frame_pts = match pts {
                Some(p) if p >= 0 => p,
                _ => self.synthesised_pts(),
            };
            if let Some(prev) = self.last_input_pts {
                if frame_pts <= prev {
                    frame_pts = prev + 1;
                }
            }
            self.last_input_pts = Some(frame_pts);
            (*self.frame).pts = frame_pts;
            // The source time base is reused verbatim, so no rescale is needed.
            (*self.frame).time_base = self.time_base;

            ffi::averr(ffi::avcodec_send_frame(self.ectx, self.frame), "send_frame")?;
            self.drain()?;
            self.frames_written += 1;
        }
        Ok(())
    }

    /// Flushes the encoder and finalises the container.
    pub fn finish(&mut self) -> Result<()> {
        unsafe {
            let ret = ffi::avcodec_send_frame(self.ectx, ptr::null());
            if ret < 0 && ret != ffi::AVERROR_EOF {
                bail!("send_frame(flush) failed (ret={ret})");
            }
            self.drain()?;
            ffi::averr(ffi::av_write_trailer(self.octx), "write_trailer")?;
        }
        Ok(())
    }

    /// A pts for a source that carried none, in the encoder's own time base.
    ///
    /// Only correct for a sequential run, which is exactly what a matte generation
    /// is — the helper never seeks.
    unsafe fn synthesised_pts(&self) -> i64 {
        let seconds = self.frames_written as f64 / self.fps;
        let tb = rational_to_f64(self.time_base);
        if tb <= 0.0 {
            return self.frames_written as i64;
        }
        (seconds / tb).round() as i64
    }

    unsafe fn scale_alpha(&mut self, alpha: &[u8], src_w: i32, src_h: i32) -> Result<()> {
        let key = (src_w, src_h);
        if self.sws.is_null() || self.sws_key != key {
            if !self.sws.is_null() {
                ffi::sws_freeContext(self.sws);
            }
            self.sws = ffi::sws_getCachedContext(
                ptr::null_mut(),
                src_w,
                src_h,
                ffi::AVPixelFormat::AV_PIX_FMT_GRAY8,
                self.width,
                self.height,
                ffi::AVPixelFormat::AV_PIX_FMT_GRAY8,
                // Bilinear: the matte is upscaled from a model-resolution mask, and a
                // sharper kernel would only sharpen the model's own stair-stepping.
                ffi::SwsFlags::SWS_BILINEAR as i32,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            if self.sws.is_null() {
                bail!("sws_getCachedContext failed for the alpha plane");
            }
            self.sws_key = key;
        }

        let needed = (self.width as usize) * (self.height as usize);
        if self.alpha.len() != needed {
            self.alpha.resize(needed, 0);
        }

        let src_data = [alpha.as_ptr()];
        let src_stride = [src_w];
        let mut dst_data = [self.alpha.as_mut_ptr()];
        let dst_stride = [self.width];
        let scaled = ffi::sws_scale(
            self.sws,
            src_data.as_ptr(),
            src_stride.as_ptr(),
            0,
            src_h,
            dst_data.as_mut_ptr() as *const *mut u8,
            dst_stride.as_ptr(),
        );
        if scaled <= 0 {
            bail!("sws_scale failed for the alpha plane (ret={scaled})");
        }
        Ok(())
    }

    unsafe fn drain(&mut self) -> Result<()> {
        loop {
            let ret = ffi::avcodec_receive_packet(self.ectx, self.pkt);
            if ret == ffi::AVERROR_EAGAIN || ret == ffi::AVERROR_EOF {
                return Ok(());
            }
            if ret < 0 {
                bail!("avcodec_receive_packet failed (ret={ret})");
            }
            ffi::av_packet_rescale_ts(self.pkt, (*self.ectx).time_base, (*self.ostream).time_base);
            // FFmpeg defines AV_NOPTS_VALUE as (int64_t)0x8000000000000000 == i64::MIN.
            let nopts = i64::MIN;
            if (*self.pkt).pts == nopts && (*self.pkt).dts != nopts {
                (*self.pkt).pts = (*self.pkt).dts;
            } else if (*self.pkt).dts == nopts && (*self.pkt).pts != nopts {
                (*self.pkt).dts = (*self.pkt).pts;
            }
            if (*self.pkt).dts != nopts {
                if let Some(prev_dts) = self.last_written_dts {
                    if (*self.pkt).dts <= prev_dts {
                        (*self.pkt).dts = prev_dts + 1;
                    }
                }
                if (*self.pkt).pts != nopts && (*self.pkt).pts < (*self.pkt).dts {
                    (*self.pkt).pts = (*self.pkt).dts;
                }
                self.last_written_dts = Some((*self.pkt).dts);
            }
            (*self.pkt).stream_index = (*self.ostream).index;
            let written = ffi::av_interleaved_write_frame(self.octx, self.pkt);
            ffi::av_packet_unref(self.pkt);
            if written < 0 {
                bail!("av_interleaved_write_frame failed (ret={written})");
            }
        }
    }
}

impl Drop for MatteEncoder {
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
            if !self.ectx.is_null() {
                ffi::avcodec_free_context(&mut self.ectx);
            }
            if !self.octx.is_null() {
                let mut pb = ffi::sn_fmt_get_pb(self.octx);
                if !pb.is_null() {
                    ffi::avio_closep(&mut pb);
                }
                ffi::avformat_free_context(self.octx);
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
