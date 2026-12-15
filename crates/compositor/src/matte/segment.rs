//! Segmentation backend seam.
//!
//! One trait, one implementation per platform. Everything else in this module —
//! decoding, encoding, progress, cancellation — is shared, which is what keeps
//! "what does a matte mean" defined once rather than once per engine.

use anyhow::Result;

/// A single-channel alpha mask: 0 = background, 255 = person.
pub struct AlphaPlane {
    pub width: u32,
    pub height: u32,
    /// `width * height` bytes, tightly packed.
    pub data: Vec<u8>,
}

pub trait Segmenter {
    /// Identifier reported to the parent, and part of the matte cache key.
    fn engine_id(&self) -> &'static str;

    /// Version of the model / request configuration. MUST change whenever the
    /// produced alpha would change — it is part of the cache key.
    fn engine_version(&self) -> &'static str;

    /// Segments one BGRA frame. The returned plane may be at any resolution: the
    /// encoder scales it to the output size.
    fn segment(&mut self, bgra: &[u8], width: u32, height: u32) -> Result<AlphaPlane>;
}
