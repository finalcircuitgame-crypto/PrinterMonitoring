param()

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$Requirements = Join-Path $Root "bridge\requirements.txt"

Write-Host "CircuitPrint Bridge setup" -ForegroundColor Cyan
Write-Host "Project: $Root"

if (-not (Get-Command py -ErrorAction SilentlyContinue) -and
    -not (Get-Command python -ErrorAction SilentlyContinue)) {
    throw "Python 3 is not installed or is not on PATH. Install Python 3.10+ and run this script again."
}

if (-not (Test-Path $VenvPython)) {
    Write-Host "Creating local Python virtual environment..."
    if (Get-Command py -ErrorAction SilentlyContinue) {
        & py -3 -m venv (Join-Path $Root ".venv")
    } else {
        & python -m venv (Join-Path $Root ".venv")
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Could not create the virtual environment."
    }
}

Write-Host "Installing serial bridge dependency..."
& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) {
    throw "Could not upgrade pip."
}
& $VenvPython -m pip install -r $Requirements
if ($LASTEXITCODE -ne 0) {
    throw "Could not install bridge requirements."
}

$EnvFile = Join-Path $Root ".env"
if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $Root ".env.example") $EnvFile
    Write-Host "Created .env from .env.example. Edit it with your Worker URL and bridge token." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Setup complete. Edit .env, then run .\scripts\run.ps1." -ForegroundColor Green
