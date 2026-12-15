//! `openscreen-vision-matte-helper` — generates the grey-scale alpha video for one
//! camera file.
//!
//! Spawned by `electron/matte/helperProcess.ts`; see `matte::protocol` for the wire
//! contract. All logic lives in the library so it can reuse this crate's ffmpeg
//! bindings and so the platform backend stays swappable.

fn main() {
    openscreen_compositor::matte::main_entry();
}
