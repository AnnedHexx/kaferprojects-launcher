# Guarda el token de GitHub como secreto del relay en Cloudflare.
#
# Uso (desde la carpeta del proyecto):
#   powershell -ExecutionPolicy Bypass -File relay\set-secret.ps1
#
# Pide el token con la vista tapada (no se imprime) y lo sube por la API de
# Cloudflare con las credenciales OAuth que ya guardó `wrangler login`.

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$accountId = '6c2c9ddcd97019bae1cc0612d7488178'
$configPath = Join-Path $env:APPDATA 'xdg.config\.wrangler\config\default.toml'
if (-not (Test-Path $configPath)) { $configPath = Join-Path $env:USERPROFILE '.wrangler\config\default.toml' }
if (-not (Test-Path $configPath)) { throw 'No hay credenciales de Cloudflare. Ejecuta antes: npx wrangler login' }

$cfg = Get-Content $configPath -Raw
$m = [regex]::Match($cfg, '(oauth_token|token)\s*=\s*"([^"]+)"')
if (-not $m.Success) { throw 'No se encontró el token OAuth de Cloudflare en la configuración.' }
$cfToken = $m.Groups[2].Value

$github = Read-Host 'Token de GitHub con scope gist (no se muestra)'
$github = $github.Trim()
if (-not $github) { throw 'Token vacío.' }

$body = @{ name = 'GITHUB_TOKEN'; text = $github; type = 'secret_text' } | ConvertTo-Json
try {
  $res = Invoke-RestMethod -Method Put `
    -Uri "https://api.cloudflare.com/client/v4/accounts/$accountId/workers/secrets" `
    -Headers @{ Authorization = "Bearer $cfToken" } `
    -ContentType 'application/json' -Body $body
} catch {
  throw 'La API de Cloudflare respondió un error: ' + $_.Exception.Message
}

if ($res.success) {
  Write-Host 'Secreto GITHUB_TOKEN guardado en el relay de Cloudflare.'
} else {
  throw 'Errores: ' + (($res.errors | ForEach-Object { $_.message }) -join ' | ')
}
