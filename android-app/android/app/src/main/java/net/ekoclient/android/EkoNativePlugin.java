package net.ekoclient.android;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.WebView;

import androidx.core.app.NotificationCompat;
import com.getcapacitor.annotation.ActivityCallback;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Random;

@CapacitorPlugin(name = "EkoNative")
public class EkoNativePlugin extends Plugin {

    private static final byte[] RAKNET_MAGIC = new byte[] {
        0x00, (byte) 0xff, (byte) 0xff, 0x00,
        (byte) 0xfe, (byte) 0xfe, (byte) 0xfe, (byte) 0xfe,
        (byte) 0xfd, (byte) 0xfd, (byte) 0xfd, (byte) 0xfd,
        0x12, 0x34, 0x56, 0x78
    };

    /**
     * Estado de una instancia. Se prueban los mismos transportes que el launcher
     * de Windows, en este orden: RakNet (Bedrock clásico), NetherNet (Bedrock
     * 1.26.50+, señalización HTTP en el puerto del juego) y Java SLP. Sin los dos
     * últimos, todo servidor que no hable RakNet aparecía como offline en Android.
     * En Aternos no se usa Java: su proxy no es el servidor y su estado solo se
     * acepta si lo da RakNet.
     */
    @PluginMethod
    public void pingServer(PluginCall call) {
        String ip = call.getString("ip", "");
        int port = call.getInt("port", 19132);
        new Thread(() -> {
            JSObject offline = new JSObject();
            offline.put("online", false);
            String host = ip == null ? "" : ip.trim();
            if (host.isEmpty()) {
                call.resolve(offline);
                return;
            }

            // Alguien escuchó en el puerto pero no habló ninguno de los protocolos:
            // puede ser un proxy que bloquea el sondeo directo desde móvil.
            final boolean[] portAnswered = {false};
            boolean isAternos = isAternosHost(host);

            // Aternos suele servir Bedrock 1.26 (NetherNet). Se prueba primero
            // porque RakNet no va a contestar y sus reintentos cuestan ~4 s.
            if (isAternos) {
                try {
                    JSObject netherNet = netherNetPing(host, port);
                    if (netherNet != null) {
                        call.resolve(netherNet);
                        return;
                    }
                } catch (Exception error) {
                    android.util.Log.d("EkoPing", "nethernet " + host + ":" + port + " -> " + error);
                }
            }

            try {
                JSObject bedrock = raknetPing(host, port);
                if (bedrock != null) {
                    call.resolve(bedrock);
                    return;
                }
            } catch (Exception error) {
                android.util.Log.d("EkoPing", "raknet " + host + ":" + port + " -> " + error);
            }

            try {
                JSObject netherNet = netherNetPing(host, port);
                if (netherNet != null) {
                    call.resolve(netherNet);
                    return;
                }
            } catch (Exception error) {
                android.util.Log.d("EkoPing", "nethernet " + host + ":" + port + " -> " + error);
            }

            if (!isAternos) {
                // Java: primero el destino del registro SRV, luego el host
                // original. Android no trae resolver SRV, así que se consulta
                // por DNS-over-HTTPS.
                String[] srv = resolveJavaAddress(host, port);
                java.util.List<String[]> javaTargets = new java.util.ArrayList<>();
                javaTargets.add(srv);
                javaTargets.add(new String[] {host, String.valueOf(port)});
                for (int index = 0; index < javaTargets.size(); index += 1) {
                    String[] target = javaTargets.get(index);
                    String targetHost = target[0];
                    int targetPort = Integer.parseInt(target[1]);
                    if (index > 0 && targetPort == port && targetHost.equalsIgnoreCase(host)) continue;
                    try {
                        JSObject java = javaPing(targetHost, targetPort);
                        if (java != null) {
                            call.resolve(java);
                            return;
                        }
                    } catch (Exception error) {
                        if (error instanceof RetryPing) portAnswered[0] = true;
                        android.util.Log.d("EkoPing", "java " + targetHost + ":" + targetPort + " -> " + error);
                    }
                }
            } else {
                // Aternos: la única fuente es el protocolo del juego (RakNet). Su
                // proxy Java no es el servidor —devuelve estados tipo "● Online"
                // o "Connect to host:19132"— y provocaba verdes que no dejaban
                // entrar. Si RakNet no contesta, la instancia no es jugable.
                for (int fallback : new int[] {19132, 25565}) {
                    if (fallback == port) continue;
                    try {
                        JSObject bedrock = raknetPing(host, fallback);
                        if (bedrock != null) {
                            call.resolve(bedrock);
                            return;
                        }
                    } catch (Exception error) {
                        android.util.Log.d("EkoPing", "raknet " + host + ":" + fallback + " -> " + error);
                    }
                }
            }

            // Último recurso para servidores no Aternos: el puerto contestó pero
            // cerró sin datos (Hypixel desde móvil). El estado se consulta por HTTPS.
            if (!isAternos && portAnswered[0]) {
                JSObject api = httpStatusPing(host, port);
                if (api != null) {
                    call.resolve(api);
                    return;
                }
            }

            call.resolve(offline);
        }).start();
    }

    /** RakNet UDP unconnected ping. Devuelve null si no responde o no es Bedrock. */
    private JSObject raknetPing(String ip, int port) throws IOException {
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setSoTimeout(1000);
            InetAddress address = InetAddress.getByName(ip);
            ByteBuffer out = ByteBuffer.allocate(33);
            out.order(ByteOrder.BIG_ENDIAN);
            out.put((byte) 0x01);
            out.putLong(System.currentTimeMillis());
            out.put(RAKNET_MAGIC);
            out.putLong(new Random().nextLong());
            byte[] payload = out.array();

            // El proxy de Aternos pierde o retrasa paquetes: con un solo envío
            // se marcaban como apagados servidores que sí estaban arriba.
            socket.setSoTimeout(1200);
            byte[] buffer = new byte[4096];
            DatagramPacket response = new DatagramPacket(buffer, buffer.length);
            long started = System.nanoTime();
            boolean answered = false;
            for (int attempt = 0; attempt < 3 && !answered; attempt += 1) {
                started = System.nanoTime();
                socket.send(new DatagramPacket(payload, payload.length, address, port));
                response.setLength(buffer.length);
                try {
                    socket.receive(response);
                    answered = true;
                } catch (java.net.SocketTimeoutException timeout) {
                    // Se reintenta: puede ser pérdida de un solo paquete.
                }
            }
            if (!answered) return null;
            long latency = (System.nanoTime() - started) / 1_000_000L;

            ByteBuffer in = ByteBuffer.wrap(buffer, 0, response.getLength());
            in.order(ByteOrder.BIG_ENDIAN);
            if (in.get() != 0x1c) return null;
            in.getLong(); // timestamp
            in.getLong(); // server guid
            in.position(in.position() + RAKNET_MAGIC.length);
            int length = in.getShort() & 0xFFFF;
            byte[] motdBytes = new byte[length];
            in.get(motdBytes);
            String motd = new String(motdBytes, StandardCharsets.UTF_8);

            JSObject result = new JSObject();
            result.put("edition", "bedrock");
            result.put("latencyMs", latency);
            result.put("motd", motd);

            String[] parts = motd.split(";", -1);
            // El proxy de Aternos contesta siempre: cuando el servidor está
            // dormido el MOTD es "Offline". Eso es un servidor apagado, no online.
            if (parts.length > 1 && "offline".equals(parts[1].trim().toLowerCase())) {
                JSObject stopped = new JSObject();
                stopped.put("online", false);
                stopped.put("dormant", true);
                stopped.put("definitive", true);
                stopped.put("edition", "bedrock");
                stopped.put("motd", motd);
                return stopped;
            }
            if (parts.length >= 6) {
                try {
                    int players = Integer.parseInt(parts[4].trim());
                    int maxPlayers = Integer.parseInt(parts[5].trim());
                    result.put("online", true);
                    result.put("players", players);
                    result.put("maxPlayers", maxPlayers);
                } catch (NumberFormatException error) {
                    result.put("online", true);
                    result.put("playersUnknown", true);
                }
                if (parts.length >= 4) result.put("version", parts[3]);
            } else {
                result.put("online", true);
                result.put("playersUnknown", true);
            }
            return result;
        }
    }

    /**
     * NetherNet (Bedrock 1.26.50+): su transporte nuevo no habla RakNet. La
     * señalización responde a `GET /v1/join` en el puerto del juego y devuelve
     * el estado real (versión y jugadores). Algunos proxies —Aternos— contestan
     * 308 a HTTP y exigen HTTPS en ese mismo puerto, así que se siguen ambos
     * pasos; antes se abandonaba en el 308 y el servidor se veía apagado.
     */
    private JSObject netherNetPing(String host, int port) throws IOException {
        long started = System.nanoTime();
        String response = httpGetJoin(host, port, false);
        if (response == null) return null;
        int status = httpStatus(response);
        if (status >= 300 && status < 400) {
            response = httpGetJoin(host, port, true);
            if (response == null) return null;
            status = httpStatus(response);
        }
        android.util.Log.d("EkoPing", "nethernet " + host + ":" + port + " status=" + status);
        if (status != 200) return null;

        JSObject result = new JSObject();
        result.put("online", true);
        result.put("edition", "bedrock");
        result.put("playersUnknown", true);
        result.put("motd", "");
        try {
            JSONObject json = new JSONObject(httpBody(response).trim());
            // El proxy puede contestar 200 con un aviso propio aunque el
            // servidor esté apagado ("This server is offline."). Eso no es
            // jugable, así que se marca dormido en vez de online.
            String name = json.optString("name", "");
            String lower = name.toLowerCase();
            if (lower.contains("server is offline") || lower.contains("server not found")) {
                JSObject stopped = new JSObject();
                stopped.put("online", false);
                stopped.put("dormant", true);
                stopped.put("definitive", true);
                stopped.put("edition", "bedrock");
                stopped.put("motd", name);
                android.util.Log.d("EkoPing", "nethernet " + host + ":" + port + " dormido");
                return stopped;
            }
            int players = json.optInt("players", 0);
            int maxPlayers = json.optInt("maxPlayers", 0);
            result.put("players", players);
            result.put("maxPlayers", maxPlayers);
            result.put("playersUnknown", maxPlayers <= 0);
            if (json.has("version")) result.put("version", json.optString("version", ""));
            if (json.has("name")) result.put("motd", json.optString("name", ""));
            android.util.Log.d("EkoPing", "nethernet " + host + ":" + port + " json=" + json);
        } catch (Exception error) {
            android.util.Log.d("EkoPing", "nethernet json " + error);
        }
        result.put("latencyMs", (System.nanoTime() - started) / 1_000_000L);
        return result;
    }

    /** `GET /v1/join` del puerto del juego, en claro o por TLS (mismo puerto). */
    private String httpGetJoin(String host, int port, boolean tls) {
        java.net.Socket socket = null;
        try {
            socket = new java.net.Socket();
            socket.connect(new java.net.InetSocketAddress(host, port), 2000);
            socket.setSoTimeout(2500);
            if (tls) socket = tlsSocket(socket, host, port, false);
            String request = "GET /v1/join HTTP/1.1\r\nHost: " + host + ":" + port
                + "\r\nAccept: application/json\r\nConnection: close\r\n\r\n";
            OutputStream out = socket.getOutputStream();
            out.write(request.getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            InputStream in = socket.getInputStream();
            java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[2048];
            int read;
            while ((read = in.read(chunk)) >= 0) {
                buffer.write(chunk, 0, read);
                if (buffer.size() > 65536) break;
            }
            return buffer.toString("UTF-8");
        } catch (Exception error) {
            android.util.Log.d("EkoPing", "join " + (tls ? "https" : "http") + " "
                + host + ":" + port + " -> " + error);
            return null;
        } finally {
            try {
                if (socket != null) socket.close();
            } catch (Exception ignored) {
            }
        }
    }

    private java.net.Socket tlsSocket(java.net.Socket raw, String host, int port, boolean permissive)
        throws IOException {
        javax.net.ssl.SSLSocketFactory factory = permissive
            ? permissiveTlsFactory()
            : (javax.net.ssl.SSLSocketFactory) javax.net.ssl.SSLSocketFactory.getDefault();
        javax.net.ssl.SSLSocket ssl = (javax.net.ssl.SSLSocket) factory
            .createSocket(raw, host, port, true);
        if (!permissive) {
            javax.net.ssl.SSLParameters params = ssl.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            ssl.setSSLParameters(params);
        }
        try {
            ssl.startHandshake();
            return ssl;
        } catch (javax.net.ssl.SSLException error) {
            // Certificado raro (proxies con SNI incompleto): el sondeo es de
            // solo lectura, se reintenta sin validar cadena.
            android.util.Log.d("EkoPing", "tls " + host + ":" + port + " -> " + error);
            ssl.close();
            return tlsSocket(raw, host, port, true);
        }
    }

    private static javax.net.ssl.SSLSocketFactory permissiveTlsFactory() throws IOException {
        try {
            javax.net.ssl.SSLContext context = javax.net.ssl.SSLContext.getInstance("TLS");
            context.init(null, new javax.net.ssl.TrustManager[] {new javax.net.ssl.X509TrustManager() {
                public void checkClientTrusted(java.security.cert.X509Certificate[] chain, String authType) {
                }

                public void checkServerTrusted(java.security.cert.X509Certificate[] chain, String authType) {
                }

                public java.security.cert.X509Certificate[] getAcceptedIssuers() {
                    return new java.security.cert.X509Certificate[0];
                }
            }}, null);
            return context.getSocketFactory();
        } catch (Exception error) {
            throw new IOException("tls", error);
        }
    }

    private static int httpStatus(String response) {
        java.util.regex.Matcher match = java.util.regex.Pattern
            .compile("^HTTP/[\\d.]+ (\\d{3})").matcher(response);
        return match.find() ? Integer.parseInt(match.group(1)) : 0;
    }

    private static String httpBody(String response) {
        int split = response.indexOf("\r\n\r\n");
        if (split < 0) return "";
        String head = response.substring(0, split).toLowerCase();
        String body = response.substring(split + 4);
        if (!head.contains("transfer-encoding: chunked")) return body;
        StringBuilder out = new StringBuilder();
        int position = 0;
        while (position < body.length()) {
            int lineEnd = body.indexOf("\r\n", position);
            if (lineEnd < 0) break;
            int size;
            try {
                size = Integer.parseInt(body.substring(position, lineEnd).trim(), 16);
            } catch (NumberFormatException error) {
                break;
            }
            if (size <= 0) break;
            int start = lineEnd + 2;
            out.append(body, start, Math.min(start + size, body.length()));
            position = start + size + 2;
        }
        return out.toString();
    }

    /**
     * Registro SRV `_minecraft._tcp.<host>`: los paneles (Aternos, hosts con
     * proxy) publican ahí el puerto Java real, distinto del 19132 del guardado.
     * Android no resuelve SRV de forma nativa, así que se pregunta a
     * dns.google por DNS-over-HTTPS y se cachea por 10 minutos.
     */
    private static final java.util.Map<String, String[]> srvCache = new java.util.HashMap<>();
    private static final java.util.Map<String, Long> srvCacheAt = new java.util.HashMap<>();

    /**
     * Caché (60 s) del estado consultado por HTTPS. En móvil el servidor puede
     * aceptar el TCP y cerrar sin contestar al SLP —Hypixel detrás de
     * Cloudflare lo hace desde el emulador— mientras desde el PC sí responde.
     * Para ese caso se usa la misma fuente que los paneles de estado.
     */
    private static final java.util.Map<String, JSObject> apiCache = new java.util.HashMap<>();
    private static final java.util.Map<String, Long> apiCacheAt = new java.util.HashMap<>();

    private JSObject httpStatusPing(String host, int port) {
        String key = host.toLowerCase() + ":" + port;
        long now = System.currentTimeMillis();
        synchronized (apiCache) {
            Long cachedAt = apiCacheAt.get(key);
            JSObject cached = apiCache.get(key);
            if (cachedAt != null && cached != null && now - cachedAt < 60_000L) return cached;
        }
        JSObject result = queryMcStatus("java", host, port);
        if (result == null) result = queryMcStatus("bedrock", host, port);
        if (result == null) {
            android.util.Log.d("EkoPing", "api " + key + " -> sin datos");
            return null;
        }
        android.util.Log.d("EkoPing", "api " + key + " -> " + result.toString());
        synchronized (apiCache) {
            apiCache.put(key, result);
            apiCacheAt.put(key, now);
        }
        return result;
    }

    private JSObject queryMcStatus(String edition, String host, int port) {
        HttpURLConnection connection = null;
        try {
            boolean defaultPort = ("java".equals(edition) && port == 25565)
                || ("bedrock".equals(edition) && port == 19132);
            String address = defaultPort ? host : host + ":" + port;
            String url = "https://api.mcstatus.io/v2/status/" + edition + "/"
                + java.net.URLEncoder.encode(address, "UTF-8");
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(5000);
            connection.setRequestProperty("Accept", "application/json");
            if (connection.getResponseCode() != 200) return null;
            JSONObject json = new JSONObject(readAll(connection.getInputStream()));
            if (!json.optBoolean("online", false)) return null;

            JSObject result = new JSObject();
            result.put("online", true);
            result.put("edition", edition);
            result.put("source", "api");
            JSONObject players = json.optJSONObject("players");
            int online = players == null ? 0 : players.optInt("online", 0);
            int maxPlayers = players == null ? 0 : players.optInt("max", 0);
            result.put("players", online);
            result.put("maxPlayers", maxPlayers);
            result.put("playersUnknown", maxPlayers <= 0);
            JSONObject version = json.optJSONObject("version");
            if (version != null) {
                result.put("version", version.optString("name_clean",
                    version.optString("name_raw", "")));
            }
            JSONObject motd = json.optJSONObject("motd");
            if (motd != null) result.put("motd", motd.optString("clean", ""));
            return result;
        } catch (Exception error) {
            android.util.Log.d("EkoPing", "api " + edition + " " + host + ":" + port + " -> " + error);
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String[] resolveJavaAddress(String host, int port) {
        String fallbackPort = String.valueOf(port);
        String key = host.toLowerCase();
        long now = System.currentTimeMillis();
        synchronized (srvCache) {
            Long cachedAt = srvCacheAt.get(key);
            String[] cached = srvCache.get(key);
            if (cachedAt != null && cached != null && now - cachedAt < 10 * 60 * 1000L) {
                return cached;
            }
        }

        String[] resolved = null;
        HttpURLConnection connection = null;
        try {
            String url = "https://dns.google/resolve?name=_minecraft._tcp."
                + java.net.URLEncoder.encode(host, "UTF-8") + "&type=SRV";
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(4000);
            connection.setRequestProperty("Accept", "application/dns-json");
            int status = connection.getResponseCode();
            if (status >= 200 && status < 300) {
                JSONObject json = new JSONObject(readAll(connection.getInputStream()));
                org.json.JSONArray answers = json.optJSONArray("Answer");
                int bestPriority = Integer.MAX_VALUE;
                int bestWeight = -1;
                for (int index = 0; answers != null && index < answers.length(); index += 1) {
                    JSONObject answer = answers.optJSONObject(index);
                    if (answer == null || answer.optInt("type", 0) != 33) continue;
                    String[] parts = answer.optString("data", "").trim().split("\\s+");
                    if (parts.length < 4) continue;
                    try {
                        int priority = Integer.parseInt(parts[0]);
                        int weight = Integer.parseInt(parts[1]);
                        int srvPort = Integer.parseInt(parts[2]);
                        String srvHost = parts[3];
                        if (srvHost.endsWith(".")) srvHost = srvHost.substring(0, srvHost.length() - 1);
                        if (srvPort < 1 || srvPort > 65535 || srvHost.isEmpty()) continue;
                        if (priority < bestPriority || (priority == bestPriority && weight > bestWeight)) {
                            bestPriority = priority;
                            bestWeight = weight;
                            resolved = new String[] {srvHost, String.valueOf(srvPort)};
                        }
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
        } catch (Exception error) {
            android.util.Log.d("EkoPing", "srv " + host + " -> " + error);
        } finally {
            if (connection != null) connection.disconnect();
        }

        if (resolved == null) resolved = new String[] {host, fallbackPort};
        android.util.Log.d("EkoPing", "srv " + host + " -> " + resolved[0] + ":" + resolved[1]);
        synchronized (srvCache) {
            srvCache.put(key, resolved);
            srvCacheAt.put(key, now);
        }
        return resolved;
    }

    /** Instancias alojadas en Aternos: su estado solo vale desde RakNet. */
    private boolean isAternosHost(String host) {
        String lower = host.toLowerCase();
        return lower.endsWith(".aternos.me") || lower.endsWith(".aternos.org")
            || lower.endsWith(".aternos.os") || lower.endsWith(".aternos.life");
    }

    /** Marca que el servidor cerró sin enviar nada: vale reintentar. */
    private static class RetryPing extends IOException {
        RetryPing(String message) {
            super(message);
        }
    }

    /**
     * Ping Java (TCP Status/SLP). Cubre los servidores Java, como los de Aternos.
     * Los proxies de Cloudflare (Hypixel) cierran algunas conexiones limpias sin
     * responder, así que se reintenta igual que en el sondeo RakNet.
     */
    private JSObject javaPing(String host, int port) throws IOException {
        IOException lastError = null;
        for (int attempt = 0; attempt < 2; attempt += 1) {
            try {
                return javaPingOnce(host, port);
            } catch (RetryPing retry) {
                lastError = retry;
                android.util.Log.d("EkoPing", "slp " + host + ":" + port
                    + " cerrado sin datos, reintento " + (attempt + 1));
            }
        }
        if (lastError != null) throw lastError;
        return null;
    }

    private JSObject javaPingOnce(String host, int port) throws IOException {
        long started = System.nanoTime();
        try (java.net.Socket socket = new java.net.Socket()) {
            // Diagnóstico: Hypixel y otros servidores grandes tardan en servir el
            // SLP (~20 KB de JSON); 1,5 s se agotaba antes de recibir el primer byte.
            socket.connect(new java.net.InetSocketAddress(host, port), 3000);
            socket.setSoTimeout(5000);
            android.util.Log.d("EkoPing", "slp " + host + ":" + port + " conectado");

            ByteArrayOutputStream handshake = new ByteArrayOutputStream();
            writeVarInt(handshake, 0x00);
            writeVarInt(handshake, 47); // protocolo
            byte[] hostBytes = host.getBytes(StandardCharsets.UTF_8);
            writeVarInt(handshake, hostBytes.length);
            handshake.write(hostBytes);
            handshake.write((port >> 8) & 0xFF);
            handshake.write(port & 0xFF);
            writeVarInt(handshake, 0x01);
            byte[] packet = handshake.toByteArray();

            // Handshake + solicitud de estado en UN solo segmento TCP, como el
            // launcher de PC: los proxies de Cloudflare (Hypixel) cierran la
            // conexión si el paquete se parte en varias escrituras.
            socket.setTcpNoDelay(true);
            ByteArrayOutputStream payload = new ByteArrayOutputStream();
            writeVarInt(payload, packet.length);
            payload.write(packet);
            writeVarInt(payload, 1);
            writeVarInt(payload, 0x00);
            OutputStream out = socket.getOutputStream();
            out.write(payload.toByteArray());
            out.flush();
            android.util.Log.d("EkoPing", "slp " + host + ":" + port
                + " ip=" + socket.getInetAddress().getHostAddress()
                + " enviado=" + payload.size() + "B");

            InputStream in = socket.getInputStream();
            int totalLength = readVarInt(in);
            android.util.Log.d("EkoPing", "slp " + host + ":" + port + " len=" + totalLength);
            if (totalLength < 0) throw new RetryPing("EOF sin datos");
            if (totalLength == 0 || totalLength > 32767) return null;
            byte[] body = new byte[totalLength];
            int read = 0;
            while (read < totalLength) {
                int chunk = in.read(body, read, totalLength - read);
                if (chunk < 0) break;
                read += chunk;
            }
            if (read < totalLength) return null;

            ByteArrayInputStream buffer = new ByteArrayInputStream(body);
            int packetId = readVarInt(buffer);
            int jsonLength = readVarInt(buffer);
            android.util.Log.d("EkoPing", "slp " + host + ":" + port + " id=" + packetId
                + " jsonLen=" + jsonLength);
            if (packetId != 0x00) return null;
            if (jsonLength <= 0) return null;
            byte[] jsonBytes = new byte[jsonLength];
            int got = 0;
            while (got < jsonLength) {
                int chunk = buffer.read(jsonBytes, got, jsonLength - got);
                if (chunk < 0) break;
                got += chunk;
            }
            if (got < jsonLength) return null;

            JSONObject json;
            try {
                json = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            } catch (Exception error) {
                android.util.Log.d("EkoPing", "slp json " + error);
                return null;
            }

            JSObject result = new JSObject();
            result.put("online", true);
            result.put("edition", "java");
            JSONObject players = json.optJSONObject("players");
            int online = players != null ? players.optInt("online", 0) : 0;
            int maxPlayers = players != null ? players.optInt("max", 0) : 0;
            result.put("players", online);
            result.put("maxPlayers", maxPlayers);
            // Algunos hosts (Aternos) ocultan el conteo real: max=0
            result.put("playersUnknown", maxPlayers <= 0);
            JSONObject version = json.optJSONObject("version");
            if (version != null) result.put("version", version.optString("name", ""));
            result.put("latencyMs", (System.nanoTime() - started) / 1_000_000L);
            return result;
        }
    }

    private static void writeVarInt(OutputStream out, int value) throws IOException {
        int remaining = value;
        do {
            int current = remaining & 0x7F;
            remaining >>>= 7;
            if (remaining != 0) current |= 0x80;
            out.write(current);
        } while (remaining != 0);
    }

    private static int readVarInt(InputStream in) throws IOException {
        int result = 0;
        int shift = 0;
        while (shift <= 28) {
            int current = in.read();
            if (current < 0) return -1;
            result |= (current & 0x7F) << shift;
            if ((current & 0x80) == 0) return result;
            shift += 7;
        }
        return -1;
    }

    @PluginMethod
    public void openMinecraft(PluginCall call) {
        JSObject result = new JSObject();
        String ip = call.getString("ip", "");
        int port = call.getInt("port", 19132);
        boolean installed = getContext().getPackageManager()
            .getLaunchIntentForPackage("com.mojang.minecraftpe") != null;
        if (!installed) {
            result.put("ok", false);
            result.put("error", "not-installed");
            call.resolve(result);
            return;
        }

        // Deep link oficial de Bedrock: abre el juego y entra directo al servidor.
        if (ip != null && !ip.trim().isEmpty()) {
            try {
                String uri = "minecraft://connect?serverUrl=" + Uri.encode(ip.trim())
                    + "&serverPort=" + port;
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                result.put("ok", true);
                result.put("started", true);
                result.put("host", ip.trim());
                result.put("port", port);
                call.resolve(result);
                return;
            } catch (Exception error) {
                android.util.Log.d("EkoJoin", "deep link fallo: " + error);
            }
        }

        try {
            Intent intent = getContext().getPackageManager().getLaunchIntentForPackage("com.mojang.minecraftpe");
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            result.put("ok", true);
        } catch (Exception error) {
            result.put("ok", false);
            result.put("error", "launch-failed");
        }
        call.resolve(result);
    }

    @PluginMethod
    public void httpRequest(PluginCall call) {
        String url = call.getString("url", "");
        String method = call.getString("method", "GET");
        JSObject headers = call.getObject("headers");
        String body = call.getString("body", null);

        new Thread(() -> {
            JSObject result = new JSObject();
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setRequestMethod(method == null ? "GET" : method.toUpperCase());
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(25000);
                connection.setInstanceFollowRedirects(true);
                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        connection.setRequestProperty(key, headers.getString(key));
                    }
                }
                if (body != null && !body.isEmpty()) {
                    connection.setDoOutput(true);
                    try (OutputStream output = connection.getOutputStream()) {
                        output.write(body.getBytes(StandardCharsets.UTF_8));
                    }
                }
                int status = connection.getResponseCode();
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String text = readAll(stream);
                Object data = text;
                try {
                    data = new JSONObject(text);
                } catch (Exception ignored) {}
                result.put("ok", status >= 200 && status < 300);
                result.put("status", status);
                result.put("data", data);
            } catch (Exception error) {
                result.put("ok", false);
                result.put("status", 0);
                result.put("error", error.getMessage() == null ? "Error de red" : error.getMessage());
            } finally {
                if (connection != null) connection.disconnect();
            }
            call.resolve(result);
        }).start();
    }

    @PluginMethod
    public void fetchImage(PluginCall call) {
        String url = call.getString("url", "");
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(25000);
                String type = connection.getContentType();
                if (type == null || !type.startsWith("image/")) type = "image/png";
                byte[] bytes = readBytes(connection.getInputStream());
                String base64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                call.resolve(new JSObject().put("dataUrl", "data:" + type + ";base64," + base64));
            } catch (Exception error) {
                call.reject("No se pudo cargar la imagen");
            } finally {
                if (connection != null) connection.disconnect();
            }
        }).start();
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url", "");
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(new JSObject().put("ok", true));
        } catch (Exception error) {
            call.reject("No se pudo abrir el enlace");
        }
    }

    /** Estado real de primer plano; lo actualiza MainActivity en onResume/onPause. */
    private static volatile boolean appForeground = true;

    public static void setAppForeground(WebView webView, boolean active) {
        appForeground = active;
        if (webView == null) return;
        final String js =
            "window.dispatchEvent(new CustomEvent('eko:native-app-state',{detail:{active:" + active + "}}))";
        webView.post(() -> {
            try {
                webView.evaluateJavascript(js, null);
            } catch (Exception ignored) {
            }
        });
    }

    @PluginMethod
    public void isAppForeground(PluginCall call) {
        JSObject result = new JSObject();
        result.put("active", appForeground);
        call.resolve(result);
    }

    @PluginMethod
    public void getSystemInfo(PluginCall call) {
        JSObject result = new JSObject();
        try {
            Runtime runtime = Runtime.getRuntime();
            long totalMb = runtime.maxMemory() / (1024L * 1024L);
            long freeMb = runtime.freeMemory() / (1024L * 1024L);
            result.put("cpu", Build.HARDWARE);
            result.put("cores", runtime.availableProcessors());
            result.put("memoryTotalMb", totalMb);
            result.put("memoryFreeMb", freeMb);
            result.put("platform", "Android " + Build.VERSION.RELEASE);
            result.put("arch", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "arm64-v8a");
            result.put("hostname", Build.MODEL);
            result.put("displays", new org.json.JSONArray());
        } catch (Exception ignored) {}
        call.resolve(result);
    }

    @PluginMethod
    public void notifyUser(PluginCall call) {
        String title = call.getString("title", "EKO Client");
        String body = call.getString("body", "");
        try {
            Context context = getContext();
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) {
                call.resolve();
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = new NotificationChannel(
                    "eko-client", "EKO Client", NotificationManager.IMPORTANCE_DEFAULT);
                manager.createNotificationChannel(channel);
            }
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, "eko-client")
                .setSmallIcon(context.getApplicationInfo().icon)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true);
            manager.notify((int) (System.currentTimeMillis() % 100000), builder.build());
        } catch (Exception ignored) {}
        call.resolve();
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) return "";
        byte[] bytes = readBytes(stream);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static byte[] readBytes(InputStream stream) throws Exception {
        if (stream == null) return new byte[0];
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.read(buffer)) != -1) {
            output.write(buffer, 0, read);
        }
        stream.close();
        return output.toByteArray();
    }
}
