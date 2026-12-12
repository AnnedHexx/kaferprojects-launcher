# Firma el APK de release con v1 + v2 + v3 y lo deja en dist/.
#
# Por qué existe: AGP 8 no emite la firma v1 (JAR) aunque se pida en
# build.gradle, y sin v1 algunos móviles/gestores rechazan el paquete con
# "el paquete no es válido". Aquí se alinea y se vuelve a firmar con apksigner.
#
# Uso:  powershell -ExecutionPolicy Bypass -File scripts\sign-apk.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$apkIn = Join-Path $root 'android-app\android\app\build\outputs\apk\release\app-release.apk'
if (-not (Test-Path $apkIn)) { throw "No existe el APK compilado: $apkIn" }

$propsPath = Join-Path $root 'android-app\android\keystore.properties'
$props = @{}
Get-Content $propsPath | ForEach-Object {
  if ($_ -match '^\s*([^#=]+)=(.*)$') { $props[$Matches[1].Trim()] = $Matches[2].Trim() }
}
# storeFile es relativo al módulo :app (android-app\android\app), como en Gradle.
$ksFile = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $root 'android-app\android\app') $props['storeFile']))
$ksPass = $props['storePassword']
$ksAlias = $props['keyAlias']
$keyPass = $props['keyPassword']

$bt = Get-ChildItem "$env:LOCALAPPDATA\Android\Sdk\build-tools" -Directory | Sort-Object Name -Descending | Select-Object -First 1
if (-not $bt) { throw 'No hay build-tools del Android SDK instalados.' }
$zipalign = Join-Path $bt.FullName 'zipalign.exe'
$apksigner = Join-Path $bt.FullName 'apksigner.bat'

$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$outDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$outApk = Join-Path $outDir "KaferProjects-Android-$version.apk"
$aligned = Join-Path $env:TEMP 'kafer-aligned.apk'

# 1) Alinear (imprescindible antes de firmar).
& $zipalign -f -p 4 $apkIn $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign falló.' }

# 2) Firmar con v1 + v2 + v3.
if (Test-Path $outApk) { Remove-Item $outApk -Force }
& $apksigner sign `
  --ks $ksFile --ks-pass "pass:$ksPass" `
  --ks-key-alias $ksAlias --key-pass "pass:$keyPass" `
  --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true `
  --out $outApk $aligned
if ($LASTEXITCODE -ne 0) { throw 'apksigner sign falló.' }

# 3) Verificar: firma y alineación.
& $apksigner verify -v --min-sdk-version 23 $outApk | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'La firma no verifica.' }
& $zipalign -c -p 4 $outApk | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'El APK no está alineado.' }

$item = Get-Item $outApk
$hash = (Get-FileHash $outApk -Algorithm SHA256).Hash
Write-Host "APK listo:  $($item.FullName)"
Write-Host "Tamaño:     $($item.Length) bytes"
Write-Host "SHA-256:    $hash"
