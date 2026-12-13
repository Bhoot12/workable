@echo off
title Agent Hub
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js not found.
    echo Download from https://nodejs.org
    pause
    exit /b 1
)

if not exist "node_modules\" (
    echo Installing dependencies...
    npm install
    if errorlevel 1 (
        echo ERROR: npm install failed.
        pause
        exit /b 1
    )
    echo.
    node scripts/setup.js
    echo.
)

echo Starting Agent Hub...
echo UI:  http://localhost:3001
echo MCP: http://localhost:3002/mcp
echo.
echo Press Ctrl+C to stop.
echo.
npm start
pause
