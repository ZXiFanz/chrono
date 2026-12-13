fn main() {
    // Match frontendDist in tauri.conf.json, including Vite's hashed assets.
    if !tauri_build::is_dev() {
        println!("cargo:rerun-if-changed=../dist");
    }
    tauri_build::build()
}
