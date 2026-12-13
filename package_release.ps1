<#
  打包 Chrono 便携版：chrono-viewer.exe + chrono-tracker.exe + 配置 + 安装脚本 → 目录 + zip

  用法（在项目根目录执行）:
    pwsh -File .\package_release.ps1                 # 用现有产物打包
    pwsh -File .\package_release.ps1 -Build          # 先重新构建两个 exe 再打包
    pwsh -File .\package_release.ps1 -Out D:\Chrono  # 指定输出目录

  注意：install.ps1 / uninstall.ps1 / 说明书.txt 会以「UTF-8 带 BOM」写出，
  否则干净机器上的 Windows PowerShell 5.1 读中文会乱码。
  .bat 相反，必须「UTF-8 无 BOM + chcp 65001」。
#>
param(
    [switch]$Build,
    [string]$Out = (Join-Path $PSScriptRoot 'output\portable'),
    [string]$Artifacts
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$version = python -B (Join-Path $PSScriptRoot 'tests\verify_version.py')
if ($LASTEXITCODE -ne 0) { throw 'Chrono 版本校验失败' }
Write-Host "== Chrono $version 便携版打包 ==" -ForegroundColor Cyan

# --- 1) 可选：重新构建 ---
if ($Build) {
    if ($Artifacts) { throw '请在 -Build 和 -Artifacts 中选择一个。' }
    Write-Host "[build] PyInstaller 打包 tracker ..." -ForegroundColor Yellow
    python -m PyInstaller --noconfirm (Join-Path $root 'chrono_tracker.spec') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'tracker 构建失败' }

    Write-Host "[build] Tauri 打包 viewer ..." -ForegroundColor Yellow
    cmd /c "`"$root\tauri-viewer\build_chrono.bat`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'viewer 构建失败' }
}

# --- 2) 定位两个 exe ---
. (Join-Path $root 'packaging\archive_helpers.ps1')
$binaries = Find-PackageBinaries $root $Artifacts
$tracker = $binaries.Tracker
$viewer = $binaries.Viewer
$loader = Join-Path (Split-Path -Parent $viewer) 'WebView2Loader.dll'
if (-not (Test-Path -LiteralPath $loader -PathType Leaf)) { throw "缺少 $loader，无法打包。" }
foreach ($binary in $tracker, $viewer) {
    $info = (Get-Item -LiteralPath $binary).VersionInfo
    if ($info.FileVersion -ne $version -or $info.ProductVersion -ne $version) {
        throw "$binary 版本与 $version 不符，请重新构建。"
    }
}

Write-Host "[1/4] tracker = $tracker"
Write-Host "      viewer  = $viewer"

# --- 3) 组装 ---
$Out = Initialize-PackageDirectory $Out @(
    'chrono-tracker.exe', 'chrono-viewer.exe', 'chrono_config.json', 'WebView2Loader.dll',
    'install.ps1', 'uninstall.ps1', 'install.bat', 'uninstall.bat', '说明书.txt'
)

Copy-Item -LiteralPath $tracker -Destination (Join-Path $Out 'chrono-tracker.exe')
Copy-Item -LiteralPath $viewer -Destination (Join-Path $Out 'chrono-viewer.exe')
Copy-Item -LiteralPath (Join-Path $root 'chrono_config.json') -Destination (Join-Path $Out 'chrono_config.json')
Copy-Item -LiteralPath $loader -Destination (Join-Path $Out 'WebView2Loader.dll')

$utf8bom = New-Object System.Text.UTF8Encoding($true)
foreach ($f in 'install.ps1', 'uninstall.ps1', '说明书.txt') {
    $src = Join-Path $root "packaging\$f"
    $text = Get-Content -LiteralPath $src -Raw -Encoding UTF8
    [System.IO.File]::WriteAllText((Join-Path $Out $f), $text, $utf8bom)
}

# install.bat / uninstall.bat 里直接写中文提示。
# 编码必须「UTF-8 无 BOM + chcp 65001」：不带 BOM 且先切代码页，cmd 才认这些字节；
# 实测带 BOM 或 GBK 都会乱码。（.ps1 相反，必须带 BOM，见上面）
$utf8nobom = New-Object System.Text.UTF8Encoding($false)

$installBat = @"
@echo off
chcp 65001 >nul
echo.
echo   Chrono 屏幕时间 - 安装
echo.
echo   这一步会做:
echo     1. 检查这个文件夹能不能写
echo     2. 检查 WebView2 (查看器需要, Win11 自带)
echo     3. 注册开机自启 + 在桌面放一个图标
echo.
echo   别把这个文件夹放进 C:\Program Files, 那里不能写使用记录。
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
"@
[System.IO.File]::WriteAllText((Join-Path $Out 'install.bat'),
    ($installBat -replace "`r?`n", "`r`n"), $utf8nobom)

$uninstallBat = @"
@echo off
chcp 65001 >nul
echo.
echo   Chrono 屏幕时间 - 卸载
echo.
echo   这一步会停掉记录后台, 删掉开机自启和桌面图标。
echo   使用记录 (chrono.db) 不会删, 要彻底清理请手动删掉整个文件夹。
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"
pause
"@
[System.IO.File]::WriteAllText((Join-Path $Out 'uninstall.bat'),
    ($uninstallBat -replace "`r?`n", "`r`n"), $utf8nobom)
Write-Host '[2/4] 已组装文件'

# --- 4) 打 zip ---
$zip = "$Out-portable.zip"
Publish-PackageArchive $Out $zip
Write-Host '[3/4] 已生成 zip'

Write-Host '[4/4] 完成' -ForegroundColor Green
Write-Host ''
Get-ChildItem -LiteralPath $Out | Sort-Object Name |
    Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } } |
    Format-Table -AutoSize
Write-Host ("目录   : {0}" -f $Out)
Write-Host ("压缩包 : {0}  ({1:N1} MB)" -f $zip, ((Get-Item -LiteralPath $zip).Length / 1MB))
