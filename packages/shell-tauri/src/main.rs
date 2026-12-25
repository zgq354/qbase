#![cfg_attr(windows, windows_subsystem = "windows")]
mod autostart;
mod bootstrap;
mod capabilities;
mod control;
mod daemon;
#[cfg(feature = "desktop")]
mod desktop;
mod diagnostics;
mod keepalive;
mod lifecycle;
mod paths;
mod preferences;
mod picker;
mod transport;
mod tray_menu;
mod window_sizing;
fn main() {
    #[cfg(feature = "desktop")]
    desktop::run()
}
