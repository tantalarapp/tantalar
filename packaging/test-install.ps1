# Install, update and remove Tantalar on this computer with the one-line
# installer. It changes the computer, so run it only on a throwaway machine.
#
#   packaging/test-install.ps1 <folder with Tantalar-windows.exe and SHA256SUMS> <folder with the test apps>
#
# The test apps trust a test key. packages.yml makes them with test-release.mjs:
# old/ and new/ have an installer, and new/, wrong-key/ and older/ a signed update.json.
param([Parameter(Mandatory)][string]$Files, [Parameter(Mandatory)][string]$Button)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:CI -ne 'true') { throw 'Set CI=true to confirm that this is a throwaway machine.' }

$url = 'http://localhost:8790'
$app = Join-Path $env:LOCALAPPDATA 'Tantalar'
$data = Join-Path $env:LOCALAPPDATA 'Tantalar Server'
$signIn = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'
$script = Get-Content -Raw (Join-Path $PSScriptRoot 'install.ps1')
$env:TANTALAR_DOWNLOAD_URL = 'http://127.0.0.1:8799'
$web = Start-Process python -ArgumentList '-m', 'http.server', '--bind', '127.0.0.1', '--directory', "`"$(Resolve-Path $Files)`"", '8799' -WindowStyle Hidden -PassThru

function Test-Address($path) {
  try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$url$path").StatusCode -eq 200 } catch { $false }
}
function Show-Log {
  $log = Join-Path $data 'logs\tantalar.log'
  if (Test-Path $log) {
    Write-Host '== tantalar.log'
    Get-Content $log -Tail 80 -ErrorAction SilentlyContinue | Write-Host
  } else {
    Write-Host "No startup log at $log"
  }
  $toolsDir = Join-Path $data 'tools'
  if (Test-Path $toolsDir) {
    $present = (Get-ChildItem $toolsDir -Force -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name) -join ', '
    Write-Host "tools folder: $present"
  }
}
function Wait-Until($what, [scriptblock]$check) {
  foreach ($second in 1..180) { if (& $check) { return }; Start-Sleep 1 }
  Show-Log
  throw "Timed out: $what"
}

try {
  Start-Sleep 2
  # SmartScreen warns about a file that has this mark of a browser download.
  $marked = Join-Path ([IO.Path]::GetTempPath()) 'tantalar-mark.exe'
  Invoke-WebRequest -UseBasicParsing "$env:TANTALAR_DOWNLOAD_URL/Tantalar-windows.exe" -OutFile $marked
  if (Get-Item $marked -Stream Zone.Identifier -ErrorAction SilentlyContinue) { throw 'Windows would warn about the download of install.ps1' }
  Remove-Item $marked

  Write-Host '== first install'
  Invoke-Expression $script
  Wait-Until 'the first start' { Test-Address '/readyz' }
  $admin = '{"username":"test-admin","password":"install-test-only"}'
  Invoke-RestMethod "$url/api/v1/bootstrap/admin" -Method Post -ContentType 'application/json' -Body $admin | Out-Null
  $missingTools = @()
  foreach ($tool in 'ffmpeg.exe', 'ffprobe.exe', '7z.exe', 'par2.exe') {
    if (-not (Test-Path (Join-Path $data "tools\$tool"))) { $missingTools += $tool }
  }
  if ($missingTools.Count -gt 0) {
    Show-Log
    throw "$($missingTools -join ', ') is missing"
  }

  if (-not (Get-ItemProperty $signIn[0] -Name Tantalar -ErrorAction SilentlyContinue)) { throw 'Tantalar does not start at sign-in' }

  Write-Host '== update while Tantalar runs'
  Set-Content (Join-Path $data 'installed-version') '0.0.0'
  Invoke-Expression $script
  Wait-Until 'the copy of the database' { Test-Path (Join-Path $data 'before-update\version') }
  Wait-Until 'the start after the update' { Test-Address '/readyz' }
  if ((Invoke-RestMethod "$url/api/v1/bootstrap/status").required) { throw 'The update lost the account' }

  Write-Host '== update button'
  $feed = (New-Item -ItemType Directory -Force (Join-Path $Files 'feed')).FullName
  function Use-Release($name) { Copy-Item (Join-Path $Button "$name\*") $feed -Force }
  function Get-Button { try { Invoke-RestMethod -TimeoutSec 5 'http://127.0.0.1:8798/' } catch { $null } }
  function Test-Refused {
    try { Invoke-RestMethod -Method Post 'http://127.0.0.1:8798/' | Out-Null; $false }
    catch { [int]$_.Exception.Response.StatusCode -eq 409 }
  }
  Use-Release old
  "$((Get-FileHash (Join-Path $feed 'Tantalar-windows.exe')).Hash.ToLower())  Tantalar-windows.exe" | Set-Content -Encoding ascii (Join-Path $feed 'SHA256SUMS')
  # The app takes this address from its environment.
  $env:TANTALAR_DOWNLOAD_URL = 'http://127.0.0.1:8799/feed'
  Invoke-Expression $script
  Wait-Until 'the test app' { $null -ne (Get-Button) }
  $old = (Get-Button).version
  if ((Get-Button).blocked) { throw "The button does not work: $((Get-Button).blocked)" }

  Write-Host '-- a wrong key, an older version and a damaged download change nothing'
  Use-Release wrong-key
  if (-not (Test-Refused)) { throw 'A release with a wrong key was accepted' }
  Use-Release older
  if (-not (Test-Refused)) { throw 'An older release was accepted' }
  Use-Release new
  $bytes = [IO.File]::ReadAllBytes((Join-Path $feed 'Tantalar-windows.exe'))
  $bytes[5000] = $bytes[5000] -bxor 1
  [IO.File]::WriteAllBytes((Join-Path $feed 'Tantalar-windows.exe'), $bytes)
  Invoke-RestMethod -Method Post 'http://127.0.0.1:8798/' | Out-Null
  Wait-Until 'the damaged download' { (Get-Button).lastResult.error -like 'The download is damaged*' }
  if ((Get-Button).version -ne $old) { throw 'The version changed' }

  Write-Host '-- a real update'
  Use-Release new
  Invoke-RestMethod -Method Post 'http://127.0.0.1:8798/' | Out-Null
  Wait-Until 'the new version' { (Get-Button).version -eq '999.0.0' }
  if (-not (Get-Button).lastResult.installed) { throw 'The result of the update is wrong' }
  Wait-Until 'the start after the update button' { Test-Address '/readyz' }
  if ((Get-Content (Join-Path $data 'before-update\version')) -ne $old) { throw 'The copy of the database is missing' }
  if ((Invoke-RestMethod "$url/api/v1/bootstrap/status").required) { throw 'The update button lost the account' }
  Wait-Until 'the removal of the download' { -not (Test-Path (Join-Path $data 'updates\Tantalar-windows.exe')) }

  Write-Host '== remove, keep the data'
  Start-Process (Join-Path $app 'uninstall.exe') -ArgumentList '/S' -Wait
  Wait-Until 'the removal' { -not (Test-Path (Join-Path $app 'Tantalar.exe')) -and -not (Test-Address '/healthz') }
  if (-not (Test-Path (Join-Path $data 'data\tantalar.db'))) { throw 'The removal deleted the data' }
  if (Get-ItemProperty $signIn -Name Tantalar -ErrorAction SilentlyContinue) { throw 'Windows still starts Tantalar at sign-in' }
  Write-Host 'Install, update and removal work'
}
finally {
  Stop-Process $web
}
