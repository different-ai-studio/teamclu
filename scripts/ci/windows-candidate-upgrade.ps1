param(
  [Parameter(Mandatory = $true)][string]$CandidateDir,
  [Parameter(Mandatory = $true)][string]$OutDir
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$infoFile = Join-Path (Resolve-Path $CandidateDir) 'candidate.json'
$info = Get-Content -Raw $infoFile | ConvertFrom-Json
$oldVersion = $info.previous_version
$newVersion = $info.version
$oldInstaller = Join-Path $CandidateDir 'previous-setup.exe'
$expectedOld = $info.previous_installer_sha256
$expectedNew = $info.installer_sha256
. (Join-Path $PSScriptRoot 'windows-update-ui.ps1')

function Get-Sha256([string]$File) {
  (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()
}

$os = Get-CimInstance Win32_OperatingSystem
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64') { 'X64' } else { $env:PROCESSOR_ARCHITECTURE }
Write-Host "Isolated GitHub runner OS: $($os.Caption), build $($os.BuildNumber), architecture $arch"
if ($arch -ne 'X64') { throw 'Windows x64 runner required' }

if ((Get-Sha256 $oldInstaller) -ne $expectedOld) { throw 'Official previous Beta installer hash mismatch' }
Write-Host "Official $oldVersion installer SHA-256: $expectedOld"

$installer = Start-Process $oldInstaller -ArgumentList '/S' -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "Previous Beta installer exited $($installer.ExitCode)" }
$daemon = Get-ChildItem -Path $env:LOCALAPPDATA, $env:ProgramFiles -Filter 'amuxd.exe' -Recurse -Depth 3 -ErrorAction SilentlyContinue |
  Select-Object -First 1
if (-not $daemon) { throw 'Installed TeamClu directory was not found' }
$installDir = $daemon.DirectoryName
$programs = @(Get-ChildItem $installDir -Filter '*.exe' |
  Where-Object { $_.Name -notmatch '^(amuxd|teamclu-introspect|uninstall)' })
if ($programs.Count -ne 1) { throw 'Expected exactly one installed TeamClu desktop executable' }
$program = $programs[0]
$beforeMainHash = Get-Sha256 $program.FullName
$beforeDaemonHash = Get-Sha256 $daemon.FullName
$encodedProgram = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($program.FullName))
if (-not $encodedProgram.Contains($info.public_feed)) { throw 'Installed executable lacks the official domestic Beta endpoint' }
Remove-Variable encodedProgram
Write-Host "Official domestic feed baked into the installed executable: $($info.public_feed)"

$proxyDir = Join-Path $env:RUNNER_TEMP ("teamclu-candidate-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $proxyDir | Out-Null
$proxy = $null
try {
  $openssl = Get-Command openssl.exe -ErrorAction SilentlyContinue
  $opensslPath = if ($openssl) { $openssl.Source } else { Join-Path $env:ProgramFiles 'Git/usr/bin/openssl.exe' }
  if (-not (Test-Path $opensslPath)) { throw 'OpenSSL is required to create the process-local test CA' }
  $proxyScript = Join-Path $PSScriptRoot 'windows-candidate-proxy.cjs'
  $proxyArgs = @($proxyScript, $infoFile, $proxyDir, $opensslPath) | ForEach-Object { '"' + $_ + '"' }
  $proxy = Start-Process node.exe -ArgumentList $proxyArgs -PassThru -NoNewWindow
  $urlFile = Join-Path $proxyDir 'proxy-url.txt'
  # Proxy pre-fetches and SHA-256 verifies both live HTTPS candidate objects from
  # the domestic CDN before signaling readiness so the app's 30s updater timeout
  # never races cross-Pacific cold handshakes.
  $proxyDeadline = (Get-Date).AddSeconds(300)
  while (-not (Test-Path $urlFile)) {
    $proxy.Refresh()
    if ($proxy.HasExited -or (Get-Date) -ge $proxyDeadline) { throw 'Isolated candidate proxy failed to start' }
    Start-Sleep -Milliseconds 250
  }
  $candidateProxy = (Get-Content -Raw $urlFile).Trim()
  if ($candidateProxy -notmatch '^http://127[.]0[.]0[.]1:\d+$') { throw 'Unexpected candidate proxy address' }

  # These settings are inherited by the released app only. No machine trust
  # store, published endpoint, signed executable or updater option is changed.
  $appEnvironment = @{
    HTTPS_PROXY = $candidateProxy
    ALL_PROXY = $candidateProxy
    NO_PROXY = ''
    SSL_CERT_FILE = Join-Path $proxyDir 'ca.pem'
    SSL_CERT_DIR = ''
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
  }
  $original = @{}
  try {
    foreach ($name in $appEnvironment.Keys) {
      $original[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
      [Environment]::SetEnvironmentVariable($name, $appEnvironment[$name], 'Process')
    }
    $app = Start-Process $program.FullName -PassThru
  } finally {
    foreach ($name in $original.Keys) {
      [Environment]::SetEnvironmentVariable($name, $original[$name], 'Process')
    }
  }

  $restartPattern = '^(Restart Now|Restarting in|立即重启)'
  $oldVersionPattern = ('v?' + [regex]::Escape($oldVersion) + '([^0-9]|$)')
  $checkPattern = 'Check for updates|检查更新'
  $retryPattern = '^(Retry|重试)$'
  $clickedCheck = $false
  $retryClicks = 0
  $lastRetryAt = [DateTime]::MinValue
  $languageSelected = $false
  $startSeen = $false
  $restartButton = $null
  $endOfCheck = (Get-Date).AddSeconds(210)
  do {
    $app.Refresh()
    if ($app.HasExited) { Show-AppDiagnostics $app.Id; throw "Previous official Beta exited before updating ($($app.ExitCode))" }
    if (-not $startSeen) {
      $visibleVersion = Find-AppVersion $app.Id $oldVersion
      if ($visibleVersion) {
        $startSeen = $true
        Write-Host "Read starting version in app: $visibleVersion"
        Save-AppScreenshot 'before-upgrade'
      }
    }
    if (-not $languageSelected) {
      $english = Find-AppButton $app.Id '^English$'
      if ($english) {
        Invoke-AppButton $english $app.Id
        $languageSelected = $true
        Write-Host 'Completed the fresh-install language selection'
      }
    }
    $oldVersionButton = Find-AppButton $app.Id $oldVersionPattern
    if (-not $clickedCheck -and $oldVersionButton -and $oldVersionButton.Current.Name -match $checkPattern) {
      Invoke-AppButton $oldVersionButton $app.Id
      $clickedCheck = $true
      Write-Host 'Invoked Check for updates on the previous Beta onboarding screen'
    }
    if ($retryClicks -lt 3 -and ((Get-Date) - $lastRetryAt).TotalSeconds -ge 8) {
      $retryButton = Find-AppButton $app.Id $retryPattern
      if ($retryButton) {
        Invoke-AppButton $retryButton $app.Id
        $retryClicks++
        $lastRetryAt = Get-Date
        Write-Host "Invoked Retry in updater UI (attempt $retryClicks)"
      }
    }
    $restartButton = Find-AppButton $app.Id $restartPattern
    if (-not $restartButton) { Start-Sleep -Seconds 2 }
  } until ($restartButton -or (Get-Date) -ge $endOfCheck)
  if (-not $restartButton -or -not $startSeen) { Show-AppDiagnostics $app.Id; throw 'Previous Beta version or restart-to-install button was not observed' }
  Write-Host "Updater restart-to-install state: $($restartButton.Current.Name)"
  Save-AppScreenshot 'updater-ready'

  $staged = @(Get-ChildItem ([IO.Path]::GetTempPath()) -Directory -Filter 'teamclu-update-*' |
    ForEach-Object { Get-Item (Join-Path $_.FullName 'update-setup.exe') -ErrorAction SilentlyContinue })
  if ($staged.Count -lt 1) { throw 'Expected at least one installer staged by the previous Beta, found 0' }
  $stagedHashes = @($staged | ForEach-Object { Get-Sha256 $_.FullName } | Select-Object -Unique)
  if ($stagedHashes.Count -ne 1 -or $stagedHashes[0] -ne $expectedNew) {
    throw "Updater staged unexpected SHA-256 $($stagedHashes -join ',')"
  }
  $actualUpdateHash = $stagedHashes[0]
  if ((Get-Sha256 $program.FullName) -ne $beforeMainHash) { throw 'Desktop executable changed before the restart action' }
  $routeFile = Join-Path $proxyDir 'route.jsonl'
  if (-not (Test-Path $routeFile)) { throw 'The updater did not use the isolated candidate route' }
  $route = @(Get-Content $routeFile | ForEach-Object { $_ | ConvertFrom-Json })
  $manifestRoute = $route | Where-Object {
    $_.kind -eq 'candidate-manifest' -and $_.sha256 -ceq $info.candidate_sha256 -and $_.upstreamUrl -ceq $info.candidate_url
  }
  $installerRoute = $route | Where-Object {
    $_.kind -eq 'candidate-installer' -and $_.sha256 -ceq $expectedNew -and $_.upstreamUrl -ceq $info.installer_url
  }
  if (-not ($manifestRoute -and $installerRoute)) { throw 'The released updater did not download both HTTPS candidate objects' }
  Write-Host "Actual installer staged by the app after verification: $actualUpdateHash"

  $invokedRestart = $false
  $invokeDeadline = (Get-Date).AddSeconds(30)
  do {
    $app.Refresh()
    if ($app.HasExited) {
      Write-Host 'Official previous Beta updater already exited to begin restart'
      $invokedRestart = $true
      break
    }
    # Re-query the button each attempt: the previous Beta's 3s post-launch
    # background update check can briefly unmount/remount UpdateDialog.
    $freshRestart = Find-AppButton $app.Id $restartPattern
    if ($freshRestart) {
      try {
        $label = $freshRestart.Current.Name
        Invoke-AppButton $freshRestart $app.Id
        Write-Host "Invoked Restart Now in the official previous Beta updater ($label)"
        $invokedRestart = $true
        break
      } catch {
        Write-Host "Transient UI error invoking Restart Now (retrying): $($_.Exception.Message)"
      }
    }
    Start-Sleep -Seconds 1
  } until ((Get-Date) -ge $invokeDeadline)
  if (-not $invokedRestart) { Show-AppDiagnostics $app.Id; throw 'Failed to invoke Restart Now in the previous Beta updater' }

  $restarted = $null
  $lastRestartRetryAt = Get-Date
  $deadline = (Get-Date).AddSeconds(150)
  do {
    Start-Sleep -Seconds 2
    $app.Refresh()
    if (-not $app.HasExited -and ((Get-Date) - $lastRestartRetryAt).TotalSeconds -ge 10) {
      $stillVisibleRestart = Find-AppButton $app.Id $restartPattern
      if ($stillVisibleRestart) {
        try {
          Invoke-AppButton $stillVisibleRestart $app.Id
          Write-Host 'Re-invoked Restart Now after previous click did not trigger exit'
        } catch {
          Write-Host "Transient UI error re-invoking Restart Now: $($_.Exception.Message)"
        }
        $lastRestartRetryAt = Get-Date
      }
    }
    if ($app.HasExited -and (Test-Path $program.FullName)) {
      $restarted = Get-CimInstance Win32_Process -Filter "Name='$($program.Name)'" |
        Where-Object { $_.ExecutablePath -ieq $program.FullName -and $_.ProcessId -ne $app.Id } |
        Select-Object -First 1
    }
  } until ($restarted -or (Get-Date) -ge $deadline)
  if (-not $restarted) { throw 'The updater did not relaunch TeamClu from the same install path' }
  $afterMainHash = Get-Sha256 $program.FullName
  $afterDaemonHash = Get-Sha256 $daemon.FullName
  if ($afterMainHash -eq $beforeMainHash) { throw 'Desktop executable was not replaced in place' }

  $newVersionLabel = $null
  $endOfRead = (Get-Date).AddSeconds(90)
  do {
    $newVersionLabel = Find-AppVersion $restarted.ProcessId $newVersion
    if (-not $newVersionLabel) { Start-Sleep -Seconds 2 }
  } until ($newVersionLabel -or (Get-Date) -ge $endOfRead)
  if (-not $newVersionLabel) { Show-AppDiagnostics $restarted.ProcessId; throw "Did not read $newVersion from the relaunched app UI" }
  Write-Host "Read new version in relaunched app: $newVersionLabel"
  Save-AppScreenshot 'after-restart'
  $result = [ordered]@{
    version_before = $oldVersion
    version_before_seen_in_ui = $startSeen
    update_clicked = $clickedCheck
    version_after_ui = $newVersion
    os = $os.Caption
    build = $os.BuildNumber
    architecture = "$arch"
    updater_feed = $info.public_feed
    candidate_sha256 = $info.candidate_sha256
    previous_installer_sha256 = $expectedOld
    candidate_route_observed = $true
    staged_installer_sha256 = $actualUpdateHash
    desktop_sha256_before = $beforeMainHash
    desktop_sha256_after = $afterMainHash
    daemon_sha256_before = $beforeDaemonHash
    daemon_sha256_after = $afterDaemonHash
    first_pid = $app.Id
    relaunched_pid = $restarted.ProcessId
    relaunched_from_same_install_path = $true
  }
  $json = $result | ConvertTo-Json
  Write-Host $json
  [IO.File]::WriteAllText((Join-Path $OutDir 'upgrade-results.json'), $json, [Text.UTF8Encoding]::new($false))
} finally {
  if ($proxy -and -not $proxy.HasExited) { Stop-Process -Id $proxy.Id -ErrorAction SilentlyContinue }
  $routeFile = Join-Path $proxyDir 'route.jsonl'
  if (Test-Path $routeFile) { Copy-Item $routeFile (Join-Path $OutDir 'candidate-route.jsonl') }
  $errorFile = Join-Path $proxyDir 'proxy-errors.jsonl'
  if (Test-Path $errorFile) {
    Copy-Item $errorFile (Join-Path $OutDir 'candidate-proxy-errors.jsonl')
    Write-Host 'Candidate proxy error log:'
    Get-Content $errorFile | ForEach-Object { Write-Host "  $_" }
  }
  Remove-Item -Recurse -Force -LiteralPath $proxyDir -ErrorAction SilentlyContinue
}
