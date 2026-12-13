param([Parameter(Mandatory = $true)][string]$OutDir)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$base = 'https://teamclaw.ucar.cc/beta'
$oldVersion = '0.4.1-beta.139'
$newVersion = '0.4.1-beta.140'
$oldInstaller = Join-Path $env:RUNNER_TEMP 'TeamClu-beta139-setup.exe'
$expectedOld = 'd0a1afa647d22c0468a896279dba823727ea67df729f58f26b3fd78416df2678'
$expectedNew = '82bb700506d7c3fd52a0042523b64a022765509ea4446f440f6122c01419b350'
. (Join-Path $PSScriptRoot 'beta140-windows-ui.ps1')

function Get-Sha256([string]$File) {
  (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()
}

$os = Get-CimInstance Win32_OperatingSystem
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64') { 'X64' } else { $env:PROCESSOR_ARCHITECTURE }
Write-Host "Isolated GitHub runner OS: $($os.Caption), build $($os.BuildNumber), architecture $arch"
if ($arch -ne 'X64') { throw 'Windows x64 runner required' }

$manifest = Invoke-RestMethod "$base/latest.json" -UseBasicParsing
if ($manifest.version -ne $newVersion) { throw 'Public Beta now points to a different release' }
Write-Host "Domestic Windows feed asset: $($manifest.platforms.'windows-x86_64'.url)"
Invoke-WebRequest "$base/v$oldVersion/TeamClu_${oldVersion}_x64-setup.exe" -UseBasicParsing -OutFile $oldInstaller
if ((Get-Sha256 $oldInstaller) -ne $expectedOld) { throw 'Official beta.139 installer hash mismatch' }
Write-Host "Official beta.139 installer SHA-256: $expectedOld"

$installer = Start-Process $oldInstaller -ArgumentList '/S' -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "beta.139 installer exited $($installer.ExitCode)" }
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
if (-not $encodedProgram.Contains("$base/latest.json")) { throw 'Installed beta.139 executable does not contain the domestic Beta endpoint' }
Remove-Variable encodedProgram
Write-Host "Domestic feed URL is baked into the installed beta.139 executable"

$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$app = Start-Process $program.FullName -PassThru
$restartPattern = '^(Restart Now|Restarting in|立即重启)'
$oldVersionPattern = 'v?0[.]4[.]1-beta[.]139[^0-9]'
$checkPattern = 'Check for updates|检查更新'
$clickedCheck = $false
$languageSelected = $false
$startSeen = $false
$restartButton = $null
$endOfCheck = (Get-Date).AddSeconds(210)
do {
  $app.Refresh()
  if ($app.HasExited) { Show-AppDiagnostics $app.Id; throw "beta.139 exited before updating ($($app.ExitCode))" }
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
      Invoke-AppButton $english
      $languageSelected = $true
      Write-Host 'Completed the fresh-install language selection'
    }
  }
  $oldVersionButton = Find-AppButton $app.Id $oldVersionPattern
  if (-not $clickedCheck -and $oldVersionButton -and $oldVersionButton.Current.Name -match $checkPattern) {
    Invoke-AppButton $oldVersionButton
    $clickedCheck = $true
    Write-Host 'Invoked Check for updates on the beta.139 onboarding screen'
  }
  $restartButton = Find-AppButton $app.Id $restartPattern
  if (-not $restartButton) { Start-Sleep -Seconds 2 }
} until ($restartButton -or (Get-Date) -ge $endOfCheck)
if (-not $restartButton) { Show-AppDiagnostics $app.Id; throw 'No restart-to-install button in the official beta.139 updater' }
Write-Host "Updater restart-to-install state: $($restartButton.Current.Name)"
Save-AppScreenshot 'updater-ready'

$staged = @(Get-ChildItem ([IO.Path]::GetTempPath()) -Directory -Filter 'teamclu-update-*' |
  ForEach-Object { Get-Item (Join-Path $_.FullName 'update-setup.exe') -ErrorAction SilentlyContinue })
if ($staged.Count -ne 1) { throw "Expected one installer staged by beta.139, found $($staged.Count)" }
$actualUpdateHash = Get-Sha256 $staged[0].FullName
if ($actualUpdateHash -ne $expectedNew) { throw "Updater staged unexpected SHA-256 $actualUpdateHash" }
if ((Get-Sha256 $program.FullName) -ne $beforeMainHash) { throw 'Desktop executable changed before the restart action' }
Write-Host "Actual installer staged by the app after verification: $actualUpdateHash"

Invoke-AppButton $restartButton
Write-Host 'Invoked Restart Now in the official beta.139 updater'
$restarted = $null
$deadline = (Get-Date).AddSeconds(150)
do {
  Start-Sleep -Seconds 2
  $app.Refresh()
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
if (-not $newVersionLabel) { Show-AppDiagnostics $restarted.ProcessId; throw 'Did not read beta.140 from the relaunched app UI' }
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
  updater_feed = "$base/latest.json"
  staged_installer_sha256 = $actualUpdateHash
  desktop_sha256_before = $beforeMainHash
  desktop_sha256_after = $afterMainHash
  daemon_sha256_before = $beforeDaemonHash
  daemon_sha256_after = $afterDaemonHash
  first_pid = $app.Id
  relaunched_pid = $restarted.ProcessId
  relaunched_from_same_install_path = $true
}
$result | ConvertTo-Json | Tee-Object -FilePath (Join-Path $OutDir 'upgrade-results.json')
