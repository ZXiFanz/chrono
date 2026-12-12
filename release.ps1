param([Parameter(Mandatory)][ValidatePattern('^[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9]+)?$')][string]$Name)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Set-Location $PSScriptRoot
$version=(Get-Content tauri-viewer/src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
if ($version -ne ($Name -split '-')[0]) { throw 'Version mismatch' }
if (git status --porcelain) { throw 'Commit reviewed source before packaging.' }
$rev=git rev-parse HEAD
New-Item -ItemType Directory -Force ../Chrono-releases | Out-Null
$out=Join-Path (Resolve-Path ../Chrono-releases) $Name
if (Test-Path $out) { throw 'Release already exists. Use a new name.' }
New-Item -ItemType Directory $out | Out-Null
pwsh -NoProfile -File ./check.ps1 *> "$out/check.log"
$deps="$PSScriptRoot/../chrono-work/python-deps"
if (Test-Path $deps) {
$env:PYTHONPATH="$deps;$deps\win32;$deps\win32\lib;$deps\Pythonwin"
$env:PATH="$deps\pywin32_system32;$env:PATH"
}
$env:PYINSTALLER_CONFIG_DIR="$PSScriptRoot\temp\pyinstaller"
$env:PYTHONUTF8='1'
./package_release.ps1 -Build -Out "$out/portable" *> "$out/build.log"
./package_setup.ps1 -Portable "$out/portable" -Work "$PSScriptRoot/temp/setup-$Name" -Out $out *> "$out/setup.log"
python -B tests/verify_package.py $out
if ((git status --porcelain) -or (git rev-parse HEAD) -ne $rev) {throw 'Source changed while building'}
git archive -o "$out/source.zip" $rev
$rev | Set-Content "$out/COMMIT.txt"
Copy-Item tauri-viewer/dist "$out/dist" -Recurse
Get-ChildItem $out -File -Recurse | Get-FileHash | ForEach-Object { "$($_.Hash)  $([IO.Path]::GetRelativePath($out,$_.Path))" } | Set-Content "$out/SHA256SUMS.txt"
git tag "v$Name" $rev
Write-Host "Verified $out"
