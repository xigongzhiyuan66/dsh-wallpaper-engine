# Install dsh-wallpaper-engine into a DSH profile.
# Usage: powershell -ExecutionPolicy Bypass -File install.ps1
#        powershell -ExecutionPolicy Bypass -File install.ps1 -ProfileDir "D:\dsh\profiles\desktop"

param(
  [string]$ProfileDir = (Join-Path $HOME ".dsh\profiles\desktop")
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkg = "dsh-wallpaper-engine"

if (-not (Test-Path (Join-Path $ProfileDir "package.json"))) {
  Write-Host "找不到 DSH 配置目录：$ProfileDir" -ForegroundColor Red
  Write-Host "用 -ProfileDir 参数指定，例如：-ProfileDir `"D:\dsh\profiles\desktop`"" -ForegroundColor Yellow
  exit 1
}

# 1. Copy the package next to the other local plugins.
$target = Join-Path $ProfileDir "local-plugins\$pkg"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
Copy-Item $here $target -Recurse
Remove-Item (Join-Path $target "install.ps1") -ErrorAction SilentlyContinue
Write-Host "已复制到 $target"

# 2. Declare it as a dependency and a bundle layer.
$manifest = Join-Path $ProfileDir "package.json"
Copy-Item $manifest "$manifest.bak-wallpaper-engine" -Force
$json = Get-Content $manifest -Raw | ConvertFrom-Json

if (-not $json.dependencies) {
  $json | Add-Member -MemberType NoteProperty -Name dependencies -Value (New-Object psobject)
}
$json.dependencies | Add-Member -MemberType NoteProperty -Name $pkg -Value "file:local-plugins/$pkg" -Force

if (-not $json.dsh) { $json | Add-Member -MemberType NoteProperty -Name dsh -Value (New-Object psobject) }
if (-not $json.dsh.profile) { $json.dsh | Add-Member -MemberType NoteProperty -Name profile -Value (New-Object psobject) }
$bundles = @()
if ($json.dsh.profile.bundles) { $bundles = @($json.dsh.profile.bundles) }
if ($bundles -notcontains $pkg) { $bundles += $pkg }
$json.dsh.profile | Add-Member -MemberType NoteProperty -Name bundles -Value $bundles -Force

[System.IO.File]::WriteAllText($manifest, ($json | ConvertTo-Json -Depth 12),
  (New-Object System.Text.UTF8Encoding($false)))
Write-Host "已写入 package.json（备份：package.json.bak-wallpaper-engine）"

# 3. Link it with the pnpm that ships inside DSH.
$runtime = Join-Path $env:USERPROFILE ".dsh\dsh-runtimes\dsh-primary-runtime"
$node = Join-Path $runtime "dependencies\node\node.exe"
$pnpm = Join-Path $runtime "dependencies\pnpm\bin\pnpm.cjs"
if (-not (Test-Path $node) -or -not (Test-Path $pnpm)) {
  Write-Host "找不到 DSH 自带的 node/pnpm，请手动在配置目录执行 pnpm install" -ForegroundColor Yellow
  exit 1
}
Push-Location $ProfileDir
try {
  & $node $pnpm install
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "装好了。重启 DSH，右下角会出现「壁纸」按钮。" -ForegroundColor Green
Write-Host "第一次要选一张壁纸；壁纸库会自动从 Steam 里找。" -ForegroundColor Green
