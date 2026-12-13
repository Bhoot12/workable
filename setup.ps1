# Agent Hub - Windows Setup Script
# Run this from the agent-hub folder:
#   powershell -ExecutionPolicy Bypass -File setup.ps1

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

Write-Host ""
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "   Agent Hub - Windows Setup               " -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

# Check Node
try {
    $nodeVer = node --version 2>&1
    $major = [int]($nodeVer -replace 'v','').Split('.')[0]
    if ($major -lt 18) {
        Write-Host "ERROR: Node 18+ required. Got $nodeVer" -ForegroundColor Red
        Write-Host "Download from https://nodejs.org" -ForegroundColor Yellow
        exit 1
    }
    Write-Host "OK  Node $nodeVer" -ForegroundColor Green
} catch {
    Write-Host "ERROR: Node.js not found. Download from https://nodejs.org" -ForegroundColor Red
    exit 1
}

# Check npm
try {
    $npmVer = npm --version 2>&1
    Write-Host "OK  npm $npmVer" -ForegroundColor Green
} catch {
    Write-Host "ERROR: npm not found." -ForegroundColor Red
    exit 1
}

# Install deps
if (-not (Test-Path "node_modules")) {
    Write-Host ""
    Write-Host "Installing dependencies..." -ForegroundColor Yellow
    npm install
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: npm install failed." -ForegroundColor Red
        exit 1
    }
    Write-Host "OK  Dependencies installed" -ForegroundColor Green
} else {
    Write-Host "OK  Dependencies already installed" -ForegroundColor Green
}

# Run Node setup
Write-Host ""
Write-Host "Initialising database..." -ForegroundColor Yellow
node scripts/setup.js

Write-Host ""
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  To start Agent Hub:"                      -ForegroundColor Cyan
Write-Host "    npm start"                              -ForegroundColor White
Write-Host ""
Write-Host "  Then open: http://localhost:3001"         -ForegroundColor White
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""
