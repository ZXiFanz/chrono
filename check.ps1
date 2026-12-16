param([switch]$Bench)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:PATH = "C:\msys64\mingw64\bin;$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
$env:CARGO_TARGET_DIR = "$PSScriptRoot\tauri-viewer\src-tauri\target"
$deps = "$PSScriptRoot\..\chrono-work\python-deps"
if (Test-Path $deps) {
    $env:PYTHONPATH = "$deps;$deps\win32;$deps\win32\lib;$deps\Pythonwin"
    $env:PATH = "$deps\pywin32_system32;$env:PATH"
}
$env:PYTHONUTF8 = '1'
$env:CHRONO_DB = $null
New-Item -ItemType Directory -Force "$PSScriptRoot/../Chrono-releases" | Out-Null
Push-Location $PSScriptRoot
try {
    python -B tests/verify_version.py
    if ($LASTEXITCODE -ne 0) { throw 'Chrono version check failed' }
    python -B tests/python_suite.py
    Set-Location tauri-viewer
    npm.cmd test
    npm.cmd run build
    # GNU 单元测试程序没有产品窗口的 Common Controls v6 清单。
    $messages = cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --lib --no-run --message-format=json
    $test = $messages | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.executable -and $_.profile.test } | Select-Object -ExpandProperty executable
    if (!$test) { throw 'No Rust test executable' }
    $loader = Join-Path $env:CARGO_TARGET_DIR 'debug\WebView2Loader.dll'
    if (!(Test-Path -LiteralPath $loader -PathType Leaf)) { throw 'Missing test WebView2Loader.dll' }
    Copy-Item -LiteralPath $loader -Destination (Split-Path $test -Parent) -Force
    $runner = "$env:CARGO_TARGET_DIR\debug\chrono-check.exe"
    Copy-Item -LiteralPath $test -Destination $runner -Force
    python -B -c "import sys; from PyInstaller.utils.win32 import winmanifest as w; w.write_manifest_to_executable(sys.argv[1],w.create_application_manifest())" $runner
    & $runner

    node verify-glass.cjs
    node verify-purge.cjs
    node verify-motion.cjs dist
    node ../tests/refresh.cjs dist
    node ../tests/tip.cjs dist
    node ../tests/period.cjs dist
    node ../tests/motion.cjs new --trend
    node ../tests/motion.cjs new --diagnostics
    if ($Bench) {
        node ../tests/motion.cjs old new new old
        node ../tests/motion.cjs new old old new --cpu=4
    } else { node ../tests/motion.cjs new }
} finally { Pop-Location }


