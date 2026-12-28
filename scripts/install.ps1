# install.ps1 — one-command installer for deskdrop on Windows.
#
# Downloads the latest deskdrop from GitHub, builds it, installs globally,
# sets up Task Scheduler autostart, and starts it now.
#
# Usage (run in PowerShell on the target machine):
#   irm https://raw.githubusercontent.com/ammarrazvi313-web/deskdrop/main/scripts/install.ps1 | iex
#
# Or download and run:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$repo = 'ammarrazvi313-web/deskdrop'
$branch = 'main'
$workDir = Join-Path $env:TEMP 'deskdrop-install'
$zipPath = Join-Path $workDir 'deskdrop.zip'
$extractDir = Join-Path $workDir 'extracted'
$srcDir = $null

Write-Host "=== deskdrop installer ===" -ForegroundColor Cyan

# --- Prerequisites ---
foreach ($cmd in @('node', 'npm', 'git')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "ERROR: $cmd not found. Install Node.js 18+ and Git first." -ForegroundColor Red
    exit 1
  }
}
$nodeVer = (node --version) -replace 'v',''
if ([version]$nodeVer -lt [version]'18.0.0') {
  Write-Host "ERROR: Node.js 18+ required (found $nodeVer)" -ForegroundColor Red
  exit 1
}
Write-Host "Node $nodeVer, npm $(npm --version)" -ForegroundColor Green

# --- Download latest source ---
Write-Host "`n[1/6] Downloading deskdrop from GitHub..." -ForegroundColor Cyan
if (Test-Path $workDir) { Remove-Item -Recurse -Force $workDir }
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

$zipUrl = "https://github.com/$repo/archive/refs/heads/$branch.zip"
try {
  Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -ErrorAction Stop
} catch {
  Write-Host "ERROR: download failed: $_" -ForegroundColor Red
  exit 1
}
Write-Host "  Downloaded $([math]::Round((Get-Item $zipPath).Length/1KB)) KB" -ForegroundColor Green

# --- Extract ---
Write-Host "`n[2/6] Extracting..." -ForegroundColor Cyan
Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
# GitHub zips extract to <repo>-<branch>/ — find the dir containing package.json
$srcDir = Get-ChildItem -Path $extractDir -Directory | ForEach-Object {
  $pj = Join-Path $_.FullName 'package.json'
  if (Test-Path $pj) { $_.FullName }
} | Select-Object -First 1
if (-not $srcDir) {
  # Fallback: search recursively for package.json with name=deskdrop
  $srcDir = Get-ChildItem -Path $extractDir -Recurse -Filter 'package.json' |
    Where-Object { (Get-Content $_.FullName -Raw | ConvertFrom-Json).name -eq 'deskdrop' } |
    Select-Object -First 1 -ExpandProperty DirectoryName
}
if (-not $srcDir) {
  Write-Host "ERROR: could not find package.json in extracted archive" -ForegroundColor Red
  exit 1
}
Write-Host "  Source: $srcDir" -ForegroundColor Green

# --- Install deps + build ---
Write-Host "`n[3/6] Installing dependencies and building..." -ForegroundColor Cyan
Push-Location $srcDir
try {
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: npm install failed (exit $LASTEXITCODE)" -ForegroundColor Red; exit 1 }
  npm run build
  if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: npm run build failed (exit $LASTEXITCODE)" -ForegroundColor Red; exit 1 }
  if (-not (Test-Path (Join-Path $srcDir 'dist\cli.js'))) {
    Write-Host "ERROR: build failed — dist/cli.js not found" -ForegroundColor Red
    exit 1
  }
  Write-Host "  Build OK" -ForegroundColor Green
} finally {
  Pop-Location
}

# --- Global install ---
Write-Host "`n[4/6] Installing deskdrop globally..." -ForegroundColor Cyan
npm uninstall -g deskdrop
npm install -g $srcDir
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: global install failed" -ForegroundColor Red; exit 1 }
$deskdrop = Get-Command deskdrop -ErrorAction SilentlyContinue
if (-not $deskdrop) {
  Write-Host "ERROR: deskdrop command not found after install" -ForegroundColor Red
  exit 1
}
$ver = (deskdrop --version 2>&1).Trim()
Write-Host "  Installed deskdrop $ver" -ForegroundColor Green

# --- Autostart ---
Write-Host "`n[5/6] Setting up autostart (Task Scheduler)..." -ForegroundColor Cyan
$autostartScript = Join-Path $srcDir 'scripts\deskdrop-autostart.ps1'
if (Test-Path $autostartScript) {
  powershell -NoProfile -ExecutionPolicy Bypass -File $autostartScript -Install
  Write-Host "  Autostart installed (starts at logon)" -ForegroundColor Green
} else {
  Write-Host "  WARNING: autostart script not found, skipping" -ForegroundColor Yellow
}

# --- Start now ---
Write-Host "`n[6/6] Starting deskdrop now..." -ForegroundColor Cyan
if (Test-Path $autostartScript) {
  powershell -NoProfile -ExecutionPolicy Bypass -File $autostartScript
} else {
  Start-Process -FilePath 'node' -ArgumentList "`"$(Join-Path $srcDir 'dist\cli.js')`" serve" -WindowStyle Hidden
}
Start-Sleep -Seconds 3

# --- Verify ---
$health = $null
try { $health = Invoke-RestMethod -Uri 'http://127.0.0.1:47819/v1/health' -TimeoutSec 5 } catch { }
if ($health) {
  Write-Host "`n=== deskdrop is RUNNING ===" -ForegroundColor Green
  Write-Host "  Version:  $($health.version)"
  Write-Host "  Host:     $($health.host)"
  Write-Host "  Tailscale IP: $($health.selfIp)"
  Write-Host "  Dashboard: http://$($health.selfIp):47819/"
  Write-Host "  Drop zone: http://$($health.selfIp):47819/drop"
  Write-Host "  Inbox:    $($health.inboxDir)"
} else {
  Write-Host "`nWARNING: deskdrop installed but health check failed." -ForegroundColor Yellow
  Write-Host "  Try running: deskdrop serve" -ForegroundColor Yellow
}

Write-Host "`n=== Done! ===" -ForegroundColor Cyan
Write-Host "Copy a file on the other PC, move cursor here, Ctrl+V to paste."
Write-Host "Or use the drop zone: http://$($health.selfIp):47819/drop"
