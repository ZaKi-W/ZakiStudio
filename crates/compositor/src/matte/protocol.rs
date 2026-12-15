//! Wire contract between the main process and this helper.
//!
//! Mirror of `electron/matte/helperProtocol.ts` — the request is one JSON
//! argument, events are JSON lines on stdout, control messages arrive on stdin.
//! Both sides are hand-written (different languages), so this file and the
//! TypeScript one are the two halves of ONE contract: a field renamed on one side
//! only shows up as a silently dropped event, never as an error.

use serde::{Deserialize, Serialize};

/// Request, passed as `argv[1]` as a single JSON string.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatteHelperRequest {
    /// Absolute path of the camera file. Read-only; never modified.
    pub input_path: String,
    /// Absolute path to write to. The helper must not write anywhere else.
    pub output_path: String,
    /// Target long edge in pixels; the matte is scaled to it, preserving aspect.
    pub long_edge_px: u32,
    /// Longest GOP the encoder may emit, in frames.
    ///
    /// Short GOP + no B-frames is what keeps the preview's two `<video>` elements
    /// from drifting apart on a seek — see `electron/matte/spec.ts`.
    pub max_gop_frames: u32,
    /// Engine version the parent used to derive the cache key.
    ///
    /// The version exists on both sides of the process boundary and is part of the
    /// cache key, so a silent divergence would keep serving mattes produced by an
    /// engine that no longer exists. Sending it makes the mismatch a loud failure on
    /// the first run instead of wrong pixels forever.
    pub expected_engine_version: String,
}

/// Event written to stdout as one JSON line.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatteHelperEvent {
    Ready {
        engine: String,
        version: String,
    },
    Progress {
        phase: ProgressPhase,
        #[serde(rename = "processedFrames")]
        processed_frames: u64,
        #[serde(rename = "totalFrames")]
        total_frames: u64,
    },
    Done {
        frames: u64,
        width: u32,
        height: u32,
    },
    Cancelled,
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProgressPhase {
    Preparing,
    Processing,
    Finalizing,
}

/// Control message read from stdin.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatteHelperControl {
    Cancel,
}

/// Writes one event as a JSON line and flushes.
///
/// The flush is not optional: the parent reads this stream incrementally to drive
/// a progress bar, and a block-buffered stdout would deliver every event at exit.
pub fn emit(event: &MatteHelperEvent) {
    if let Ok(line) = serde_json::to_string(event) {
        println!("{line}");
        use std::io::Write;
        let _ = std::io::stdout().flush();
    }
}
