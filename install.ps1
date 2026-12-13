# Servix installer (Windows)
#
#   irm https://raw.githubusercontent.com/drocketxx/Servix/main/install.ps1 | iex
#
# Environment overrides:
#   $env:SERVIX_VERSION = 'v0.1.0'      # install a specific tag (default: main)
#   $env:SERVIX_DIR     = 'C:\servix'   # install directory
#
# NOTE: no param() block - this script is meant to be piped into iex, where a
# param block cannot be parsed. Configure it with environment variables instead.
$Version = if ($env:SERVIX_VERSION) { $env:SERVIX_VERSION } else { 'main' }
$InstallDir = if ($env:SERVIX_DIR) { $env:SERVIX_DIR } else { Join-Path $env:LOCALAPPDATA 'Servix' }

$ErrorActionPreference = 'Stop'
# Native tools (npm/node) write warnings to stderr; that must not abort the install.
$PSNativeCommandUseErrorActionPreference = $false
$ProgressPreference = 'SilentlyContinue'

$Repo = 'drocketxx/Servix'
$NodeMinMajor = 22

function Write-Info($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Write-Ok($message) { Write-Host " OK  $message" -ForegroundColor Green }
function Write-Warn2($message) { Write-Host "  !  $message" -ForegroundColor Yellow }
function Stop-WithError($message) { Write-Host "  x  $message" -ForegroundColor Red; exit 1 }

# --- requirements ------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Stop-WithError 'Node.js 22+ is required. Install it with: winget install OpenJS.NodeJS.LTS'
}
$nodeVersion = (& node -p 'process.versions.node')
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt $NodeMinMajor) {
  Stop-WithError "Node.js $NodeMinMajor+ required (found v$nodeVersion). Upgrade with: winget upgrade OpenJS.NodeJS.LTS"
}
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) { Stop-WithError 'npm was not found next to Node.js' }
Write-Ok "Node.js v$nodeVersion"

# --- download ----------------------------------------------------------------
$temp = Join-Path $env:TEMP ("servix-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $archiveUrl = if ($Version -eq 'main') {
    "https://github.com/$Repo/archive/refs/heads/main.zip"
  } else {
    "https://github.com/$Repo/archive/refs/tags/$Version.zip"
  }
  Write-Info "Downloading Servix ($Version)..."
  $zip = Join-Path $temp 'servix.zip'
  Invoke-WebRequest -Uri $archiveUrl -OutFile $zip -UseBasicParsing

  Write-Info 'Extracting...'
  Expand-Archive -Path $zip -DestinationPath $temp -Force
  $srcDir = Get-ChildItem $temp -Directory | Where-Object { $_.Name -like 'Servix-*' } | Select-Object -First 1
  if (-not $srcDir) { Stop-WithError 'Unexpected archive layout' }

  # --- install ---------------------------------------------------------------
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  Write-Info "Installing to $InstallDir..."
  # Keep an existing config and runtime state; replace only the code.
  $keep = @('servix.json', '.servix-state', 'certs', '.acme', 'logs', 'node_modules')
  Get-ChildItem $srcDir.FullName | ForEach-Object {
    if ($keep -contains $_.Name) { return }
    $target = Join-Path $InstallDir $_.Name
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Copy-Item $_.FullName -Destination $target -Recurse -Force
  }

  Push-Location $InstallDir
  try {
    Write-Info 'Installing dependencies (this can take a minute)...'
    $null = & cmd.exe /d /s /c 'npm ci --no-audit --no-fund 2>nul' 2>$null
    if ($LASTEXITCODE -ne 0) { $null = & cmd.exe /d /s /c 'npm install --no-audit --no-fund' 2>$null }

    Write-Info 'Building server + dashboard...'
    $buildOutput = & cmd.exe /d /s /c 'npm run build 2>&1'
    if ($LASTEXITCODE -ne 0) {
      $buildOutput | Select-Object -Last 20 | ForEach-Object { Write-Host $_ }
      Stop-WithError 'Build failed (see the output above)'
    }
  } finally {
    Pop-Location
  }
  Write-Ok 'Servix built'

  # --- first-run config ------------------------------------------------------
  # Ask for the dashboard path (default /c0nfig) when no config exists yet.
  $configPath = Join-Path $InstallDir 'servix.json'
  if (-not (Test-Path $configPath)) {
    $chosen = $env:SERVIX_WIZARD_PATH
    if (-not $chosen) {
      try { $chosen = Read-Host 'Dashboard path [/c0nfig]' } catch { $chosen = '' }
    }
    if (-not $chosen) { $chosen = '/c0nfig' }
    if (-not $chosen.StartsWith('/')) { $chosen = "/$chosen" }
    @"
{
  "wizard": { "path": "$chosen" },
  "dashboard": { "retention_hours": 24 },
  "servers": []
}
"@ | Set-Content -Path $configPath -Encoding utf8
    Write-Ok "Created servix.json (dashboard at $chosen)"
  } else {
    Write-Ok 'Kept existing servix.json'
  }

  # --- bundled Node runtime ---------------------------------------------------
  # Copy the Node used to build into the install so `servix` never depends on a
  # system Node again.
  $runtimeDir = Join-Path $InstallDir 'runtime'
  if (Test-Path $runtimeDir) { Remove-Item $runtimeDir -Recurse -Force }
  New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
  Copy-Item (Join-Path (Split-Path (Get-Command node).Source) '*') $runtimeDir -Recurse -Force
  $bundledNode = Join-Path $runtimeDir 'node.exe'
  if (-not (Test-Path $bundledNode)) { Stop-WithError 'Could not bundle the Node runtime' }
  Write-Ok "Bundled Node $(& $bundledNode -v) into $runtimeDir"

  # --- launcher --------------------------------------------------------------
  $binDir = Join-Path $env:LOCALAPPDATA 'Servix\bin'
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null
  $launcher = Join-Path $binDir 'servix.cmd'
  $launcherBody = @(
    '@echo off',
    "REM Servix launcher - uses the bundled Node runtime (no system Node needed)",
    "if not defined SERVIX_CONFIG set `"SERVIX_CONFIG=$InstallDir\servix.json`"",
    "`"$bundledNode`" `"$InstallDir\server\dist\cli\index.js`" %*"
  ) -join "`r`n"
  Set-Content -Path $launcher -Value $launcherBody -Encoding ascii
  Write-Ok "Installed launcher: $launcher"

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($userPath -notlike "*$binDir*") {
    [Environment]::SetEnvironmentVariable('Path', "$userPath;$binDir", 'User')
    Write-Ok "Added $binDir to your PATH"
  }

  # --- admin password ---------------------------------------------------------
  # Generate a first password so the dashboard is usable immediately. It is
  # applied AFTER the server starts (see below) so the running process reloads
  # the config; otherwise it would still show the first-run setup screen.
  $adminPassword = ''
  $hashScript = Join-Path $temp 'hash-password.cjs'
  @'
const bcrypt = require(process.argv[2]);
console.log(bcrypt.hashSync(process.env.SERVIX_NEW_PASSWORD, 12));
'@ | Set-Content -Path $hashScript -Encoding ascii
  function Set-AdminPassword([string]$password) {
    $env:SERVIX_NEW_PASSWORD = $password
    $hash = & node $hashScript (Join-Path $InstallDir 'node_modules\bcryptjs') 2>$null
    Remove-Item Env:SERVIX_NEW_PASSWORD -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0 -or -not $hash) { return $false }
    $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
    $cfg | Add-Member -NotePropertyName admin -NotePropertyValue ([pscustomobject]@{ password_hash = "$hash".Trim() }) -Force
    $cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $configPath -Encoding utf8
    return $true
  }
  if ($env:SERVIX_NO_PASSWORD -ne '1') {
    Add-Type -AssemblyName System.Security
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%^&*'
    $bytes = New-Object byte[] 16
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $adminPassword = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
    if (-not (Set-AdminPassword $adminPassword)) { $adminPassword = '' }
  }

  # --- make the command usable in this session -------------------------------
  # Windows does not refresh PATH in an open terminal, so add it here too.
  if (($env:Path -split ';') -notcontains $binDir) { $env:Path = "$binDir;$env:Path" }

  # --- start ------------------------------------------------------------------
  $cli = Join-Path $InstallDir 'server\dist\cli\index.js'
  $port = if ($env:SERVIX_PORT) { [int]$env:SERVIX_PORT } else { 80 }
  $wizardPath = '/c0nfig'
  try { $cfgJson = (Get-Content $configPath -Raw | ConvertFrom-Json); if ($cfgJson.wizard.path) { $wizardPath = $cfgJson.wizard.path } } catch { }
  $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1).IPAddress
  $portLabel = if ($port -eq 80) { '' } else { ":$port" }
  $lanUrl = "http://$($(if ($lanIp) { $lanIp } else { 'localhost' }))$portLabel$wizardPath"
  $startOutput = & node $cli start 2>&1
  $started = ($LASTEXITCODE -eq 0)
  if (-not $started) {
    $startOutput | ForEach-Object { Write-Host $_ }
    Write-Warn2 'Could not start automatically (port in use or needs an elevated terminal).'
  }
  if ($started) {
    $ready = $false
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $null = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/status" -UseBasicParsing -TimeoutSec 2
        $ready = $true
        break
      } catch { }
    }
    if (-not $ready) { Write-Warn2 'The server did not answer yet - check "servix logs".' }
    # Apply the generated password now that the server is up: `repass` makes the
    # running process reload the config, then we store our own hash again.
    if ($adminPassword) {
      $env:SERVIX_CONFIG = $configPath
      & node $cli repass --generate | Out-Null
      if (-not (Set-AdminPassword $adminPassword)) { $adminPassword = '' }
    }
  }

  # --- done ------------------------------------------------------------------
  Write-Host ''
  Write-Host 'Servix is installed and running' -ForegroundColor Green
  Write-Host ''
  if ($adminPassword) {
    Write-Host "  Login:     admin / $adminPassword" -ForegroundColor Cyan
    Write-Host '             (save it now - it is not shown again)'
    Write-Host '             Forgot it?  servix repass --generate'
  } else {
    Write-Host '  Login:     set the admin password on first visit' -ForegroundColor Cyan
    Write-Host '             Set or reset it later with: servix repass --generate'
  }
  Write-Host "  Dashboard: $lanUrl" -ForegroundColor Cyan
  Write-Host "  Config:    $configPath"
  Write-Host ''
  Write-Host '  Commands:  servix status | logs | stop | restart | update | repass' -ForegroundColor Cyan
  Write-Host '  Tip: ports 80/443 need an elevated terminal (Run as Administrator).'
  Write-Host '       Use $env:SERVIX_PORT=8080 before installing to try without elevation.'
  Write-Host ''
  # Open the dashboard in the default browser (best effort).
  try { Start-Process "http://localhost:$port$wizardPath" } catch { }
  try { Start-Process "http://localhost:$port$wizardPath" } catch { }
} finally {
  Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
}
