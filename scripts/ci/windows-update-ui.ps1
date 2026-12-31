Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing

if (-not ('TeamCluUiInput' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TeamCluUiInput {
  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")]
  public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
}
"@
}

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

function Invoke-AppButton($Button, [int]$AppId = 0) {
  $pattern = $null
  if ($Button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    $pattern.Invoke()
    return
  }
  if ($Button.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
    $pattern.Toggle()
    return
  }

  $buttonName = ''
  try { $buttonName = $Button.Current.Name } catch {}
  if ($AppId -gt 0) {
    $process = Get-Process -Id $AppId -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) {
      [void][TeamCluUiInput]::SetForegroundWindow($process.MainWindowHandle)
      Start-Sleep -Milliseconds 100
    }
  }

  $point = New-Object System.Windows.Point
  $havePoint = $false
  try { $havePoint = $Button.TryGetClickablePoint([ref]$point) } catch {}
  if (-not $havePoint) {
    $rect = $Button.Current.BoundingRectangle
    if (-not $rect.IsEmpty -and $rect.Width -gt 0 -and $rect.Height -gt 0) {
      $point = New-Object System.Windows.Point(($rect.Left + $rect.Width / 2.0), ($rect.Top + $rect.Height / 2.0))
      $havePoint = $true
    }
  }
  if ($havePoint) {
    $x = [int][Math]::Round($point.X)
    $y = [int][Math]::Round($point.Y)
    [void][TeamCluUiInput]::SetCursorPos($x, $y)
    Start-Sleep -Milliseconds 50
    [TeamCluUiInput]::mouse_event([TeamCluUiInput]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [TeamCluUiInput]::mouse_event([TeamCluUiInput]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    Write-Host "Invoked button '$buttonName' via mouse click fallback at ($x, $y)"
    return
  }

  $Button.SetFocus()
  Start-Sleep -Milliseconds 50
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Write-Host "Invoked button '$buttonName' via keyboard Enter fallback"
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
