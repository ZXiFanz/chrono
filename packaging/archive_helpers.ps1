function Assert-PackageViewer([string]$Root, [string]$Viewer) {
    $sourceRoot = Join-Path $Root 'tauri-viewer'
    $sourceFiles = Get-ChildItem -LiteralPath (Join-Path $sourceRoot 'src'),(Join-Path $sourceRoot 'src-tauri\src') -Recurse -File
    $sourceFiles += Get-Item -LiteralPath @('index.html','vite.config.ts','tsconfig.json','package.json','package-lock.json','src-tauri\Cargo.toml','src-tauri\Cargo.lock','src-tauri\tauri.conf.json','src-tauri\build.rs' | ForEach-Object { Join-Path $sourceRoot $_ })
    $candidate = Get-Item -LiteralPath $Viewer
    $newer = $sourceFiles | Where-Object { $_.LastWriteTimeUtc -gt $candidate.LastWriteTimeUtc } | Select-Object -First 1
    if ($newer) { throw "查看器构建早于 $($newer.Name)。请重新构建，或用 -Artifacts 指定新产物。" }

    # Older viewers ignore this flag and launch their usual UI. Reject them before starting a process.
    $binary = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($candidate.FullName))
    if (-not $binary.Contains('--verify-assets')) { throw '查看器版本过旧，缺少发布资源检查。请重新构建。' }
    $probe = Start-Process -FilePath $candidate.FullName -ArgumentList '--verify-assets' -WindowStyle Hidden -PassThru
    try {
        if (-not $probe.WaitForExit(15000)) {
            $probe.Kill()
            throw '查看器资源检查超时。'
        }
        if ($probe.ExitCode -ne 0) { throw "查看器资源检查失败，无法打包。退出码 $($probe.ExitCode)。" }
    } finally { $probe.Dispose() }
}

function Find-PackageBinaries([string]$Root, [string]$Artifacts) {
    if ($Artifacts) {
        $tracker = Join-Path $Artifacts 'chrono-tracker.exe'
        $viewer = Join-Path $Artifacts 'chrono-viewer.exe'
    } else {
        $tracker = Join-Path $Root 'dist\chrono-tracker.exe'
        $srcTauri = Join-Path $Root 'tauri-viewer\src-tauri'
        $viewer = Join-Path $srcTauri 'target\release\chrono-viewer.exe'
        # build_chrono.bat 固定使用项目内 target，避免误选其他工作目录的旧产物。
    }

    foreach ($binary in @($tracker, $viewer)) {
        if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
            throw "找不到 $binary。请先构建程序，或用 -Artifacts 指定产物目录。"
        }
    }
    $version = python -B (Join-Path $Root 'tests/verify_version.py')
    if ($LASTEXITCODE -ne 0) { throw 'Chrono 版本校验失败' }
    $loader = Join-Path (Split-Path -Parent $viewer) 'WebView2Loader.dll'
    if (!(Test-Path -LiteralPath $loader -PathType Leaf)) { throw "缺少 $loader，无法打包。" }
    foreach ($binary in $tracker, $viewer) {
        $info = (Get-Item -LiteralPath $binary).VersionInfo
        if ($info.FileVersion.Replace('+','.') -ne $version -or $info.ProductVersion.Replace('+','.') -ne $version) {
            throw "$binary 版本与 $version 不符，请重新构建。"
        }
    }
    Assert-PackageViewer $Root $viewer
    return [pscustomobject]@{ Tracker = $tracker; Viewer = $viewer }
}

function Initialize-PackageDirectory([string]$Path, [string[]]$PackageFiles) {
    $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $directory = [IO.Path]::GetFullPath($resolved)
    if ($directory -eq [IO.Path]::GetPathRoot($directory)) {
        throw "不能将磁盘根目录用作打包输出：$directory"
    }
    $directory = $directory.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)

    if (Test-Path -LiteralPath $directory) {
        $item = Get-Item -LiteralPath $directory -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "打包输出必须是普通目录：$directory"
        }
        $unexpected = Get-ChildItem -LiteralPath $directory -Force | Where-Object {
            $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $_.Name -notin $PackageFiles
        } | Select-Object -First 1
        if ($unexpected) {
            throw "输出目录包含非打包文件 $($unexpected.Name)。请用 -Out 指定新的打包目录：$directory"
        }
    } else {
        [void][IO.Directory]::CreateDirectory($directory)
    }
    return $directory
}

function Publish-PackageArchive([string]$Source, [string]$Destination) {
    if (Test-Path -LiteralPath $Destination) {
        $existing = Get-Item -LiteralPath $Destination -Force
        if ($existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "压缩包输出必须是普通文件：$Destination"
        }
    }

    $temporary = Join-Path ([IO.Path]::GetDirectoryName($Destination)) ('.chrono-' + [guid]::NewGuid() + '.zip')
    try {
        Compress-Archive -LiteralPath $Source -DestinationPath $temporary
        if ([IO.File]::Exists($Destination)) {
            [IO.File]::Replace($temporary, $Destination, [NullString]::Value)
        } else {
            [IO.File]::Move($temporary, $Destination)
        }
    } finally {
        [IO.File]::Delete($temporary)
    }
}
