<#
  打包 Chrono 更新包：只有两个新 exe + update.bat/ps1 → 目录 + zip
  对方拿到后：解压 → 双击 update.bat。使用记录不会动。

  用法（在项目根目录执行）:
    pwsh -File .\package_update.ps1                  # 用现有产物
    pwsh -File .\package_update.ps1 -Build           # 先重新构建两个 exe
    pwsh -File .\package_update.ps1 -Out D:\Chrono-更新包
#>
param(
    [switch]$Build,
    [string]$Out = (Join-Path $PSScriptRoot 'output\update'),
    [string]$Artifacts
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

Write-Host "== Chrono 更新包打包 ==" -ForegroundColor Cyan

if ($Build) {
    if ($Artifacts) { throw '请在 -Build 和 -Artifacts 中选择一个。' }
    Write-Host "[build] PyInstaller 打包 tracker ..." -ForegroundColor Yellow
    python -m PyInstaller --noconfirm (Join-Path $root 'chrono_tracker.spec') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'tracker 构建失败' }

    Write-Host "[build] Tauri 打包 viewer ..." -ForegroundColor Yellow
    cmd /c "`"$root\tauri-viewer\build_chrono.bat`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'viewer 构建失败' }
}

# 定位两个 exe（和 package_release.ps1 同一套逻辑）
. (Join-Path $root 'packaging\archive_helpers.ps1')
$binaries = Find-PackageBinaries $root $Artifacts
$tracker = $binaries.Tracker
$viewer = $binaries.Viewer

# 组装
$Out = Initialize-PackageDirectory $Out @(
    'chrono-tracker.exe', 'chrono-viewer.exe', 'WebView2Loader.dll', 'update.ps1', 'update.bat', 'uninstall.ps1'
)
Copy-Item -LiteralPath $tracker -Destination (Join-Path $Out 'chrono-tracker.exe')
Copy-Item -LiteralPath $viewer -Destination (Join-Path $Out 'chrono-viewer.exe')

# 用 MinGW/GNU 工具链编出来的 viewer 是动态链接 WebView2Loader.dll 的（MSVC 版静态链进去）。
# 有就一起打进去，update.ps1 会跟着拷；没有就说明是 MSVC 版，跳过。
$loader = Join-Path (Split-Path -Parent $viewer) 'WebView2Loader.dll'
$packagedLoader = Join-Path $Out 'WebView2Loader.dll'
if (Test-Path -LiteralPath $loader) {
    Copy-Item -LiteralPath $loader -Destination $packagedLoader
    Write-Host '[0/3] 已带上 WebView2Loader.dll（GNU 版 viewer 需要）'
} elseif (Test-Path -LiteralPath $packagedLoader) {
    Remove-Item -LiteralPath $packagedLoader
}

$utf8bom = New-Object System.Text.UTF8Encoding($true)
[IO.File]::WriteAllText((Join-Path $Out 'uninstall.ps1'), [IO.File]::ReadAllText((Join-Path $root 'packaging\uninstall.ps1')), $utf8bom)
$text = Get-Content -LiteralPath (Join-Path $root 'packaging\update.ps1') -Raw -Encoding UTF8
[System.IO.File]::WriteAllText((Join-Path $Out 'update.ps1'), $text, $utf8bom)

# update.bat 里直接写中文提示：必须「UTF-8 无 BOM + chcp 65001」，
# 否则 cmd 会按系统代码页解读这些字节，中文变乱码。
#
# 文案要和 packaging\update.ps1 的新版一致：让用户把文件夹【拖到 update.bat 文件上】，
# 而不是拖进控制台窗口 —— Windows Terminal 在 UAC 关闭的机器上不接受拖放
# （microsoft/terminal#7754，by design），拖进去只会显示禁止符号。
# 拖到 .bat 图标上则由 Explorer 自己把路径当参数传进来，绕开了那个问题。
$bat = @"
@echo off
chcp 65001 >nul
echo.
echo   Chrono 更新包
echo.
echo   如果下面问你「Chrono 文件夹在哪」，请把「Chrono」文件夹用鼠标
echo   拖到 update.bat 这个文件上松手 —— 它会带着路径自己重跑一遍。
echo.
echo   别把文件夹拖进这个黑窗口：Windows Terminal 在关掉 UAC 的机器上
echo   拖进去只会显示禁止符号，那是微软的已知问题，跟更新包无关。
echo.
set "CP=%~1"
if not defined CP goto NOPATH
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" -ChronoPath "%CP%"
goto DONE
:NOPATH
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"
:DONE
pause
"@
[System.IO.File]::WriteAllText((Join-Path $Out 'update.bat'), ($bat -replace "`r?`n", "`r`n"),
    (New-Object System.Text.UTF8Encoding($false)))
Write-Host '[1/3] 已组装更新包'

$zip = "$Out.zip"
Publish-PackageArchive $Out $zip
Write-Host '[2/3] 已生成 zip'

Write-Host '[3/3] 完成' -ForegroundColor Green
Write-Host ''
Get-ChildItem -LiteralPath $Out | Sort-Object Name |
    Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } } |
    Format-Table -AutoSize
Write-Host ("目录   : {0}" -f $Out)
Write-Host ("压缩包 : {0}  ({1:N1} MB)" -f $zip, ((Get-Item -LiteralPath $zip).Length / 1MB))
