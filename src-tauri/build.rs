fn main() {
  tauri_build::build();
  // Tauri's window tests link native dialogs and need Common Controls v6.
  // The app binary already has Tauri's resource manifest, so don't generate
  // a second one there.
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
    && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
  {
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    println!("cargo:rustc-link-arg-bin=rayfin-fabricator=/MANIFEST:NO");
  }
}
