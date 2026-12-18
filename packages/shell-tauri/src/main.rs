#![cfg_attr(windows, windows_subsystem = "windows")]
mod bootstrap;
mod control;
mod daemon;
#[cfg(feature = "desktop")]
mod desktop;
mod lifecycle;
mod paths;
mod transport;
fn main() {
    #[cfg(feature = "desktop")]
    desktop::run()
}
