#![cfg_attr(windows, windows_subsystem = "windows")]
mod bootstrap;
mod capabilities;
mod daemon;
mod platform;
mod shell;

fn main() {
    #[cfg(feature = "desktop")]
    shell::run()
}
