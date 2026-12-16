param(
  [ValidateSet('sync', 'pull', 'push')]
  [string]$Mode = 'sync',

  [ValidateRange(64, [long]::MaxValue)]
  [long]$MaxLogBytes = 2097152
)

$ErrorActionPreference = 'Stop'

function Resolve-EnvValue {
  param([Parameter(Mandatory = $true)][string]$Name)

  $procValue = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if (-not [string]::IsNullOrWhiteSpace($procValue)) {
    return $procValue.Trim()
  }
  if ($env:SECOND_BRAIN_SKIP_USER_ENV -eq '1') {
    return ''
  }
  $userValue = [Environment]::GetEnvironmentVariable($Name, 'User')
  if (-not [string]::IsNullOrWhiteSpace($userValue)) {
    return $userValue.Trim()
  }
  return ''
}

function Get-FallbackLogPath {
  param([string]$RawRoot)

  $localAppData = Resolve-EnvValue 'LOCALAPPDATA'
  if (-not $localAppData) {
    $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
  }
  $candidate = if ($RawRoot) { $RawRoot } else { Join-Path $localAppData 'SecondBrain' }
  if ($candidate -eq '~' -or $candidate -match '^~[/\\]') {
    return Join-Path (Join-Path $localAppData 'SecondBrain') 'sync.log'
  }
  if (-not [System.IO.Path]::IsPathRooted($candidate)) {
    $fsCwd = (Get-Location -PSProvider FileSystem).ProviderPath
    $candidate = Join-Path $fsCwd $candidate
  }
  return Join-Path ([System.IO.Path]::GetFullPath($candidate)) 'sync.log'
}

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-SyncLog {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Line
  )

  $stream = $null
  $writer = $null
  try {
    $parent = Split-Path -Parent $Path
    if ($parent) {
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    $stream = New-Object System.IO.FileStream(
      $Path,
      [System.IO.FileMode]::Append,
      [System.IO.FileAccess]::Write,
      [System.IO.FileShare]::ReadWrite
    )
    $writer = New-Object System.IO.StreamWriter($stream, $script:Utf8NoBom)
    $writer.WriteLine($Line)
  } catch {
    [Console]::Error.WriteLine("WARN: sync.log write skipped: $($_.Exception.Message)")
  } finally {
    if ($null -ne $writer) {
      try { $writer.Dispose() } catch {}
    } elseif ($null -ne $stream) {
      try { $stream.Dispose() } catch {}
    }
  }
}

function Invoke-LogRotation {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][long]$LimitBytes
  )

  try {
    if (Test-Path -LiteralPath $Path) {
      $item = Get-Item -LiteralPath $Path -ErrorAction Stop
      if ($item.Length -gt $LimitBytes) {
        Move-Item -LiteralPath $Path -Destination "$Path.1" -Force -ErrorAction Stop
      }
    }
  } catch {
    Write-SyncLog -Path $Path -Line "[$((Get-Date).ToString('o'))] WARN: log rotation skipped: $($_.Exception.Message)"
  }
}

$rawGlobalRoot = $null
$logPath = $null

try {
  $env:PYTHONUTF8 = '1'
  $env:PYTHONIOENCODING = 'utf-8'
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8

  $rawGlobalRoot = Resolve-EnvValue 'SECOND_BRAIN_GLOBAL_ROOT'
  if ($rawGlobalRoot) {
    $env:SECOND_BRAIN_GLOBAL_ROOT = $rawGlobalRoot
  }
  $logPath = Get-FallbackLogPath -RawRoot $rawGlobalRoot

  $brainScript = Join-Path $PSScriptRoot 'local_brain.py'
  if (-not (Test-Path -LiteralPath $brainScript)) {
    throw "Second Brain local client not found: $brainScript"
  }

  $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
  if ($null -eq $pythonCmd) {
    throw 'Python executable (python) not found in PATH.'
  }

  $prevPref = $ErrorActionPreference
  $rootOutput = @()
  $rootExit = 0
  try {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $rootOutput = & $pythonCmd.Source $brainScript global-root 2>&1
    if ($null -ne $LASTEXITCODE) {
      $rootExit = [int]$LASTEXITCODE
    }
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if ($rootExit -ne 0) {
    throw ("Failed to resolve global root via local_brain.py (exit=$rootExit): " + (($rootOutput | ForEach-Object { $_.ToString() }) -join ' '))
  }
  $globalRoot = ($rootOutput | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ } | Select-Object -Last 1)
  if (-not $globalRoot) {
    throw 'local_brain.py global-root returned empty path.'
  }

  $env:SECOND_BRAIN_GLOBAL_ROOT = $globalRoot
  $logDir = $globalRoot
  $logPath = Join-Path $logDir 'sync.log'

  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  Invoke-LogRotation -Path $logPath -LimitBytes $MaxLogBytes

  $stamp = (Get-Date).ToString('o')
  Write-SyncLog -Path $logPath -Line "[$stamp] starting mode=$Mode"

  $token = Resolve-EnvValue 'SECOND_BRAIN_TOKEN'
  if (-not $token) {
    throw 'SECOND_BRAIN_TOKEN is not available in process or user environment.'
  }
  $env:SECOND_BRAIN_TOKEN = $token

  $remoteUrl = Resolve-EnvValue 'SECOND_BRAIN_REMOTE_URL'
  if (-not $remoteUrl) {
    throw 'SECOND_BRAIN_REMOTE_URL is not available in process or user environment.'
  }
  $env:SECOND_BRAIN_REMOTE_URL = $remoteUrl

  $cliArgs = @($brainScript, 'sync', '--global-root', $globalRoot)
  if ($Mode -eq 'pull') { $cliArgs += '--pull-only' }
  if ($Mode -eq 'push') { $cliArgs += '--push-only' }

  $global:LASTEXITCODE = 0
  $prevPref = $ErrorActionPreference
  $rawOutput = @()
  $exitCode = 0
  try {
    $ErrorActionPreference = 'Continue'
    $rawOutput = & $pythonCmd.Source @cliArgs 2>&1
    if ($null -ne $LASTEXITCODE) {
      $exitCode = [int]$LASTEXITCODE
    }
  } finally {
    $ErrorActionPreference = $prevPref
  }

  foreach ($entry in @($rawOutput)) {
    if ($null -eq $entry) { continue }
    $lineText = if ($entry -is [System.Management.Automation.ErrorRecord]) {
      $entry.ToString()
    } else {
      [string]$entry
    }
    Write-SyncLog -Path $logPath -Line $lineText
    Write-Output $lineText
  }

  Write-SyncLog -Path $logPath -Line "[$((Get-Date).ToString('o'))] exit=$exitCode"
  if ($exitCode -ne 0) {
    exit $exitCode
  }
} catch {
  $errMsg = $_.Exception.Message
  $errStamp = (Get-Date).ToString('o')
  if ($logPath) {
    Write-SyncLog -Path $logPath -Line "[$errStamp] ERROR: $errMsg"
    Write-SyncLog -Path $logPath -Line "[$errStamp] exit=1"
  }
  [Console]::Error.WriteLine($errMsg)
  exit 1
}
