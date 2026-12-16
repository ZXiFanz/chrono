# Chrono 便携版更新：停掉记录后台 → 换成更新包里的新 exe → 重新启动。
# 使用记录（chrono.db）、配置、日志、备份全部不动。
# 兼容 Windows PowerShell 5.1。
#
# 找 Chrono 文件夹的顺序：
#   1. 命令行参数 —— 把「Chrono」文件夹拖到 update.bat 上松手就是这个
#   2. 更新包的上一级（更新包被解压进 Chrono 文件夹的情况）
#   3. 常见位置 + 各磁盘根目录下名字带 Chrono 的文件夹（多个候选会让你挑一个）
#   4. 都找不到才让你手动粘贴路径
param([string]$ChronoPath)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

if ($PSScriptRoot) { $src = $PSScriptRoot } else { $src = Split-Path -Parent $MyInvocation.MyCommand.Path }

Write-Host ""
Write-Host "  Chrono 屏幕时间 - 更新" -ForegroundColor Cyan
Write-Host ""

# 更新包里必须带着两个新 exe
$newTracker = Join-Path $src 'chrono-tracker.exe'
$newViewer = Join-Path $src 'chrono-viewer.exe'
if (-not (Test-Path $newTracker) -or -not (Test-Path $newViewer)) {
    Write-Host "  更新包里缺少 chrono-tracker.exe / chrono-viewer.exe" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}

# 传进来的路径可能是 "G:\Chrono\Chrono"、带引号、或带结尾反斜杠，先清洗再判断
function Resolve-ChronoFolder([string]$p) {
    if (-not $p) { return $null }
    $p = $p.Trim().Trim('"')
    if ($p -and (Test-Path -LiteralPath (Join-Path $p 'chrono-tracker.exe') -PathType Leaf)) {
        $resolved = (Get-Item -LiteralPath $p).FullName
        if ($resolved -ne $src) { return $resolved }
    }
    return $null
}

# [1] 命令行参数 / 拖到 update.bat 上
$target = $null
if ($ChronoPath) {
    $target = Resolve-ChronoFolder $ChronoPath
    if (-not $target) {
        throw "你给的路径不是已安装的 Chrono 文件夹：$ChronoPath"
    }
}

# [2] 更新包的上一级
if (-not $target) { $target = Resolve-ChronoFolder (Split-Path -Parent $src) }

# [3] 常见位置 + 各磁盘根目录下名字带 Chrono 的文件夹（每个盘只列一层，很快）
$found = @()
if (-not $target) {
    $cands = @((Join-Path $env:LOCALAPPDATA 'Programs\Chrono'), (Join-Path $env:LOCALAPPDATA 'Chrono'), 'D:\Chrono', 'C:\Chrono', (Join-Path $env:USERPROFILE 'Chrono'))
    foreach ($d in (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue)) {
        $root = $d.DeviceID + '\'
        $cands += (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
                   Where-Object { $_.Name -like '*Chrono*' } | Select-Object -ExpandProperty FullName)
    }
    foreach ($p in @((Join-Path $env:USERPROFILE 'Desktop'), (Join-Path $env:USERPROFILE 'Downloads'))) {
        $cands += (Get-ChildItem -LiteralPath $p -Directory -ErrorAction SilentlyContinue |
                   Where-Object { $_.Name -like '*Chrono*' } | Select-Object -ExpandProperty FullName)
    }
    foreach ($c in $cands) {
        foreach ($x in @($c, (Join-Path $c 'Chrono'))) {
            $t = Resolve-ChronoFolder $x
            if (-not $t -or ($found -contains $t)) { continue }
            # 只认「真安装」：更新包光带两个 exe，缺 install.bat / chrono_config.json，
            # 不排掉的话，解压到磁盘根目录的更新包会被当成更新目标。
            if ((Test-Path (Join-Path $t 'install.bat')) -or (Test-Path (Join-Path $t 'chrono_config.json'))) { $found += $t }
        }
    }
    $found = @($found | Sort-Object -Unique)
    if ($found.Count -eq 1) { $target = $found[0] }
}

# [4] 找到不止一个就让你挑（免得更新错文件夹），一个都没找到才手动输入
if (-not $target -and $found.Count -gt 1) {
    Write-Host "  找到多个 Chrono 文件夹，请选一个：" -ForegroundColor Yellow
    Write-Host ""
    for ($i = 0; $i -lt $found.Count; $i++) {
        Write-Host ("    [{0}] {1}" -f ($i + 1), $found[$i]) -ForegroundColor White
    }
    Write-Host ""
    $pick = Read-Host "  输入编号后回车"
    $n = 0
    if ([int]::TryParse($pick, [ref]$n) -and $n -ge 1 -and $n -le $found.Count) { $target = $found[$n - 1] }
}

# [5] 还是找不到才手动输入
$tries = 0
while (-not $target -and $tries -lt 3) {
    Write-Host "  没能自动找到 Chrono 文件夹，请你告诉我它在哪：" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  >>> 把「Chrono」文件夹用鼠标拖到 update.bat 这个文件上松手 <<<" -ForegroundColor White
    Write-Host "      （拖到文件图标上，它会自己重跑一遍，不用在这里输入）"
    Write-Host ""
    Write-Host "      或者：在资源管理器里 Shift+右键点文件夹 →「复制文件地址」，"
    Write-Host "      然后在这个窗口里粘贴、回车。"
    Write-Host "      别试着把文件夹拖进这个窗口 —— 拖进来是禁止符号，那是 Windows"
    Write-Host "      Terminal 在 UAC 关闭机器上的已知问题，跟你没关系。"
    Write-Host ""
    $typed = Read-Host "  粘贴路径后回车"
    $cand = Resolve-ChronoFolder $typed
    if ($cand) {
        $target = $cand
    } else {
        Write-Host ""
        Write-Host "  这里面没有 chrono-tracker.exe，不是 Chrono 文件夹：$typed" -ForegroundColor Red
        Write-Host ""
    }
    $tries++
}
if (-not $target) {
    Write-Host "  试了 3 次都没找到，先退出了。请确认 Chrono 文件夹的位置再重来。" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}

Write-Host ""
Write-Host "  目标文件夹  : $target" -ForegroundColor Green
# 版本与时间取 viewer 的：真正带版本号、真正每次更新都会变的是它（tracker 常常没变，
# 拿它的日期会显示成几个月前，看着像没更新）。
$vi = (Get-Item -LiteralPath $newViewer).VersionInfo
$newVer = if ($vi.FileVersion) { $vi.FileVersion } else { '未知' }
$newTime = (Get-Item -LiteralPath $newViewer).LastWriteTime
Write-Host ("  新版本      : v{0}  ({1:yyyy-MM-dd HH:mm})" -f $newVer, $newTime) -ForegroundColor Green
Write-Host ""

function Get-InstalledProcess([string]$Executable) {
    $name = [IO.Path]::GetFileNameWithoutExtension($Executable)
    Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Executable }
}

function Get-UpdateHash([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [Convert]::ToBase64String($sha.ComputeHash($stream)) }
    finally { $sha.Dispose(); $stream.Dispose() }
}

# 向导与单独运行的更新包都由此脚本替换文件。使用独立的目录锁，避免与父进程互锁。
$lockPath = Join-Path $target '.chrono-update.lock'
try {
    $updateLock = [IO.FileStream]::new($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
} catch {
    if (($_.Exception.GetBaseException().HResult -band 65535) -in 32, 33, 80, 183) {
        throw '该目录已有更新任务，请等待完成后重试。'
    }
    throw
}

try {
$trackerPath = Join-Path $target 'chrono-tracker.exe'
$viewerPath = Join-Path $target 'chrono-viewer.exe'

$files = @('chrono-tracker.exe', 'chrono-viewer.exe')
if (Test-Path -LiteralPath (Join-Path $src 'WebView2Loader.dll') -PathType Leaf) {
    $files += 'WebView2Loader.dll'
}
# 只维护本来就有卸载脚本的安装，保留便携工作目录结构。
foreach ($helper in 'uninstall.ps1', 'uninstall.bat', '说明书.txt') {
    if ([IO.File]::Exists((Join-Path $src $helper)) -and [IO.File]::Exists((Join-Path $target $helper))) {
        $files += $helper
    }
}
$files = @($files | Where-Object {
    $from = Join-Path $src $_
    $to = Join-Path $target $_
    -not [IO.File]::Exists($to) -or
        (Get-UpdateHash $from) -ne (Get-UpdateHash $to)
})
if ($files.Count -eq 0) {
    Write-Host '这个目录已经是同一版本。' -ForegroundColor Green
    return
}
if (($files -contains 'chrono-viewer.exe' -or $files -contains 'WebView2Loader.dll') -and (Get-InstalledProcess $viewerPath)) {
    throw '请关闭本安装的 Chrono 查看器，再运行更新。'
}
$stage = Join-Path $target ('.chrono-update-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
$changed = @()
$wasRunning = $false
$keepStage = $false
try {
    foreach ($name in $files) {
        $newFile = Join-Path $src $name
        $staged = Join-Path $stage $name
        [IO.File]::Copy($newFile, $staged)
        if ((Get-UpdateHash $newFile) -ne (Get-UpdateHash $staged)) { throw "文件复制校验失败：$name" }
    }

    $procs = if ($files -contains 'chrono-tracker.exe') { @(Get-InstalledProcess $trackerPath) } else { @() }
    $wasRunning = $procs.Count -gt 0
    if ($wasRunning) {
        foreach ($proc in $procs) {
            if (-not $proc.HasExited) { $proc.Kill() }
        }
        foreach ($proc in $procs) {
            if (-not $proc.WaitForExit(5000)) { throw '等待记录后台退出超时。' }
        }
    }

    foreach ($name in $files) {
        $staged = Join-Path $stage $name
        $dest = Join-Path $target $name
        $backup = Join-Path $stage "$name.old"
        $hadFile = [IO.File]::Exists($dest)
        if ($hadFile) {
            [IO.File]::Replace($staged, $dest, $backup)
        } else {
            [IO.File]::Move($staged, $dest)
        }
        $changed += [pscustomobject]@{ Destination = $dest; Backup = $backup; HadFile = $hadFile }
    }

    if ($wasRunning) {
        $restarted = Start-Process -FilePath $trackerPath -WorkingDirectory $target -WindowStyle Hidden -PassThru
        if ($restarted.WaitForExit(1800) -and -not (Get-InstalledProcess $trackerPath)) {
            throw '新版后台意外退出，正在恢复旧版。'
        }
        Write-Host '记录后台已重新启动。' -ForegroundColor Green
    }
} catch {
    $cause = $_.Exception.GetBaseException()
    $failure = if (($cause.HResult -band 65535) -in 32, 33) {
        '文件正被占用，请关闭 Chrono 窗口或使用该文件的程序后重试。'
    } else { $_.Exception.Message }
    for ($i = $changed.Count - 1; $i -ge 0; $i--) {
        $file = $changed[$i]
        try {
            if ($file.HadFile) {
                [IO.File]::Replace($file.Backup, $file.Destination, [NullString]::Value)
            } else {
                [IO.File]::Delete($file.Destination)
            }
        } catch {
            $keepStage = $true
            Write-Warning "恢复 $($file.Destination) 失败：$_。原文件备份位于 $stage"
        }
    }
    if ($wasRunning -and -not $keepStage -and -not (Get-InstalledProcess $trackerPath)) {
        try { Start-Process -FilePath $trackerPath -WorkingDirectory $target -WindowStyle Hidden }
        catch { Write-Warning "恢复记录后台失败：$_" }
    }
    throw "更新失败：$failure"
} finally {
    if (-not $keepStage) {
        try {
            foreach ($name in $files) {
                [IO.File]::Delete((Join-Path $stage $name))
                [IO.File]::Delete((Join-Path $stage "$name.old"))
            }
            [IO.Directory]::Delete($stage)
        } catch { Write-Warning "清理更新临时文件失败：$_" }
    }
}

# 请求 Windows 刷新桌面图标。
try {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\ie4uinit.exe') -ArgumentList '-show' -WindowStyle Hidden
} catch {
    Write-Warning "图标刷新失败，不影响使用：$_"
}

$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'ChronoTracker.lnk'
if (-not (Test-Path $lnk)) {
    Write-Host ""
    Write-Host "  提示: 没检测到开机自启；需要的话去 Chrono 文件夹双击 install.bat。" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "更新完成。使用记录（chrono.db）没有被改动。" -ForegroundColor Cyan
Write-Host "这个更新包现在可以删掉了。" -ForegroundColor Gray
Write-Host ""
} finally {
    $updateLock.Dispose()
}
