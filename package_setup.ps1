param(
    [Parameter(Mandatory)][string]$Portable,
    [Parameter(Mandatory)][string]$Work,
    [Parameter(Mandatory)][string]$Out,
    [ValidatePattern('^[A-Fa-f0-9]{40}$')][string]$SigningThumbprint,
    [string]$SignTool = 'signtool.exe'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packaging\archive_helpers.ps1')
$portableDir = (Get-Item -LiteralPath $Portable).FullName
$null = Find-PackageBinaries $PSScriptRoot $portableDir
$workDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Work)
$outDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
$signToolPath = $null
if ($SigningThumbprint) {
    $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint" -ErrorAction Stop
    $keyUsage = $cert.Extensions | Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] }
    if (-not $cert.HasPrivateKey -or $cert.NotBefore -gt (Get-Date) -or $cert.NotAfter -le (Get-Date) -or
        '1.3.6.1.5.5.7.3.3' -notin $keyUsage.EnhancedKeyUsages.Value) {
        throw '指定的证书不是当前可用的代码签名证书。'
    }
    $signToolPath = (Get-Command $SignTool -CommandType Application -ErrorAction Stop).Source
}

function Sign-ReleaseFile([string]$Path) {
    if (-not $signToolPath) { return }
    & $signToolPath sign /sha1 $SigningThumbprint /fd SHA256 /tr 'http://timestamp.digicert.com' /td SHA256 $Path
    if ($LASTEXITCODE -ne 0) { throw "无法签名：$Path" }
    & $signToolPath verify /pa /tw $Path
    if ($LASTEXITCODE -ne 0) { throw "数字签名或时间戳校验失败：$Path" }
}
$payload = Join-Path $workDir ('payload-' + [guid]::NewGuid().ToString('N'))
$files = @('chrono-viewer.exe','chrono-tracker.exe','chrono_config.json','说明书.txt','uninstall.bat')
if (Test-Path -LiteralPath (Join-Path $portableDir 'WebView2Loader.dll') -PathType Leaf) {
    $files += 'WebView2Loader.dll'
}
[void][IO.Directory]::CreateDirectory($payload)
try {
    foreach ($file in $files) {
        Copy-Item -LiteralPath (Join-Path $portableDir $file) -Destination $payload
    }
    Sign-ReleaseFile (Join-Path $payload 'chrono-viewer.exe')
    Sign-ReleaseFile (Join-Path $payload 'chrono-tracker.exe')
    $utf8bom = [Text.UTF8Encoding]::new($true)
    foreach ($file in @('uninstall.ps1','update.ps1')) {
        $content = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "packaging\$file"))
        [IO.File]::WriteAllText((Join-Path $payload $file), $content, $utf8bom)
    }
    python -B -m PyInstaller --noconfirm --onefile --windowed --noupx --version-file (Join-Path $PSScriptRoot 'packaging/Chrono-Setup.version.txt') --name Chrono-Setup `
        --icon (Join-Path $PSScriptRoot 'tauri-viewer\src-tauri\icons\icon.ico') `
        --add-data "$payload;payload" --distpath $outDir --workpath (Join-Path $workDir 'build') `
        --specpath $workDir (Join-Path $PSScriptRoot 'packaging\chrono_setup.py')
    if ($LASTEXITCODE -ne 0) { throw "安装包构建失败，退出码 $LASTEXITCODE。" }
    try {
        Sign-ReleaseFile (Join-Path $outDir 'Chrono-Setup.exe')
    } catch {
        [IO.File]::Delete((Join-Path $outDir 'Chrono-Setup.exe'))
        throw
    }
} finally {
    foreach ($file in ($files + 'uninstall.ps1' + 'update.ps1')) {
        [IO.File]::Delete((Join-Path $payload $file))
    }
    [IO.Directory]::Delete($payload)
}
