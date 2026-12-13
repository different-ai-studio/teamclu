Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing

$automationElement = [System.Windows.Automation.AutomationElement]
$treeScope = [System.Windows.Automation.TreeScope]
$controlType = [System.Windows.Automation.ControlType]
$buttonCondition = [System.Windows.Automation.PropertyCondition]::new(
  $automationElement::ControlTypeProperty, $controlType::Button
)

function Save-AppScreenshot([string]$Name) {
  try {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $bitmap.Save((Join-Path $OutDir "$Name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
  } catch { Write-Host "Desktop screenshot unavailable: $($_.Exception.Message)" }
}

function Get-AppWindow([int]$AppId) {
  $process = Get-Process -Id $AppId -ErrorAction SilentlyContinue
  if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) {
    return $automationElement::FromHandle($process.MainWindowHandle)
  }
  $condition = [System.Windows.Automation.PropertyCondition]::new(
    $automationElement::ProcessIdProperty, $AppId
  )
  $automationElement::RootElement.FindFirst($treeScope::Children, $condition)
}

function Find-AppButton([int]$AppId, [string]$Pattern) {
  try {
    $window = Get-AppWindow $AppId
    if (-not $window) { return }
    foreach ($button in $window.FindAll($treeScope::Descendants, $buttonCondition)) {
      if ($button.Current.Name -match $Pattern -and $button.Current.IsEnabled -and -not $button.Current.IsOffscreen) {
        return $button
      }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] { return }
}

function Find-AppVersion([int]$AppId, [string]$Version) {
  try {
    $window = Get-AppWindow $AppId
    if (-not $window) { return }
    $pattern = '(^|[^0-9])v?' + [regex]::Escape($Version) + '([^0-9]|$)'
    $conditions = [System.Windows.Automation.Condition[]] @(
      $buttonCondition,
      [System.Windows.Automation.PropertyCondition]::new(
        $automationElement::ControlTypeProperty, $controlType::Text
      )
    )
    $versionCondition = [System.Windows.Automation.OrCondition]::new($conditions)
    foreach ($element in $window.FindAll($treeScope::Descendants, $versionCondition)) {
      if ($element.Current.Name -match $pattern) { return $element.Current.Name }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] { return }
}

function Invoke-AppButton($Button) {
  $invokePattern = [System.Windows.Automation.InvokePattern]::Pattern
  $Button.GetCurrentPattern($invokePattern).Invoke()
}

function Show-AppDiagnostics([int]$AppId) {
  $running = Get-Process -Id $AppId -ErrorAction SilentlyContinue
  if ($running) {
    Write-Host "Desktop process $AppId still running, session $($running.SessionId), main window $($running.MainWindowHandle)"
  } else { Write-Host "Desktop process $AppId has exited" }
  $webviews = @(Get-Process msedgewebview2 -ErrorAction SilentlyContinue)
  Write-Host "WebView2 process count: $($webviews.Count)"
  try {
    $window = Get-AppWindow $AppId
    if ($window) {
      foreach ($button in $window.FindAll($treeScope::Descendants, $buttonCondition)) {
        if ($button.Current.Name) { Write-Host "Visible app button: $($button.Current.Name)" }
      }
    }
  } catch { Write-Host "Unable to enumerate accessible buttons: $($_.Exception.Message)" }
  Save-AppScreenshot 'last-window'
}
