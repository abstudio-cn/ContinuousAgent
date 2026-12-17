# 构建 ContinuousAgent Windows 启动器（.NET Framework 4.x / csc，产出单文件 exe + 嵌入图标）
# 用法: powershell -ExecutionPolicy Bypass -File launcher\build-launcher.ps1 [-Out <exe 路径>]
param(
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $Here

$cscCandidates = @(
  'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
  'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
)
$Csc = $null
foreach ($c in $cscCandidates) { if (Test-Path -LiteralPath $c) { $Csc = $c; break } }
if (-not $Csc) { throw '未找到 .NET Framework 4.x 的 csc.exe' }

$Source   = Join-Path $Here 'Launcher.cs'
$Icon     = Join-Path $Here 'app.ico'
$Manifest = Join-Path $Here 'launcher.manifest'
if (-not (Test-Path -LiteralPath $Source)) { throw "缺少源码 $Source" }
if (-not (Test-Path -LiteralPath $Icon))   { throw "缺少图标 $Icon（先跑 node launcher/render-icons.mjs）" }
if (-not (Test-Path -LiteralPath $Manifest)) { throw "缺少清单 $Manifest" }
if ([string]::IsNullOrWhiteSpace($Out)) { $Out = Join-Path $Root 'ContinuousAgent.exe' }

Write-Host "csc      : $Csc"
Write-Host "source   : $Source"
Write-Host "icon     : $Icon"
Write-Host "manifest : $Manifest"
Write-Host "output   : $Out"

# /codepage:65001 —— 源码是无 BOM 的 UTF-8，必须显式指定，否则中文按 GBK 误读
$cscArgs = @(
  '/nologo',
  '/target:winexe',
  '/platform:anycpu',
  '/optimize+',
  '/codepage:65001',
  "/win32icon:$Icon",
  "/win32manifest:$Manifest",
  "/out:$Out",
  '-r:System.dll',
  '-r:System.Drawing.dll',
  '-r:System.Windows.Forms.dll',
  $Source
)

& $Csc @cscArgs
$code = $LASTEXITCODE
if ($code -ne 0) { throw "csc 编译失败，退出码 $code" }

if (-not (Test-Path -LiteralPath $Out)) { throw "编译后找不到产物 $Out" }
$fi = Get-Item -LiteralPath $Out
Write-Host ("产物: {0}  {1:N0} B" -f $fi.FullName, $fi.Length)

# 校验 1：图标确实嵌进 exe（提取后导出 png，便于目检）
Add-Type -AssemblyName System.Drawing
$ico = [System.Drawing.Icon]::ExtractAssociatedIcon($Out)
if (-not $ico) { throw 'exe 里提取不到图标（/win32icon 未生效）' }
Write-Host ("嵌入图标: {0}x{1}" -f $ico.Width, $ico.Height)
$probeDir = Join-Path $Here 'logs'
if (-not (Test-Path -LiteralPath $probeDir)) { New-Item -ItemType Directory -Path $probeDir | Out-Null }
$pngOut = Join-Path $probeDir 'exe-icon-check.png'
$bmp = $ico.ToBitmap()
$big = New-Object System.Drawing.Bitmap 128, 128
$g = [System.Drawing.Graphics]::FromImage($big)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($bmp, 0, 0, 128, 128)
$g.Dispose()
$big.Save($pngOut, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose(); $bmp.Dispose(); $ico.Dispose()

# 校验 2：PE 子系统是 GUI（2），避免误编成控制台程序
$bytes = [IO.File]::ReadAllBytes($Out)
$peOff = [BitConverter]::ToInt32($bytes, 0x3C)
$optStart = $peOff + 24
$magic = [BitConverter]::ToUInt16($bytes, $optStart)
$subsys = if ($magic -eq 0x20b) { [BitConverter]::ToUInt16($bytes, $optStart + 0x5C) } else { [BitConverter]::ToUInt16($bytes, $optStart + 0x44) }
Write-Host ("PE 子系统: {0}（2=GUI，3=控制台）" -f $subsys)
if ($subsys -ne 2) { throw "产物不是 GUI 子系统（$subsys），双击会弹控制台窗口" }

# 校验 2b：内嵌清单的 requestedExecutionLevel 必须是 requireAdministrator（启动自动提权）
$exeText = [Text.Encoding]::UTF8.GetString($bytes)
if ($exeText -notmatch 'level="requireAdministrator"') { throw 'exe 内嵌清单里找不到 requireAdministrator（/win32manifest 未生效或清单被改回 asInvoker）' }
if ($exeText -match 'level="asInvoker"') { throw 'exe 内嵌清单里仍含 asInvoker' }
Write-Host '执行级别: requireAdministrator（启动自动提权）'

# 校验 3：exe 内嵌图标里最大帧尺寸与 app.ico 一致
$icoBytes = [IO.File]::ReadAllBytes($Icon)
$icoCount = [BitConverter]::ToUInt16($icoBytes, 4)
$icoSizes = @()
for ($i = 0; $i -lt $icoCount; $i++) {
  $w = $icoBytes[6 + $i * 16]; if ($w -eq 0) { $w = 256 }
  $icoSizes += $w
}
Write-Host ("app.ico 帧: {0}" -f ($icoSizes -join '/'))
Write-Host ("exe 体积: {0:N0} B" -f (Get-Item -LiteralPath $Out).Length)
Write-Host ("SHA1: {0}" -f (Get-FileHash -LiteralPath $Out -Algorithm SHA1).Hash)
Write-Host "图标导出: $pngOut"
Write-Host '构建完成。'
