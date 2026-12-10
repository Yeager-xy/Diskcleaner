param(
    [switch]$SkipBuild
)

# 构建安装包。需要 Inno Setup 6（ISCC.exe）。
# 用法： powershell -ExecutionPolicy Bypass -File installer\build-installer.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$proj = Split-Path -Parent $here

function Find-Iscc {
    $candidates = @(
        'D:\Program Files (x86)\Inno Setup 6\ISCC.exe',
        'C:\Program Files (x86)\Inno Setup 6\ISCC.exe',
        'C:\Program Files\Inno Setup 6\ISCC.exe',
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
    )
    foreach ($c in $candidates) { if (Test-Path $c) { return $c } }

    # 退而求其次：从卸载项里读安装位置
    $roots = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($r in $roots) {
        $item = Get-ItemProperty $r -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -match 'Inno Setup' } | Select-Object -First 1
        if ($item -and $item.InstallLocation) {
            $p = Join-Path $item.InstallLocation 'ISCC.exe'
            if (Test-Path $p) { return $p }
        }
    }
    return $null
}

$iscc = Find-Iscc
if (-not $iscc) { throw "找不到 ISCC.exe。请先安装 Inno Setup 6：winget install JRSoftware.InnoSetup" }

if (-not $SkipBuild) {
    & (Join-Path $proj 'build.ps1') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 失败" }
}

# 语言包必须在打包目录里，ISCC 按相对路径找
$isl = Join-Path $here 'ChineseSimplified.isl'
if (-not (Test-Path $isl)) { throw "缺少简体中文语言包 ChineseSimplified.isl" }

$dist = Join-Path $proj 'dist'
if (-not (Test-Path $dist)) { New-Item -ItemType Directory -Path $dist | Out-Null }

& $iscc (Join-Path $here 'installer.iss')
if ($LASTEXITCODE -ne 0) { throw "ISCC 编译失败（exit $LASTEXITCODE）" }

$setup = Get-ChildItem $dist -Filter '*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $setup) { throw "没有生成安装包" }

$hash = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash
$sumFile = Join-Path $dist 'SHA256SUMS.txt'
@(
    "$hash  $($setup.Name)"
    "# 校验方法（Windows 10 及以上）："
    "#   certutil -hashfile $($setup.Name) SHA256"
    "# 本软件开源免费；如果你花钱买到它，说明你被骗了，请立即退款并举报卖家。"
) | Set-Content -Path $sumFile -Encoding UTF8

""
"安装包  : $($setup.FullName)"
"大小    : {0:N1} MB" -f ($setup.Length / 1MB)
"SHA-256 : $hash"
"校验文件: $sumFile"
