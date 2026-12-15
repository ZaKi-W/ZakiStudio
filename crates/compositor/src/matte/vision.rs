//! macOS segmentation backend: `VNGeneratePersonSegmentationRequest`.
//!
//! Vision selects the compute device. Two details here come
//! straight from the SDK headers rather than from memory:
//!
//!   * **`VNGeneratePersonSegmentationRequestQualityLevelAccurate` is 0.** This
//!     request has its OWN quality enum (`VNGeneratePersonSegmentationRequest.h`),
//!     unrelated to the generic `VNRequestQualityLevel` where accurate is the
//!     largest value. Assuming the generic one would have selected `Fast` — the
//!     lowest quality — while reading as "accurate" everywhere in the code.
//!   * **The request is a `VNStatefulRequest`** and "may hold on to previous masks
//!     to improve temporal stability". Each worker owns one request,
//!     reused in increasing PTS order. Keep the worker count in the cache version.

use anyhow::{anyhow, bail, Result};
use std::ffi::c_void;
use std::os::raw::{c_char, c_int, c_ulong};
use std::ptr;

use objc::runtime::{Class, Object, BOOL};
// `sel_impl!` is what `msg_send!` expands to for its selector, and it has to be in
// scope alongside it — importing only `msg_send` is the classic objc 0.2 mistake.
use objc::{msg_send, sel, sel_impl};

use super::segment::{AlphaPlane, Segmenter};

/// `'BGRA'` — matches the decoder's output format.
const K_CV_PIXEL_FORMAT_TYPE_32_BGRA: u32 = 0x4247_5241;
/// `'L008'` — 8-bit single component, black is zero. The request's own default.
const K_CV_PIXEL_FORMAT_TYPE_ONE_COMPONENT_8: u32 = 0x4C30_3038;

/// `VNGeneratePersonSegmentationRequestQualityLevelAccurate`.
const QUALITY_LEVEL_ACCURATE: c_ulong = 0;

/// `kCVPixelBufferLock_ReadOnly`.
const K_CV_PIXEL_BUFFER_LOCK_READ_ONLY: u64 = 0x0000_0001;

pub const VISION_ENGINE_ID: &str = "apple-vision";
/// Part of the matte cache key. Bump the trailing revision when the request
/// configuration below changes — NOT for logging or speed work, which would throw
/// away every cached matte in the field for nothing.
pub const VISION_ENGINE_VERSION: &str = "vision-person-segmentation/accurate/2-p4";

// Match the CoreVideo declarations in mac_frames.rs.
type CVPixelBufferRef = *mut c_void;

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    fn CVPixelBufferCreate(
        allocator: *const c_void,
        width: usize,
        height: usize,
        pixel_format_type: u32,
        pixel_buffer_attributes: *const c_void,
        pixel_buffer_out: *mut CVPixelBufferRef,
    ) -> c_int;
    fn CVPixelBufferLockBaseAddress(buffer: CVPixelBufferRef, flags: u64) -> c_int;
    fn CVPixelBufferUnlockBaseAddress(buffer: CVPixelBufferRef, flags: u64) -> c_int;
    fn CVPixelBufferGetBaseAddress(buffer: CVPixelBufferRef) -> *mut c_void;
    fn CVPixelBufferGetBytesPerRow(buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetWidth(buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetHeight(buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferRelease(buffer: CVPixelBufferRef);
}

// Vision is reached entirely through `objc_msgSend`, so nothing in this file
// references a Vision symbol. Without an explicit link directive the framework is
// never loaded and `Class::get("VNGeneratePersonSegmentationRequest")` returns
// None — which is exactly how this failed the first time.
#[link(name = "Vision", kind = "framework")]
extern "C" {}

#[link(name = "Foundation", kind = "framework")]
extern "C" {
    fn objc_autoreleasePoolPush() -> *mut c_void;
    fn objc_autoreleasePoolPop(pool: *mut c_void);
}

pub struct VisionSegmenter {
    /// Kept for the whole run — see the module note on `VNStatefulRequest`.
    request: *mut Object,
    /// Reused across frames: the source size never changes mid-run, and allocating
    /// an IOSurface per frame is pure overhead in a batch job.
    input: CVPixelBufferRef,
    input_width: u32,
    input_height: u32,
}

// SAFETY: the Objective-C objects and the CVPixelBuffer are only touched from the
// thread that owns the segmenter; Vision itself is thread-safe for this usage.
unsafe impl Send for VisionSegmenter {}

impl VisionSegmenter {
    pub fn new() -> Result<VisionSegmenter> {
        unsafe {
            let cls = objc_class("VNGeneratePersonSegmentationRequest")?;
            let request: *mut Object = msg_send![cls, alloc];
            if request.is_null() {
                bail!("VNGeneratePersonSegmentationRequest is unavailable on this OS");
            }
            let request: *mut Object = msg_send![request, init];
            if request.is_null() {
                bail!("VNGeneratePersonSegmentationRequest init failed");
            }
            let _: () = msg_send![request, setQualityLevel: QUALITY_LEVEL_ACCURATE];
            let _: () =
                msg_send![request, setOutputPixelFormat: K_CV_PIXEL_FORMAT_TYPE_ONE_COMPONENT_8];
            Ok(VisionSegmenter {
                request,
                input: ptr::null_mut(),
                input_width: 0,
                input_height: 0,
            })
        }
    }

    /// Ensures `self.input` exists at `width` x `height`.
    unsafe fn ensure_input(&mut self, width: u32, height: u32) -> Result<()> {
        if !self.input.is_null() && self.input_width == width && self.input_height == height {
            return Ok(());
        }
        if !self.input.is_null() {
            CVPixelBufferRelease(self.input);
            self.input = ptr::null_mut();
        }
        let mut buffer: CVPixelBufferRef = ptr::null_mut();
        let status = CVPixelBufferCreate(
            ptr::null_mut(),
            width as usize,
            height as usize,
            K_CV_PIXEL_FORMAT_TYPE_32_BGRA,
            ptr::null_mut(),
            &mut buffer,
        );
        if status != 0 || buffer.is_null() {
            bail!("CVPixelBufferCreate failed (status={status})");
        }
        self.input = buffer;
        self.input_width = width;
        self.input_height = height;
        Ok(())
    }
}

impl Segmenter for VisionSegmenter {
    fn engine_id(&self) -> &'static str {
        VISION_ENGINE_ID
    }

    fn engine_version(&self) -> &'static str {
        VISION_ENGINE_VERSION
    }

    fn segment(&mut self, bgra: &[u8], width: u32, height: u32) -> Result<AlphaPlane> {
        if width == 0 || height == 0 {
            bail!("cannot segment a {width}x{height} frame");
        }
        let expected = (width as usize) * (height as usize) * 4;
        if bgra.len() < expected {
            bail!("frame buffer is {} bytes, expected {expected}", bgra.len());
        }

        unsafe {
            // One pool per frame: `performRequests` returns autoreleased objects, and a
            // long run without draining would grow the process heap frame after frame.
            let pool = objc_autoreleasePoolPush();
            let result = self.segment_in_pool(bgra, width, height);
            objc_autoreleasePoolPop(pool);
            result
        }
    }
}

impl VisionSegmenter {
    unsafe fn segment_in_pool(
        &mut self,
        bgra: &[u8],
        width: u32,
        height: u32,
    ) -> Result<AlphaPlane> {
        self.ensure_input(width, height)?;

        // Copy the decoded BGRA into the CVPixelBuffer, honouring its own row stride —
        // a CVPixelBuffer's bytesPerRow is routinely padded past width*4.
        if CVPixelBufferLockBaseAddress(self.input, 0) != 0 {
            bail!("CVPixelBufferLockBaseAddress failed");
        }
        let base = CVPixelBufferGetBaseAddress(self.input) as *mut u8;
        let stride = CVPixelBufferGetBytesPerRow(self.input);
        if base.is_null() || stride < (width as usize) * 4 {
            CVPixelBufferUnlockBaseAddress(self.input, 0);
            bail!("CVPixelBuffer has no usable base address (stride={stride})");
        }
        let row_bytes = (width as usize) * 4;
        for row in 0..height as usize {
            let src = &bgra[row * row_bytes..(row + 1) * row_bytes];
            ptr::copy_nonoverlapping(src.as_ptr(), base.add(row * stride), row_bytes);
        }
        CVPixelBufferUnlockBaseAddress(self.input, 0);

        let handler_class = objc_class("VNImageRequestHandler")?;
        let handler: *mut Object = msg_send![handler_class, alloc];
        let options: *mut Object = msg_send![objc_class("NSDictionary")?, dictionary];
        let handler: *mut Object =
            msg_send![handler, initWithCVPixelBuffer: self.input options: options];
        if handler.is_null() {
            bail!("VNImageRequestHandler init failed");
        }

        let requests: *mut Object =
            msg_send![objc_class("NSArray")?, arrayWithObject: self.request];
        let mut error: *mut Object = ptr::null_mut();
        let ok: BOOL = msg_send![handler, performRequests: requests error: &mut error];
        // alloc/init retains the handler independently of the per-frame pool.
        // The request owns its results once the synchronous call returns.
        let _: () = msg_send![handler, release];
        if !ok {
            return Err(anyhow!(
                "Vision person segmentation failed: {}",
                describe_ns_error(error)
            ));
        }

        let results: *mut Object = msg_send![self.request, results];
        let count: usize = if results.is_null() {
            0
        } else {
            msg_send![results, count]
        };
        if count == 0 {
            // Not an error: a frame with no person in it legitimately produces no
            // mask. An all-zero plane is the correct answer, and the encoder turns it
            // into a fully transparent frame.
            return Ok(AlphaPlane {
                width: 1,
                height: 1,
                data: vec![0],
            });
        }

        let observation: *mut Object = msg_send![results, objectAtIndex: 0usize];
        // `CF_RETURNS_NOT_RETAINED` — the observation owns it, so no release here.
        let matte: CVPixelBufferRef = msg_send![observation, pixelBuffer];
        if matte.is_null() {
            bail!("Vision returned an observation with no pixel buffer");
        }

        if CVPixelBufferLockBaseAddress(matte, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY) != 0 {
            bail!("CVPixelBufferLockBaseAddress(matte) failed");
        }
        let matte_w = CVPixelBufferGetWidth(matte);
        let matte_h = CVPixelBufferGetHeight(matte);
        let matte_stride = CVPixelBufferGetBytesPerRow(matte);
        let matte_base = CVPixelBufferGetBaseAddress(matte) as *const u8;
        if matte_base.is_null() || matte_w == 0 || matte_h == 0 || matte_stride < matte_w {
            CVPixelBufferUnlockBaseAddress(matte, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
            bail!("Vision matte has no usable planes ({matte_w}x{matte_h}, stride={matte_stride})");
        }
        let mut data = vec![0u8; matte_w * matte_h];
        for row in 0..matte_h {
            let src = std::slice::from_raw_parts(matte_base.add(row * matte_stride), matte_w);
            data[row * matte_w..(row + 1) * matte_w].copy_from_slice(src);
        }
        CVPixelBufferUnlockBaseAddress(matte, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);

        Ok(AlphaPlane {
            width: matte_w as u32,
            height: matte_h as u32,
            data,
        })
    }
}

impl Drop for VisionSegmenter {
    fn drop(&mut self) {
        unsafe {
            if !self.input.is_null() {
                CVPixelBufferRelease(self.input);
                self.input = ptr::null_mut();
            }
            if !self.request.is_null() {
                let _: () = msg_send![self.request, release];
                self.request = ptr::null_mut();
            }
        }
    }
}

/// Looks a class up without panicking.
///
/// `class!` aborts the process when the class is absent, which for a helper means a
/// Rust panic on stderr instead of an `{"type":"error"}` line the parent can show.
fn objc_class(name: &str) -> Result<&'static Class> {
    Class::get(name).ok_or_else(|| {
        anyhow!("Objective-C class {name} is unavailable — is the Vision framework linked?")
    })
}

unsafe fn describe_ns_error(error: *mut Object) -> String {
    if error.is_null() {
        return "no error object".to_string();
    }
    let description: *mut Object = msg_send![error, localizedDescription];
    if description.is_null() {
        return "no description".to_string();
    }
    let utf8: *const c_char = msg_send![description, UTF8String];
    if utf8.is_null() {
        return "unreadable description".to_string();
    }
    std::ffi::CStr::from_ptr(utf8)
        .to_string_lossy()
        .into_owned()
}
