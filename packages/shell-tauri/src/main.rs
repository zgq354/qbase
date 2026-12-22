#![cfg_attr(windows, windows_subsystem = "windows")]
mod autostart;
mod bootstrap;
mod control;
mod daemon;
#[cfg(feature = "desktop")]
mod desktop;
mod keepalive;
mod lifecycle;
mod paths;
mod picker;
mod transport;
fn main() {
    #[cfg(feature = "desktop")]
    desktop::run()
}
