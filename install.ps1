param(
  [string]$Profile = $(if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { "desktop" }),
  [string]$Source = $(if ($env:DSH_GITDECK_SOURCE) { $env:DSH_GITDECK_SOURCE } else { "github:hulibuld/dsh-gitdeck" })
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) {
  Write-Error "Command 'dsh' not found in PATH."
  exit 1
}

Write-Host "Installing dsh-gitdeck into profile '$Profile' from '$Source'..."
& dsh plugin --profile $Profile add $Source
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
Write-Host "Done. Fully quit and reopen DSH ($Profile) to load dsh-gitdeck."
