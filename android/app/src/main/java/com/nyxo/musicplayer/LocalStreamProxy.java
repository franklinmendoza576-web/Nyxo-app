package com.nyxo.musicplayer;

import android.util.Log;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Proxy HTTP local sobre 127.0.0.1 para entregar audio en bloques estables de 64 KB
 * con encabezados Accept-Ranges: bytes y Content-Length real al WebView de Android.
 */
public final class LocalStreamProxy {

    private static final String TAG = "LocalStreamProxy";
    private static final int COPY_BUFFER_BYTES = 65536; // 64 KB estables
    private static final int MAX_ENTRIES = 64;
    private static final Pattern CONTENT_RANGE_PATTERN = Pattern.compile("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)", Pattern.CASE_INSENSITIVE);
    private static final Pattern REQ_RANGE_PATTERN = Pattern.compile("bytes=(\\d*)-(\\d*)", Pattern.CASE_INSENSITIVE);

    private static final class StreamTarget {
        final String upstreamUrl;
        final String userAgent;
        final String mimeType;
        volatile long knownTotalLength;

        StreamTarget(String upstreamUrl, String userAgent, String mimeType, long knownTotalLength) {
            this.upstreamUrl = upstreamUrl;
            this.userAgent = userAgent;
            this.mimeType = mimeType;
            this.knownTotalLength = knownTotalLength;
        }
    }

    private final ConcurrentHashMap<String, StreamTarget> tokenMap = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, String> urlToToken = new ConcurrentHashMap<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();

    private ServerSocket serverSocket;
    private Thread acceptThread;
    private volatile boolean running = false;
    private volatile int boundPort = -1;

    public synchronized void ensureStarted() throws IOException {
        if (running && serverSocket != null && !serverSocket.isClosed() && boundPort > 0) {
            return;
        }
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        serverSocket = new ServerSocket(0, 32, loopback);
        boundPort = serverSocket.getLocalPort();
        running = true;

        acceptThread = new Thread(() -> {
            while (running && serverSocket != null && !serverSocket.isClosed()) {
                try {
                    final Socket socket = serverSocket.accept();
                    workers.execute(() -> handleClient(socket));
                } catch (IOException e) {
                    if (running) {
                        Log.w(TAG, "Accept error: " + e.getMessage());
                    }
                }
            }
        }, "VynCloudLocalProxyAccept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public String registerStream(String upstreamUrl, String userAgent, String mimeType, long knownTotalLength) {
        if (upstreamUrl == null || upstreamUrl.trim().isEmpty()) return "";
        try {
            ensureStarted();
        } catch (IOException e) {
            Log.w(TAG, "No se pudo iniciar proxy local: " + e.getMessage());
            return "";
        }

        String existing = urlToToken.get(upstreamUrl);
        if (existing != null) {
            StreamTarget cur = tokenMap.get(existing);
            if (cur != null) {
                if (knownTotalLength > 0 && cur.knownTotalLength <= 0) {
                    cur.knownTotalLength = knownTotalLength;
                }
                return "http://127.0.0.1:" + boundPort + "/stream?id=" + existing;
            }
        }

        if (tokenMap.size() >= MAX_ENTRIES) {
            tokenMap.clear();
            urlToToken.clear();
        }

        String token = UUID.randomUUID().toString().replace("-", "");
        String cleanMime = normalizeAudioMime(mimeType);
        tokenMap.put(token, new StreamTarget(upstreamUrl, userAgent, cleanMime, Math.max(0L, knownTotalLength)));
        urlToToken.put(upstreamUrl, token);
        return "http://127.0.0.1:" + boundPort + "/stream?id=" + token;
    }

    public synchronized void shutdown() {
        running = false;
        boundPort = -1;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {}
            serverSocket = null;
        }
        workers.shutdownNow();
        tokenMap.clear();
        urlToToken.clear();
    }

    private void handleClient(Socket client) {
        try {
            client.setSoTimeout(15000);
            client.setTcpNoDelay(true);
            BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII));
            String reqLine = reader.readLine();
            if (reqLine == null || reqLine.trim().isEmpty()) return;

            String[] parts = reqLine.trim().split("\\s+");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.US);
            String pathAndQuery = parts[1];

            String rangeHeader = "";
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim();
                    if ("Range".equalsIgnoreCase(name)) {
                        rangeHeader = line.substring(colon + 1).trim();
                    }
                }
            }

            OutputStream rawOut = new BufferedOutputStream(client.getOutputStream(), COPY_BUFFER_BYTES);
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeSimpleStatus(rawOut, 405, "Method Not Allowed");
                return;
            }

            String token = extractToken(pathAndQuery);
            StreamTarget target = token != null ? tokenMap.get(token) : null;
            if (target == null) {
                writeSimpleStatus(rawOut, 404, "Not Found");
                return;
            }

            boolean isHead = "HEAD".equals(method);
            long reqStart = 0L;
            long reqEnd = -1L;
            boolean hasClientRange = false;
            if (!rangeHeader.isEmpty()) {
                Matcher m = REQ_RANGE_PATTERN.matcher(rangeHeader);
                if (m.find()) {
                    String sPart = m.group(1);
                    String ePart = m.group(2);
                    if (sPart != null && !sPart.isEmpty()) {
                        reqStart = parseLongSafe(sPart);
                        hasClientRange = true;
                    }
                    if (ePart != null && !ePart.isEmpty()) {
                        reqEnd = parseLongSafe(ePart);
                        hasClientRange = true;
                    }
                }
            }

            if (isHead && !hasClientRange && target.knownTotalLength > 0) {
                writeMediaHeaders(rawOut, 200, "OK", target.mimeType, target.knownTotalLength, -1L, -1L, target.knownTotalLength);
                rawOut.flush();
                return;
            }

            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(target.upstreamUrl).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(12000);
                conn.setRequestMethod("GET");
                if (target.userAgent != null && !target.userAgent.isEmpty()) {
                    conn.setRequestProperty("User-Agent", target.userAgent);
                }
                if (isHead) {
                    conn.setRequestProperty("Range", hasClientRange ? rangeHeader : "bytes=0-0");
                } else if (hasClientRange) {
                    conn.setRequestProperty("Range", rangeHeader);
                } else if (target.knownTotalLength <= 0) {
                    conn.setRequestProperty("Range", "bytes=0-");
                }

                int upCode = conn.getResponseCode();
                if (upCode >= 400) {
                    writeSimpleStatus(rawOut, upCode, "Upstream Error");
                    return;
                }

                String upMime = conn.getContentType();
                String finalMime = (upMime != null && upMime.toLowerCase(Locale.US).startsWith("audio/"))
                    ? upMime
                    : target.mimeType;

                long upContentLen = conn.getContentLengthLong();
                long totalLength = target.knownTotalLength;
                long respStart = reqStart;
                long respEnd = reqEnd;

                String upRange = conn.getHeaderField("Content-Range");
                if (upRange != null) {
                    Matcher rm = CONTENT_RANGE_PATTERN.matcher(upRange);
                    if (rm.find()) {
                        respStart = parseLongSafe(rm.group(1));
                        respEnd = parseLongSafe(rm.group(2));
                        String totStr = rm.group(3);
                        if (!"*".equals(totStr)) {
                            totalLength = parseLongSafe(totStr);
                            if (totalLength > 0) target.knownTotalLength = totalLength;
                        }
                    }
                } else if (upContentLen > 0 && upCode == 200) {
                    totalLength = upContentLen;
                    target.knownTotalLength = totalLength;
                    respStart = 0L;
                    respEnd = totalLength - 1L;
                }

                long bodyLen = upContentLen > 0
                    ? upContentLen
                    : (respEnd >= respStart && respEnd >= 0 ? (respEnd - respStart + 1L) : (totalLength > respStart ? (totalLength - respStart) : -1L));

                if (isHead && hasClientRange && reqEnd < 0 && totalLength > 0) {
                    bodyLen = Math.max(0L, totalLength - reqStart);
                    respEnd = totalLength - 1L;
                }

                boolean sendPartial = hasClientRange || upCode == 206;
                if (sendPartial && totalLength > 0) {
                    if (respEnd < respStart) respEnd = totalLength - 1L;
                    writeMediaHeaders(rawOut, 206, "Partial Content", finalMime, bodyLen, respStart, respEnd, totalLength);
                } else {
                    writeMediaHeaders(rawOut, 200, "OK", finalMime, bodyLen, -1L, -1L, totalLength);
                }
                rawOut.flush();

                if (isHead) return;

                try (InputStream upIn = new BufferedInputStream(conn.getInputStream(), COPY_BUFFER_BYTES)) {
                    byte[] buf = new byte[COPY_BUFFER_BYTES];
                    int read;
                    while ((read = upIn.read(buf)) != -1) {
                        rawOut.write(buf, 0, read);
                    }
                    rawOut.flush();
                }
            } finally {
                if (conn != null) conn.disconnect();
            }
        } catch (IOException ignored) {
            // Cliente WebView cerro el socket al cambiar pista o buscar posicion
        } finally {
            try {
                client.close();
            } catch (IOException ignored) {}
        }
    }

    private void writeMediaHeaders(
        OutputStream out,
        int statusCode,
        String statusText,
        String mimeType,
        long contentLength,
        long rangeStart,
        long rangeEnd,
        long totalLength
    ) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(statusCode).append(' ').append(statusText).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        sb.append("Content-Type: ").append(mimeType).append("\r\n");
        if (contentLength >= 0) {
            sb.append("Content-Length: ").append(contentLength).append("\r\n");
        }
        if (statusCode == 206 && rangeStart >= 0 && rangeEnd >= rangeStart && totalLength > 0) {
            sb.append("Content-Range: bytes ")
                .append(rangeStart)
                .append('-')
                .append(rangeEnd)
                .append('/')
                .append(totalLength)
                .append("\r\n");
        }
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private void writeSimpleStatus(OutputStream out, int code, String text) throws IOException {
        String resp =
            "HTTP/1.1 " + code + " " + text + "\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n\r\n";
        out.write(resp.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private String extractToken(String pathAndQuery) {
        int q = pathAndQuery.indexOf("id=");
        if (q < 0) return null;
        String tail = pathAndQuery.substring(q + 3);
        int amp = tail.indexOf('&');
        return amp >= 0 ? tail.substring(0, amp) : tail;
    }

    private String normalizeAudioMime(String mimeType) {
        if (mimeType == null) return "audio/mp4";
        String low = mimeType.toLowerCase(Locale.US);
        if (low.contains("webm") || low.contains("opus")) return "audio/webm";
        if (low.contains("mp4") || low.contains("m4a") || low.contains("mp4a")) return "audio/mp4";
        if (low.startsWith("audio/")) {
            int semi = mimeType.indexOf(';');
            return (semi > 0 ? mimeType.substring(0, semi) : mimeType).trim();
        }
        return "audio/mp4";
    }

    private long parseLongSafe(String s) {
        try {
            return Long.parseLong(s.trim());
        } catch (Exception ignored) {
            return 0L;
        }
    }
}
