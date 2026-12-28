# deskdrop-autostart.ps1 — run at user logon via Task Scheduler.
#
# Starts `deskdrop serve` (receiver + dashboard) and `deskdrop sync` (clipboard sync).
# Portable across machines: auto-detects the deskdrop CLI and the first online
# Tailscale peer. Override with env vars:
#   $env:DESKDROP_PEER   — peer hostname/IP to sync clipboard with
#   $env:DESKDROP_PORT   — port (default 47819)
#
# Install as a scheduled task (run once, elevated or as the user):
#   powershell -NoProfile -ExecutionPolicy Bypass -File deskdrop-autostart.ps1 -Install
# Uninstall:
#   powershell -NoProfile -ExecutionPolicy Bypass -File deskdrop-autostart.ps1 -Uninstall
#
# Or run manually to start deskdrop now (no install):
#   powershell -NoProfile -ExecutionPolicy Bypass -File deskdrop-autostart.ps1

param(
  [switch]$Install,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Continue'
$taskName = 'deskdrop-autostart'
$scriptPath = $MyInvocation.MyCommand.Path
$logDir = "$env:USERPROFILE\.deskdrop\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$autostartLog = "$logDir\autostart.log"

# --- Install / Uninstall ---
if ($Install) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit 0
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $settings -Description 'deskdrop: KVM file transfer over Tailscale' -Force | Out-Null
  Write-Output "Installed scheduled task '$taskName'. deskdrop will start at logon."
  exit 0
}
if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Removed scheduled task '$taskName'."
  exit 0
}

# --- Start deskdrop ---

# Resolve peer: env var > auto-detect first online Tailscale peer
$port = if ($env:DESKDROP_PORT) { $env:DESKDROP_PORT } else { '47819' }
$peer = $env:DESKDROP_PEER

if (-not $peer) {
  try {
    $statusJson = & tailscale status --json 2>$null | ConvertFrom-Json
    $onlinePeer = $statusJson.Peer.PSObject.Properties.Value |
      Where-Object { $_.Online -eq $true } |
      Select-Object -First 1
    if ($onlinePeer) { $peer = $onlinePeer.HostName }
  } catch { }
}
if (-not $peer) {
  "$(Get-Date -Format o) ERROR: no peer specified and no online Tailscale peer found" |
    Out-File $autostartLog -Append
  exit 1
}

# Resolve deskdrop CLI entry point (global npm install, local build, or source)
$candidates = @(
  "$env:APPDATA\npm\node_modules\deskdrop\dist\cli.js",
  "$env:USERPROFILE\deskdrop\dist\cli.js",
  "$env:USERPROFILE\Downloads\deskdrop-main\dist\cli.js"
)
$cli = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $cli) {
  # Try to find it via the deskdrop command
  $cmd = Get-Command deskdrop -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -match '\.cmd$') {
    # Resolve the .cmd shim to the actual JS file
    $shim = Get-Content $cmd.Source -ErrorAction SilentlyContinue
    $jsPath = $shim | Where-Object { $_ -match 'cli\.js' } | Select-Object -First 1
    if ($jsPath) {
      $jsPath = $jsPath -replace '.*node_modules', "$env:APPDATA\npm\node_modules" -replace '"', ''
      if (Test-Path $jsPath) { $cli = $jsPath }
    }
  }
}
if (-not $cli) {
  "$(Get-Date -Format o) ERROR: deskdrop cli.js not found" | Out-File $autostartLog -Append
  exit 1
}

# Resolve node executable
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

# Kill stale deskdrop processes (node running cli.js with serve/sync)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'cli\.js.*(serve|sync)' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

# Start receiver + dashboard (independent hidden process)
Start-Process -FilePath $node `
  -ArgumentList "`"$cli`" serve --port $port" `
  -WindowStyle Hidden `
  -RedirectStandardOutput "$logDir\serve.out.log" `
  -RedirectStandardError "$logDir\serve.err.log"

# Wait for server to be ready (poll health endpoint)
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/v1/health" -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch { Start-Sleep -Milliseconds 500 }
}

if (-not $ready) {
  "$(Get-Date -Format o) ERROR: serve failed to start" | Out-File $autostartLog -Append
  exit 1
}

# Start clipboard sync daemon (independent hidden process)
Start-Process -FilePath $node `
  -ArgumentList "`"$cli`" sync --peer $peer --port $port --interval 1500" `
  -WindowStyle Hidden `
  -RedirectStandardOutput "$logDir\sync.out.log" `
  -RedirectStandardError "$logDir\sync.err.log"

"$(Get-Date -Format o) started serve+sync peer=$peer port=$port cli=$cli" |
  Out-File $autostartLog -Append
