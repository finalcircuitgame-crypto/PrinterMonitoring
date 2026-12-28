param(
    [string]$Port
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$BridgeScript = Join-Path $Root "bridge\bridge.py"

if (-not (Test-Path $VenvPython)) {
    & (Join-Path $PSScriptRoot "setup.ps1")
    if ($LASTEXITCODE -ne 0) {
        throw "Bridge setup failed."
    }
}

if (-not (Test-Path (Join-Path $Root ".env"))) {
    Copy-Item (Join-Path $Root ".env.example") (Join-Path $Root ".env")
    Write-Host "Created .env. Edit it before starting the bridge." -ForegroundColor Yellow
    notepad (Join-Path $Root ".env")
    return
}

Push-Location $Root
try {
    if ($Port) {
        & $VenvPython $BridgeScript --port $Port
    } else {
        & $VenvPython $BridgeScript
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Printer bridge exited with code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}
