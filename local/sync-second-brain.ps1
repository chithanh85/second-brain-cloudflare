param(
  [ValidateSet('sync', 'pull', 'push')]
  [string]$Mode = 'sync'
)

$ErrorActionPreference = 'Stop'
$brainScript = Join-Path $env:USERPROFILE '.codex\skills\auto-memory\scripts\local_brain.py'
$logDir = Join-Path $env:LOCALAPPDATA 'SecondBrain'
$logPath = Join-Path $logDir 'sync.log'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path -LiteralPath $brainScript)) {
  throw "Second Brain local client not found: $brainScript"
}

$token = $env:SECOND_BRAIN_TOKEN
if (-not $token) {
  $token = [Environment]::GetEnvironmentVariable('SECOND_BRAIN_TOKEN', 'User')
  if ($token) { $env:SECOND_BRAIN_TOKEN = $token }
}
if (-not $env:SECOND_BRAIN_TOKEN) {
  throw 'SECOND_BRAIN_TOKEN is not available in process or user environment.'
}

$remoteUrl = $env:SECOND_BRAIN_REMOTE_URL
if (-not $remoteUrl) {
  $remoteUrl = [Environment]::GetEnvironmentVariable('SECOND_BRAIN_REMOTE_URL', 'User')
  if ($remoteUrl) { $env:SECOND_BRAIN_REMOTE_URL = $remoteUrl }
}
if (-not $env:SECOND_BRAIN_REMOTE_URL) {
  throw 'SECOND_BRAIN_REMOTE_URL is not available in process or user environment.'
}

$args = @($brainScript, 'sync')
if ($Mode -eq 'pull') { $args += '--pull-only' }
if ($Mode -eq 'push') { $args += '--push-only' }

$stamp = (Get-Date).ToString('o')
Add-Content -LiteralPath $logPath -Value "[$stamp] starting mode=$Mode"
$output = & python @args 2>&1
$exitCode = $LASTEXITCODE
$output | ForEach-Object { Add-Content -LiteralPath $logPath -Value $_; $_ }
Add-Content -LiteralPath $logPath -Value "[$((Get-Date).ToString('o'))] exit=$exitCode"

if ($exitCode -ne 0) {
  exit $exitCode
}
