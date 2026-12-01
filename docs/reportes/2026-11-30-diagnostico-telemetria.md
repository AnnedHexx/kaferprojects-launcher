# Reporte de diagnóstico y telemetría — 30 de noviembre de 2026

**Ámbito:** launcher de escritorio (Electron) y app Android (Capacitor)
**Versión analizada:** 1.0.3

## 1. Resumen

Tres problemas encadenados en el ping de servidores y en la telemetría:

1. El ping Java de Android devolvía `online:false` con servidores Java reales.
2. El servidor de Aternos `Anne25.aternos.me` aparecía en verde o rojo de forma **inconsistente** entre sondeos.
3. Los errores de la app no se reportaban a ningún sitio, y la telemetría iba a etiquetarse con la versión `'dev'` en lugar de la real.

Los tres quedaron corregidos y verificados en el emulador Android.

## 2. Qué pasó momentos antes del error

Cronología de la sesión que llevó al fallo de Aternos:

1. Se pidió arreglar el ping de los servidores del launcher (instancia Aternos `Anne25.aternos.me`, puerto 19132).
2. Se corrigió el ping Java de Android: timeouts (conexión 3 s, lectura 5 s), resolución SRV vía DNS-over-HTTPS (Android no tiene resolver SRV nativo), handshake + petición de estado en un solo segmento TCP con `TCP_NODELAY`, y reintento ante EOF sin datos.
3. Se verificaron varios servidores Java (CubeCraft, MC-Complex, Origin Realms, Gamster) y Bedrock (Hive): todos online con jugadores y latencia.
4. `mc.hypixel.net` seguía devolviendo `online:false`. Diagnóstico: Cloudflare Spectrum cerraba la conexión desde el emulador sin enviar datos; el **mismo paquete crudo** lanzado con `toybox nc` desde el emulador también se cerraba, mientras el PC respondía con ~28.000 jugadores. Se añadió un último recurso por HTTPS (`api.mcstatus.io`, con `api.mcsrvstat.us` de respaldo) solo cuando el puerto acepta la conexión y la cierra sin datos.
5. Con Aternos, el ping pasó a devolver `online:true` con **0/0 jugadores**: provenía del *placeholder* Java de Aternos en el puerto 25565 (`● Online`, `Connect to anne25.aternos.me:19132`), no del servidor real. Ese falso verde impedía entrar al juego.
6. Se añadió una heurística que trataba ese placeholder como "no jugable". **Ese fue el error de diseño**: en dos ejecuciones seguidas del mismo ping el resultado cambió (`online:true` una vez y `dormant` otra), porque dependía de si la respuesta Java llegaba o no.
7. Al revisar el flujo completo se encontró la causa real: el servidor es **Bedrock 1.26.66**, que ya no habla RakNet sino **NetherNet**. La función `netherNetPing` solo hacía `GET /v1/join` en HTTP plano y el puerto 19132 responde **308 → HTTPS**, con lo que abandonaba en el redirect y el servidor se veía apagado.
8. Siguiendo el redirect a TLS en el mismo puerto, la respuesta real es:

```json
{"name":"§7Welcome to the server of §9Anne25§7!","protocol":2225,"version":"1.26.66","level":"world","players":0,"maxPlayers":20,"gameType":0}
```

9. Horas después, el servidor se apagó y el mismo endpoint devolvió `200` con `"This server is offline. Get this server more RAM for free! > craft.link/ram"`. Eso también se estaba contando como `online:true`; ahora se traduce a `dormant`.

## 3. Correcciones aplicadas

### `android-app/android/app/src/main/java/net/ekoclient/android/EkoNativePlugin.java`

- `netherNetPing` reescrito: pide `/v1/join`, sigue `3xx` a **TLS en el mismo puerto**, parsea el JSON (`players`, `maxPlayers`, `version`, `name`), soporta `Content-Length` y `chunked`, y valida el certificado con reintento permisivo solo si el proxy trae una cadena rara (sondeo de solo lectura).
- Detección de `"server is offline"` en la respuesta NetherNet → `{online:false, dormant:true}` en lugar de verde.
- Aternos: el estado sale **solo** de RakNet (MOTD `Offline` → `dormant`) o de NetherNet. Se eliminó por completo el uso de Java y la API para hosts Aternos, y se probó NetherNet primero (RakNet no contesta en servidores 1.26 y sus reintentos costaban ~4 s).
- Eliminados los helpers de adivinación: `isAternosPlaceholder`, `normalizeJavaResult`, `javaResultLog`, `followJavaRedirect`.
- Java (SLP con SRV y reintentos) y el respaldo HTTPS quedan solo para hosts que no son Aternos.

### Telemetría (`lib/telemetry.ts`, `components/telemetry-init.tsx`, `app/layout.tsx`)

- Sentry (`@sentry/react` v11) inicializado una vez al cargar la app, en PC, Android y web.
- Captura errores no controlados y ofrece `reportError(error, tags)`; conectado en el puente Android (`microsoftRequest`, `joinGame`), que antes se tragaba los fallos.
- Breadcrumbs explícitos: `trackLogin` (`auth`), `trackPing` (`ping`, limitado a uno cada 20 s por host y estado), `trackJoin` (`join`) y `trackBridgeError` (`bridge`), de modo que cada error llega con las acciones previas.
- Etiquetas: `platform` (android/electron/web), `app=kafer-launcher`, `release`, `environment`. Sin trazas de rendimiento, sin PII y borrando la URL del WebView antes de enviar.
- Inerte si `NEXT_PUBLIC_SENTRY_DSN` está vacío: no hace red ni cambia comportamiento.

### Versión real del launcher

- `lib/telemetry.ts` ya no cae a `'dev'`: usa `NEXT_PUBLIC_APP_VERSION` (inyectada por `next.config.mjs` desde `package.json`) con import de `package.json` como respaldo. El release se envía como `kafer-launcher@1.0.3`.
- `android-app/android/app/build.gradle` deriva `versionName`/`versionCode` de `android-app/package.json` (mismo `1.0.3` → código 103), igual que Electron (`app.getVersion()`).

### Interfaz

- Quitado el contador de jugadores (panel lateral y tarjetas de instancias) y el botón "Conecta tu cuenta de Aternos", junto con sus estados y reglas CSS huérfanas (`.server-tile-players`, `.aternos-connect`, `.status-max` y variantes responsive).

## 4. Verificaciones realizadas

| Prueba | Resultado |
|---|---|
| `mc.hypixel.net:25565` | `online:true`, ~32.000 jugadores vía respaldo HTTPS (el SLP directo se cierra desde el emulador) |
| `play.cubecraft.net:25565` | `online:true`, ~800/5.000, ~570 ms |
| `hub.mc-complex.com:25565` | `online:true`, ~1.365/3.000 |
| `geo.hivebedrock.network:19132` | `online:true`, ~9.000 jugadores, ~140 ms (RakNet) |
| `Anne25.aternos.me:19132` (encendido) | `online:true`, `0/20`, `1.26.66`, ~1,5 s, idéntico en 4 ejecuciones |
| `Anne25.aternos.me:19132` (apagado) | `online:false`, `dormant:true` |
| `npx tsc --noEmit` / `npm run build` | OK |
| APK debug (`assembleDebug`) + instalación en emulador | OK, app arranca y los pings funcionan |
| Versión derivada | Subida temporal a `1.2.7` → APK `versionName 1.2.7 / code 127`; restaurada a `1.0.3` → `103` |

## 5. Entorno de compilación (importante)

El JDK 25 instalado en el equipo **rompe Gradle 8.11** al recompilar cualquier `build.gradle` (`Unsupported class file major version 69`); antes solo funcionaba por caché. Se usa un **Temurin 21 portable** en `.tooling/jdk-21.0.13.1+2` (ignorado por git):

```bash
cd android-app/android
JAVA_HOME="<ruta al repo>/KaferProjects Launcher/.tooling/jdk-21.0.13.1+2" ./gradlew assembleDebug
```

## 6. Pendiente

1. **DSN de Sentry** para activar la telemetría; después, regla de alerta "new issue → Email".
2. Probar en un **teléfono real** (todo lo anterior se verificó en emulador).
3. Hypixel sigue tardando ~6,8 s por ping: agota los dos intentos de SLP antes de usar el respaldo HTTPS.
4. Decidir si se sube a 1.0.4 y se regenera el release `dist/`.
