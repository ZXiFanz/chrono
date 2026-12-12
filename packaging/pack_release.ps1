# 打"给别人用"的 Chrono 完整包（正常版）。
#
# 和 v3 的区别：
#   1. 日期改成参数（v3 把 20260929 写死在脚本里，每次都得手改）
#   2. 桌面产物带上日期，另外保留一个不带日期的稳定名
#   3. 发出去的 chrono_config.json 里清空 games / game_hints —— v3 会把开发者自己那
#      11 款游戏一起发给别人。现在「游戏」名单由 gamedetect 在【对方机器】上扫出来
#      （Windows GameConfigStore + 对方自己的 Steam 清单），不该带我们的。
#
# 前置：先运行本项目 package_release.ps1 和 package_update.ps1。
param(
    [string]$Stamp = '',
    [string]$Desk = ''
)
$ErrorActionPreference = 'Stop'
if (-not $Stamp) { $Stamp = Get-Date -Format 'yyyyMMdd' }
if ($Stamp -notmatch '^\d{8}$') { throw 'Stamp 必须使用 yyyyMMdd 格式。' }
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'output'
$portable = Join-Path $out 'portable'
$update = Join-Path $out 'update'
if (-not $Desk) { $Desk = Join-Path $out 'archives' }
[void][IO.Directory]::CreateDirectory($Desk)
$pkg = Join-Path $out "Chrono-给朋友-$Stamp"
$zip = "$pkg.zip"
$deskZip = Join-Path $Desk "Chrono-给朋友-$Stamp.zip"
$deskStable = Join-Path $Desk 'Chrono-给朋友.zip'

Write-Host "== Chrono 完整包 v4 ($Stamp) ==" -ForegroundColor Cyan
. (Join-Path $PSScriptRoot 'archive_helpers.ps1')
$bins = Find-PackageBinaries $root
$pkg = Initialize-PackageDirectory $pkg @(
    'chrono-viewer.exe', 'chrono-tracker.exe', 'chrono_config.json', 'WebView2Loader.dll',
    'install.bat', 'install.ps1', 'uninstall.bat', 'uninstall.ps1', 'update.bat', 'update.ps1',
    'install-webview2.bat', '说明书.txt', 'SHA256.txt'
)

Copy-Item -LiteralPath $bins.Viewer,$bins.Tracker -Destination $pkg -Force
Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $bins.Viewer) 'WebView2Loader.dll') -Destination $pkg -Force
foreach ($f in 'chrono_config.json', '说明书.txt', 'install.bat', 'install.ps1', 'uninstall.bat', 'uninstall.ps1') {
    Copy-Item -LiteralPath (Join-Path $portable $f) -Destination $pkg -Force
}
foreach ($f in 'update.bat', 'update.ps1') {
    Copy-Item -LiteralPath (Join-Path $update $f) -Destination $pkg -Force
}

# ---- 发出去的 config：游戏名单从零开始，让对方机器自己扫 ----
$cfgPath = Join-Path $pkg 'chrono_config.json'
$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$cfg.games = @()
$cfg.game_hints = @()
$cfg.not_games = @()
$cfg.games_scan_at = 0
$cfg | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $cfgPath -Encoding UTF8
Write-Host '[1/5] 基础文件已就位（games 已清空，等对方机器自己扫）'

# install-webview2.bat
$batWebView2 = @'
@echo off
chcp 65001 >nul
title 装 WebView2 (查看器需要)
setlocal

set "K1=HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
set "K2=HKLM\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

echo.
echo   Chrono 屏幕时间 - 装 WebView2
echo.
echo   查看器(chrono-viewer.exe)是靠系统的 WebView2 渲染界面的。
echo   Win11 自带；Win10 常常没有，就会出现 "Could not find the WebView2 Runtime"。
echo.

reg query "%K1%" /v pv >nul 2>&1
if not errorlevel 1 goto installed
reg query "%K2%" /v pv >nul 2>&1
if not errorlevel 1 goto installed

echo   本机没检测到 WebView2，开始安装。
echo.
echo   下面会弹一个 Windows 授权框(UAC)，点"是" —— 要给整台机器装上，
echo   不然换个用户登录又会说"另一个用户装过但你这里没有"。
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo   正在请求管理员权限...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

if exist "%~dp0MicrosoftEdgeWebView2RuntimeInstallerX64.exe" goto offline
if exist "%~dp0MicrosoftEdgeWebview2Setup.exe" goto online

echo   这个文件夹里没有 WebView2 安装器。
echo   能上网的话，去微软官方下载页拿一个：
echo     https://developer.microsoft.com/microsoft-edge/webview2/
echo.
pause
exit /b 1

:offline
echo   用【离线完整版】安装(约 200MB，不需要联网)...
"%~dp0MicrosoftEdgeWebView2RuntimeInstallerX64.exe" /silent /install
goto verify

:online
echo   用【联网引导版】安装(约 2MB，需要联网)...
"%~dp0MicrosoftEdgeWebview2Setup.exe" /silent /install
goto verify

:verify
echo.
echo   安装器已退出，再确认一次...
reg query "%K1%" /v pv
reg query "%K2%" /v pv
echo.
echo   上面能看到一行版本号就说明装好了。现在双击 chrono-viewer.exe 试试。
echo.
pause
exit /b 0

:installed
echo   本机已经装过 WebView2，不用再装。
echo.
pause
exit /b 0
'@
[IO.File]::WriteAllText("$pkg\install-webview2.bat", $batWebView2, [Text.UTF8Encoding]::new($false))

# install.ps1 [2/5] 段替换成"自动装 WebView2"
$ps = [IO.File]::ReadAllText("$pkg\install.ps1")
$i = $ps.IndexOf('# [2/5]')
$j = $ps.IndexOf('# [3/5]')
if ($i -lt 0 -or $j -lt 0) { throw 'install.ps1 里找不到 [2/5] 段落' }
$newBlock = @'
# [2/5] WebView2 Runtime（查看器唯一的硬依赖；Win11 自带，Win10 常常没有）
$ids = @(
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
)
function Get-Wv2Version {
    foreach ($k in $ids) {
        $v = (Get-ItemProperty -Path $k -ErrorAction SilentlyContinue).pv
        if ($v) { return $v }
    }
    return $null
}
$pv = Get-Wv2Version
if (-not $pv) {
    $off  = Join-Path $dir 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
    $boot = Join-Path $dir 'MicrosoftEdgeWebview2Setup.exe'
    $exe = $null
    if (Test-Path $off) { $exe = $off } elseif (Test-Path $boot) { $exe = $boot }
    if ($exe) {
        Write-Host ("[2/5] 没检测到 WebView2，正在装: {0}" -f (Split-Path $exe -Leaf)) -ForegroundColor Yellow
        Write-Host "      会弹一个 Windows 授权框(UAC)，点『是』" -ForegroundColor Yellow
        try { Start-Process -FilePath $exe -ArgumentList '/silent /install' -Wait } catch { }
        Start-Sleep -Seconds 3
        $pv = Get-Wv2Version
    }
}
if ($pv) {
    Write-Host "[2/5] WebView2 Runtime $pv  OK" -ForegroundColor Green
} else {
    Write-Host "[2/5] 没装成 WebView2 -- 查看器可能打不开" -ForegroundColor Yellow
    Write-Host "      手动跑一下同目录的 install-webview2.bat；或者去微软官方装：" -ForegroundColor Yellow
    Write-Host "      https://go.microsoft.com/fwlink/p/?LinkId=2124703" -ForegroundColor Yellow
    Write-Host "      记录后台不受影响，仍会正常工作。"
}

'@
[IO.File]::WriteAllText("$pkg\install.ps1", $ps.Substring(0, $i) + $newBlock + $ps.Substring($j),
    [Text.UTF8Encoding]::new($true))
Write-Host '[2/5] install-webview2.bat / install.ps1 已处理'

# 说明书补 WebView2 段
$doc = [IO.File]::ReadAllText("$pkg\说明书.txt")
if ($doc -notmatch 'install-webview2') {
    $add = @'


------------------
Win10 打不开界面？
------------------
  提示 "Could not find the WebView2 Runtime" 就是系统缺 WebView2：
  能上网的话，双击文件夹里的 install-webview2.bat，它会告诉你去哪下；
  或者直接开这个链接装一次（约 2MB）：
    https://go.microsoft.com/fwlink/?LinkId=2124703

  完全没网：把 Chrono-给朋友-带WebView2离线包.zip 里的
  MicrosoftEdgeWebView2RuntimeInstallerX64.exe 拷到这台机器上，
  右键"以管理员身份运行"装一次（约 200MB，装完就不用管了）。

  注意：装的时候选"给这台机器的所有用户"，否则换用户登录又会提示
  "另一个用户装过，但你这个用户没有"。


------------------
关于「游戏」
------------------
  「游戏」视图的名单是自动认出来的，不是写死的：数据来自这台机器自己的
  Windows 游戏记录（Game Bar 那份）和各游戏平台的安装清单（Steam / Epic /
  GOG / Ubisoft / EA / 战网）。装了新游戏就去「设置 → 游戏识别 → 重新扫描」。
  认出但不对的，展开那一行点「取消标记」；漏了的，展开点「标记为游戏」。


------------------
第一次用
------------------
  双击 install.bat 最省事：建好记录文件、设开机自启、放桌面图标。
  直接双击 chrono-viewer.exe 也行 —— 它会自己把记录后台拉起来、把库建好，
  几秒后界面就有数据了（别以为是"数据坏了"）。
'@
    [IO.File]::WriteAllText("$pkg\说明书.txt", $doc + $add, [Text.UTF8Encoding]::new($true))
}
Write-Host '[3/5] 说明书已补'

# SHA256.txt
$lines = foreach ($f in 'chrono-viewer.exe', 'chrono-tracker.exe') {
    '{0}  {1}  {2} bytes' -f (Get-FileHash (Join-Path $pkg $f) -Algorithm SHA256).Hash, $f, (Get-Item (Join-Path $pkg $f)).Length
}
$lines | Out-File -LiteralPath (Join-Path $pkg 'SHA256.txt') -Encoding utf8

# 打包 → 项目输出目录
Publish-PackageArchive $pkg $zip
Copy-Item $zip $deskZip -Force
Copy-Item $zip $deskStable -Force
Write-Host '[4/5] 已打包并复制到输出目录'

# 直接读取 ZIP 验证关键文件，无需展开到临时目录。
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($deskZip)
try {
    foreach ($f in 'install.bat', 'install.ps1', 'uninstall.bat', 'uninstall.ps1', 'update.bat', 'update.ps1',
        'install-webview2.bat', '说明书.txt', 'SHA256.txt', 'chrono_config.json', 'chrono-viewer.exe', 'chrono-tracker.exe', 'WebView2Loader.dll') {
        if ($f -notin $archive.Entries.Name) { throw "压缩包里缺少 $f" }
    }
} finally { $archive.Dispose() }
Write-Host '[5/5] 完成' -ForegroundColor Green
Get-Item $deskZip, $deskStable | Select-Object FullName, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } }, LastWriteTime | Format-Table -AutoSize
