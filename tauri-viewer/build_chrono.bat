@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "PATH=C:\msys64\mingw64\bin;%USERPROFILE%\.cargo\bin;%PATH%"
set "RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-gnu"
set "CARGO_TARGET_DIR=%CD%\src-tauri\target"
if /i "%~1"=="dev" (
  call npm run tauri dev
  exit /b
)
set "PROFILE=release"
if /i "%~1"=="fast" set "PROFILE=release-fast"
call npm run build || exit /b 1
cargo build --locked --offline --manifest-path src-tauri\Cargo.toml --profile %PROFILE% --features tauri/custom-protocol || exit /b 1
if not exist "%CARGO_TARGET_DIR%\%PROFILE%\WebView2Loader.dll" exit /b 1
echo Built "%CARGO_TARGET_DIR%\%PROFILE%\chrono-viewer.exe"
