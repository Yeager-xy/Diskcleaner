param(
    [switch]$Quiet
)

# Build with the .NET Framework 4.x compiler bundled with Windows.
# No SDK, no MSVC, no admin required.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw "csc.exe not found; cannot build." }

$bin = Join-Path $root 'bin'
if (-not (Test-Path $bin)) { New-Item -ItemType Directory -Path $bin | Out-Null }
$out = Join-Path $bin 'DiskCleaner.exe'

$srcs = @(Get-ChildItem -Path (Join-Path $root 'src') -Recurse -Filter *.cs | ForEach-Object { $_.FullName })
if ($srcs.Count -eq 0) { throw "no .cs files under src/" }

# Ship ui/ and rules/ next to the exe so runtime lookups are relative to bin/
$srcUi = Join-Path $root 'ui'
if (Test-Path $srcUi) {
    $distUi = Join-Path $bin 'ui'
    if (Test-Path $distUi) { Remove-Item -Recurse -Force $distUi }
    Copy-Item -Recurse -Force $srcUi $distUi
}
$srcRules = Join-Path $root 'rules\rules.json'
if (Test-Path $srcRules) {
    $distRules = Join-Path $bin 'rules'
    if (-not (Test-Path $distRules)) { New-Item -ItemType Directory -Path $distRules | Out-Null }
    Copy-Item -Force $srcRules (Join-Path $distRules 'rules.json')
}

# Embed the application icon so Explorer, shortcuts and the taskbar all show it
$icon = Join-Path $root 'installer\app.ico'
$a = @('/nologo', '/target:exe', "/out:$out", '/optimize+', '/warn:3', '/langversion:5', '/codepage:65001')
if (Test-Path $icon) { $a += "/win32icon:$icon" }
$a += $srcs

& $csc @a
if ($LASTEXITCODE -ne 0) { throw "build failed (exit $LASTEXITCODE)" }

if (-not $Quiet) {
    $len = (Get-Item $out).Length
    "{0}  {1:N0} bytes  {2}" -f 'bin\DiskCleaner.exe', $len, (Get-Date -Format 'HH:mm:ss')
}
