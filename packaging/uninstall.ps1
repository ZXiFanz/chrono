# Chrono 便携版卸载脚本（只移除自启与快捷方式，不动你的使用记录）
$ErrorActionPreference = 'Stop'

if ($PSScriptRoot) { $dir = $PSScriptRoot } else { $dir = Split-Path -Parent $MyInvocation.MyCommand.Path }

Write-Host ""
Write-Host "  Chrono 屏幕时间 - 卸载" -ForegroundColor Cyan
Write-Host ""

# 停掉「本目录里」的记录后台：只杀路径在本文件夹下的进程，
# 免得机器上装了第二份 Chrono 时把别人那份也杀掉。
$trackerPath = Join-Path $dir 'chrono-tracker.exe'
$viewerPath = Join-Path $dir 'chrono-viewer.exe'
# 旧版也使用过计划任务。只处理唯一执行动作指向本目录的任务。
$taskWarning = $false
try {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $task = $service.GetFolder('\').GetTask('ChronoTracker')
    $actions = $task.Definition.Actions
    if ($actions.Count -eq 1) {
        $action = $actions.Item(1)
        if ($action.Type -eq 0 -and
            [Environment]::ExpandEnvironmentVariables($action.Path.Trim().Trim([char]34)) -eq $trackerPath -and
            $task.Enabled) {
            $task.Enabled = $false
            Write-Host "  已关闭本目录的开机启动任务"
        }
    }
} catch {
    if ($_.Exception.GetBaseException().HResult -ne -2147024894) {
        $taskWarning = $true
        Write-Warning "无法确认旧版计划任务状态，请检查任务计划程序中的 ChronoTracker。"
    }
}

$procs = @(Get-Process -Name 'chrono-tracker' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $trackerPath })
if ($procs) {
    foreach ($proc in $procs) {
        if (!$proc.HasExited) { $proc.Kill() }
        if (!$proc.WaitForExit(5000)) { throw "等待记录后台退出超时，请关闭它后重试。" }
    }
    Write-Host "  已停止记录后台（$($procs.Count) 个进程）"
} else {
    Write-Host "  本目录的记录后台没在运行"
}

# 只删指向本安装的自启、桌面和开始菜单快捷方式
$shortcuts = @{
    (Join-Path ([Environment]::GetFolderPath('Startup')) 'ChronoTracker.lnk') = $trackerPath
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Chrono 屏幕时间.lnk') = $viewerPath
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Chrono 屏幕时间.lnk') = $viewerPath
}
$ws = New-Object -ComObject WScript.Shell
foreach ($shortcut in $shortcuts.Keys) {
    if ((Test-Path -LiteralPath $shortcut -PathType Leaf) -and
        $ws.CreateShortcut($shortcut).TargetPath -eq $shortcuts[$shortcut]) {
        Remove-Item -LiteralPath $shortcut -Force
        Write-Host "  已删除 $shortcut"
    }
}

Write-Host ""
if ($taskWarning) {
    Write-Warning "卸载尚需检查旧版自启。使用记录（chrono.db）已保留。"
    exit 1
}
Write-Host "已停止后台并清理快捷方式。使用记录（chrono.db）已保留。" -ForegroundColor Yellow
Write-Host "如需删除程序，请先备份记录，并确认目录中没有其他文件。" -ForegroundColor Yellow
Write-Host ""
