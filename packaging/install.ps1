# Chrono 便携版安装脚本
# 兼容 Windows PowerShell 5.1（干净机器上只有 5.1，别用 PS7 专属语法）
$ErrorActionPreference = 'Stop'

if ($PSScriptRoot) { $dir = $PSScriptRoot } else { $dir = Split-Path -Parent $MyInvocation.MyCommand.Path }

Write-Host ""
Write-Host "  Chrono 屏幕时间 - 安装" -ForegroundColor Cyan
Write-Host "  目录: $dir"
Write-Host ""

# [1/5] 目录必须可写：数据库 / 日志 / 自动备份都写在 exe 旁边
$probe = Join-Path $dir ('.write-test-' + [guid]::NewGuid().ToString('N'))
try {
    Set-Content -LiteralPath $probe -Value 'ok' -Encoding ASCII
    Remove-Item -LiteralPath $probe -Force
    Write-Host "[1/5] 目录可写  OK" -ForegroundColor Green
} catch {
    Write-Host "[1/5] 这个目录不可写！" -ForegroundColor Red
    Write-Host "      请把整个文件夹放到可写的位置（例如 D:\Chrono），不要放 C:\Program Files。"
    Write-Host ""
    Read-Host "按回车退出"
    exit 1
}

# [2/5] WebView2 Runtime（查看器唯一的硬依赖；Win11 自带，Win10 多数随 Edge 预装）
$ids = @(
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
)
$pv = $null
foreach ($k in $ids) {
    $v = (Get-ItemProperty -Path $k -ErrorAction SilentlyContinue).pv
    if ($v) { $pv = $v; break }
}
if ($pv) {
    Write-Host "[2/5] WebView2 Runtime $pv  OK" -ForegroundColor Green
} else {
    Write-Host "[2/5] 没检测到 WebView2 Runtime -- 查看器可能打不开" -ForegroundColor Yellow
    Write-Host "      装一下（微软官方，约 1.5MB）: https://go.microsoft.com/fwlink/p/?LinkId=2124703"
    Write-Host "      记录后台不受影响，仍会正常工作。"
}

# [3/5] 快捷方式：启动文件夹里的开机自启 + 桌面上的查看器图标
$ws = New-Object -ComObject WScript.Shell

$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'ChronoTracker.lnk'
$dl = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Chrono 屏幕时间.lnk'
$sc = $ws.CreateShortcut($lnk)
$dc = $ws.CreateShortcut($dl)
$tracker = Join-Path $dir 'chrono-tracker.exe'
$viewer = Join-Path $dir 'chrono-viewer.exe'
# 在保存任何快捷方式之前同时核对两个目标。
if (((Test-Path -LiteralPath $lnk) -and $sc.TargetPath -ne $tracker) -or
    ((Test-Path -LiteralPath $dl) -and $dc.TargetPath -ne $viewer)) {
    throw '已有快捷方式指向另一份安装，已保留原快捷方式。请先确认原安装目录。'
}
$sc.TargetPath = $tracker
$sc.WorkingDirectory = $dir
$sc.Description = 'Chrono 屏幕时间记录'
$sc.Save()
$dc.TargetPath = $viewer
$dc.WorkingDirectory = $dir
$dc.Save()

Write-Host "[3/5] 已建好开机自启和桌面快捷方式" -ForegroundColor Green
Write-Host "      自启: $lnk"
Write-Host "      桌面: $dl"

# [4/5] 立刻启动记录后台（有单实例锁，重复启动无害）
$trackerPath = Join-Path $dir 'chrono-tracker.exe'
if (Get-Process -Name 'chrono-tracker' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $trackerPath }) {
    Write-Host "[4/5] 记录后台已在运行"
} else {
    Start-Process -FilePath $trackerPath -WorkingDirectory $dir -WindowStyle Hidden
    Write-Host "[4/5] 记录后台已启动" -ForegroundColor Green
}

# [5/5] 请求 Windows 刷新桌面图标。
Write-Host '[5/5] 正在刷新桌面图标' -ForegroundColor Green
try {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\ie4uinit.exe') -ArgumentList '-show' -WindowStyle Hidden
} catch {
    Write-Host "      图标刷新失败，不影响使用：$_" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "完成。双击桌面「Chrono 屏幕时间」查看数据。" -ForegroundColor Cyan
Write-Host "使用记录（chrono.db）就在本文件夹里；别删除或移动本文件夹。" -ForegroundColor Cyan
Write-Host "用法见同目录的 说明书.txt。" -ForegroundColor Gray
Write-Host ""
