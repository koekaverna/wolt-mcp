# Starts the remote (HTTP) Wolt MCP server in the foreground on 127.0.0.1.
# Usage (PowerShell, from anywhere):  & '<путь к репозиторию>\scripts\start-http.ps1'
# Options:  -Build  rebuild first;  -Background  start detached with logs in the data directory.
param([switch]$Build, [switch]$Background)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if ($Build -or -not (Test-Path "$root\dist\http-main.js")) { npm run build | Out-Host }
if (-not (Test-Path "$root\.env")) { Write-Warning ".env not found: copy .env.example to .env and set WOLT_MCP_PUBLIC_URL" }
if ($Background) {
  $dataDir = if ($env:WOLT_MCP_DATA_DIR) { $env:WOLT_MCP_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'wolt-mcp-http' }
  New-Item -ItemType Directory -Force $dataDir | Out-Null
  $log = Join-Path $dataDir 'server.log'
  $p = Start-Process -FilePath (Get-Command node).Source -ArgumentList "`"$root\dist\http-main.js`"" -WorkingDirectory $root `
    -WindowStyle Hidden -RedirectStandardError $log -RedirectStandardOutput (Join-Path $dataDir 'server.out.log') -PassThru
  Write-Host "started PID $($p.Id); log: $log"
} else {
  node "$root\dist\http-main.js"
}
