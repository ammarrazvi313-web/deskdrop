# install.ps1 — one-time AccLink setup on THIS machine (the main laptop/server)
$ErrorActionPreference = 'Stop'

Write-Host "==> Installing Python deps" -ForegroundColor Cyan
python -m pip install --user pystray pywebview requests pillow

Write-Host "==> Installing Syncthing (file sync engine)" -ForegroundColor Cyan
winget install --id Syncthing.Syncthing -e --accept-source-agreements --accept-package-agreements --silent

Write-Host "==> Creating startup shortcut" -ForegroundColor Cyan
$startup = [Environment]::GetFolderPath('Startup')
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut("$startup\AccLink.lnk")
$sc.TargetPath = "pythonw.exe"
$sc.Arguments = "`"$PWD\acclink.py`""
$sc.WorkingDirectory = "$PWD"
$sc.WindowStyle = 7
$sc.Save()

Write-Host "`nDone. AccLink will start with Windows (tray icon)." -ForegroundColor Green
Write-Host "Run now:  pythonw C:\Users\<you>\acclink\acclink.py" -ForegroundColor Yellow
Write-Host "Dashboard opens automatically; tray icon has Open/Quit menu."
