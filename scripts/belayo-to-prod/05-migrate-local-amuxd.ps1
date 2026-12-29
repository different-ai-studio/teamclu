# Phase 4 Step 5 (Windows PowerShell): Migrate local white-label amuxd &
# personal secrets (%USERPROFILE%\.amuxd-<brand>) into official TeamClu
# (%USERPROFILE%\.amuxd) and retarget backend.toml to Hangzhou Prod.
#
# Usage:
#   pwsh -File scripts/belayo-to-prod/05-migrate-local-amuxd.ps1 [-Brand betly] [-DryRun]

param(
  [string]$Brand = "",
  [switch]$DryRun,
  [string]$ProdApiUrl = "https://api.teamclu.cn",
  [string]$ProdMqttUrl = "wss://mqtt.teamclu.cn/mqtt"
)

$ErrorActionPreference = "Stop"

if (-not $Brand) {
  foreach ($candidate in @("betly", "teamclaw")) {
    if (Test-Path (Join-Path $HOME ".amuxd-$candidate")) {
      $Brand = $candidate
      break
    }
  }
}

if (-not $Brand) {
  Write-Host "No legacy .amuxd-betly or .amuxd-teamclaw directory found. Nothing to migrate."
  exit 0
}

$srcAmuxd = Join-Path $HOME ".amuxd-$Brand"
$dstAmuxd = Join-Path $HOME ".amuxd"
$srcHome  = Join-Path $HOME ".$Brand"
$dstHome  = Join-Path $HOME ".teamclu"
$ts       = Get-Date -Format "yyyyMMddHHmmss"

if (-not (Test-Path $srcAmuxd)) {
  throw "Source directory $srcAmuxd does not exist."
}

Write-Host "=== Local amuxd Migration ($srcAmuxd -> $dstAmuxd) ==="
if ($DryRun) { Write-Host "Mode: DRY-RUN (no files will be changed)" }

function Rewrite-BackendToml([string]$Path) {
  $text = Get-Content -Raw -Encoding UTF8 $Path
  $text = $text -replace 'https://teamclaw-api\.ucar\.cc', $ProdApiUrl
  $text = $text -replace 'wss://mqtt\.service\.ucar\.cc/mqtt', $ProdMqttUrl
  $text = $text -replace 'mqtt://transport\.service\.ucar\.cc:1883', $ProdMqttUrl
  $text = $text -replace '(?m)^(\s*refresh_token\s*=\s*)"[^"]*"', '$1""'
  $text = $text -replace '(?m)^(\s*access_token\s*=\s*)"[^"]*"', '$1""'
  Set-Content -Path $Path -Value $text -Encoding UTF8 -NoNewline
}

if (-not $DryRun) {
  New-Item -ItemType Directory -Force -Path (Join-Path $dstAmuxd "teams") | Out-Null
  New-Item -ItemType Directory -Force -Path $dstHome | Out-Null
  if ((Get-ChildItem (Join-Path $dstAmuxd "teams") -ErrorAction SilentlyContinue).Count -gt 0) {
    $backup = Join-Path $HOME ".amuxd.backup.$ts"
    Write-Host "Backing up existing $dstAmuxd -> $backup"
    Copy-Item -Recurse -Force $dstAmuxd $backup
  }
}

$srcTeams = Join-Path $srcAmuxd "teams"
if (Test-Path $srcTeams) {
  Get-ChildItem -Directory $srcTeams | ForEach-Object {
    if ($_.Name -eq "_unclaimed") { return }
    $targetDir = Join-Path (Join-Path $dstAmuxd "teams") $_.Name
    if (Test-Path $targetDir) {
      Write-Host "  [skip] team $($_.Name) already exists"
      return
    }
    Write-Host "  [copy] team $($_.Name)"
    if (-not $DryRun) {
      Copy-Item -Recurse -Force $_.FullName $targetDir
      $backendToml = Join-Path (Join-Path $targetDir "state") "backend.toml"
      if (Test-Path $backendToml) {
        Rewrite-BackendToml $backendToml
      }
    }
  }
}

$srcMcp = Join-Path $srcAmuxd "mcp.json"
$dstMcp = Join-Path $dstAmuxd "mcp.json"
if ((Test-Path $srcMcp) -and -not (Test-Path $dstMcp)) {
  Write-Host "  [copy] mcp.json"
  if (-not $DryRun) { Copy-Item -Force $srcMcp $dstMcp }
}

$srcSecrets = Join-Path $srcHome "secrets"
$dstSecrets = Join-Path $dstHome "secrets"
if ((Test-Path $srcSecrets) -and -not (Test-Path $dstSecrets)) {
  Write-Host "  [copy] personal secrets"
  if (-not $DryRun) { Copy-Item -Recurse -Force $srcSecrets $dstSecrets }
}

Write-Host ""
Write-Host "Local migration complete. Open official TeamClu and sign in via the Betly Admin Portal login link."
