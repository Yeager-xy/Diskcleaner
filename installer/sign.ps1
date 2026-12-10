param(
    # 你的代码签名证书（.pfx）。从证书颁发机构购买后导出成 pfx 文件。
    [string]$PfxPath,
    [string]$PfxPassword,
    # 时间戳服务。带时间戳的签名在证书过期后依然有效。
    [string]$TimestampUrl = 'http://timestamp.digicert.com',
    # 仅用于验证脚本本身能跑通：临时生成自签名证书签一个测试副本。
    # 自签名证书在别人电脑上仍然显示「未知发布者」，不要用它分发。
    [switch]$SelfTest
)

# =====================================================================
#  给 DiskCleaner 的可执行文件与安装包做 Authenticode 签名
#
#  说明：本脚本用 Windows 自带的 Set-AuthenticodeSignature，
#        不需要安装 Windows SDK 或 signtool。
#
#  用法（购买证书后）：
#     powershell -ExecutionPolicy Bypass -File installer\sign.ps1 `
#         -PfxPath D:\certs\mycert.pfx -PfxPassword 你的密码
#
#  签名能做与不能做的事：
#    能做——证明这个文件确实由你发布、并且在发布后没有被篡改；
#           配合时间戳，证书过期后签名依然有效。
#    不能做——阻止别人把安装包转发、上传到网盘或打包售卖。
#           防止转卖靠的是许可条款（LICENSE.txt）与举报，不是签名。
# =====================================================================

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$proj = Split-Path -Parent $here

$targets = @(
    (Join-Path $proj 'bin\DiskCleaner.exe'),
    (Join-Path $proj 'dist\DiskCleaner-1.0.0-setup.exe')
)
foreach ($t in $targets) {
    if (-not (Test-Path $t)) { throw "找不到待签名文件：$t" }
}

$cert = $null
$selfTestOutput = $null

if ($SelfTest) {
    Write-Host "【自签名测试】只验证脚本能跑通，签出来的文件在别人电脑上仍显示「未知发布者」。" -ForegroundColor Yellow
    Write-Host "              不要用自签名证书分发。"
    $cert = New-SelfSignedCertificate -Type CodeSigningCert `
        -Subject "CN=DiskCleaner SelfTest (NOT FOR DISTRIBUTION)" `
        -CertStoreLocation 'Cert:\CurrentUser\My' `
        -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(1)

    # 自签名会污染正式产物，所以在临时目录里签副本
    $tmp = Join-Path $env:TEMP 'dc-signtest'
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $selfTestOutput = @()
    foreach ($t in $targets) {
        $copy = Join-Path $tmp (Split-Path -Leaf $t)
        Copy-Item $t $copy
        $selfTestOutput += $copy
    }
    $targets = $selfTestOutput
}
else {
    if (-not $PfxPath) { throw "请用 -PfxPath 指定代码签名证书（.pfx）；没有证书时签名无从谈起。" }
    if (-not (Test-Path $PfxPath)) { throw "找不到证书文件：$PfxPath" }
    $sec = ConvertTo-SecureString -String $PfxPassword -AsPlainText -Force
    $cert = Get-PfxCertificate -FilePath $PfxPath
    if (-not $cert) {
        $cert = (Import-PfxCertificate -FilePath $PfxPath -CertStoreLocation 'Cert:\CurrentUser\My' -Password $sec)
    }
}

Write-Host ""
Write-Host "证书主体: $($cert.Subject)"
Write-Host "有效期至: $($cert.NotAfter)"
Write-Host ""

$failed = 0
foreach ($t in $targets) {
    try {
        $sig = Set-AuthenticodeSignature -FilePath $t -Certificate $cert -TimestampServer $TimestampUrl
        if ($sig.Status -eq 'Valid') {
            Write-Host ("  签名成功  {0}" -f (Split-Path -Leaf $t)) -ForegroundColor Green
        }
        else {
            # 时间戳服务器连不上时签名本身没问题，只是状态显示异常，如实报出来
            Write-Host ("  已签名但状态为 {0}  {1}" -f $sig.Status, (Split-Path -Leaf $t)) -ForegroundColor Yellow
            if ($sig.StatusMessage) { Write-Host "     $($sig.StatusMessage)" }
        }
    }
    catch {
        Write-Host ("  签名失败  {0} : {1}" -f (Split-Path -Leaf $t), $_.Exception.Message) -ForegroundColor Red
        $failed++
    }
}

Write-Host ""
Write-Host "校验结果："
Get-AuthenticodeSignature $targets | ForEach-Object {
    Write-Host ("  {0,-40} {1}" -f (Split-Path -Leaf $_.Path), $_.Status)
}

if ($SelfTest) {
    Write-Host ""
    Write-Host "测试副本位于：$env:TEMP\dc-signtest" -ForegroundColor Yellow
    Write-Host "记住：自签名 ≠ 可信签名，正式分发前请购买代码签名证书。" -ForegroundColor Yellow
}

if ($failed -gt 0) { exit 1 }
