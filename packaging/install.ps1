# Install or update Tantalar on Windows.
#
#   irm https://tantalar.app/install.ps1 | iex
#
# It needs no administrator rights. Run the same command again to update.
# To remove Tantalar, open Settings > Apps > Installed apps.
& {
  $ErrorActionPreference = 'Stop'
  # The progress bar of Windows PowerShell 5 makes a download many times slower.
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $source = 'https://github.com/tantalarapp/tantalar/releases/latest/download'
  if ($env:TANTALAR_DOWNLOAD_URL) { $source = $env:TANTALAR_DOWNLOAD_URL }
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Tantalar needs a 64-bit version of Windows.' }

  $work = Join-Path ([IO.Path]::GetTempPath()) "tantalar-install-$PID"
  New-Item -ItemType Directory -Force $work | Out-Null
  try {
    $setup = Join-Path $work 'Tantalar-windows.exe'
    $sums = Join-Path $work 'SHA256SUMS'
    Write-Host 'Downloading Tantalar'
    Invoke-WebRequest -UseBasicParsing "$source/Tantalar-windows.exe" -OutFile $setup
    Invoke-WebRequest -UseBasicParsing "$source/SHA256SUMS" -OutFile $sums
    $line = Select-String -Path $sums -Pattern '^([0-9a-f]{64})[ *]+Tantalar-windows\.exe$'
    if (-not $line -or (Get-FileHash $setup -Algorithm SHA256).Hash -ne $line.Matches[0].Groups[1].Value) {
      throw 'The download is damaged. Nothing was changed. Try again in a few minutes.'
    }
    Write-Host 'Installing Tantalar'
    $installer = Start-Process $setup -ArgumentList '/S' -Wait -PassThru
    if ($installer.ExitCode -ne 0) { throw "The Tantalar installer stopped with code $($installer.ExitCode)." }
  }
  finally {
    Remove-Item -Recurse -Force $work
  }
  Start-Process (Join-Path $env:LOCALAPPDATA 'Tantalar\Tantalar.exe')
  Write-Host 'Tantalar is installed and opens now. Look for its icon in the taskbar, next to the clock.'
}
