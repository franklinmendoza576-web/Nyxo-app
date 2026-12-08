package com.nyxo.musicplayer;

import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "DirectMusic")
public class DirectMusicPlugin extends Plugin {

    private static final String TAG = "DirectMusicPlugin";
    private static final String YTMUSIC_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false";
    private static final String INNERTUBE_PLAYER_URL = "https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false";
    private static final String SONG_SEARCH_PARAMS = "EgWKAQIIAWoMEAMQBBAJEAoQBRAV";

    private static final String WEB_REMIX_VERSION = "1.20241120.01.00";
    private static final String WEB_DESKTOP_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

    private static final String ANDROID_VR_VERSION = "1.60.19";
    private static final String ANDROID_VR_UA =
        "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";

    private static final String IOS_VERSION = "20.10.4";
    private static final String IOS_UA =
        "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

    private static final String WEBVIEW_MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    private static final long STREAM_CACHE_TTL_MS = 20L * 60L * 1000L;
    private static final Pattern DURATION_PATTERN = Pattern.compile("^\\d{1,2}:\\d{2}(?::\\d{2})?$");
    private static final Pattern YT_THUMB_VID_PATTERN = Pattern.compile("/vi(?:_webp)?/([A-Za-z0-9_-]{11})/");
    private static final Pattern GOOGLE_SIZE_PATTERN = Pattern.compile("=[ws]\\d+(?:-h\\d+)?(?:-[a-zA-Z0-9]+)*$");

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final ConcurrentHashMap<String, CachedStream> streamCache = new ConcurrentHashMap<>();
    private final LocalStreamProxy localProxy = new LocalStreamProxy();
    private volatile String cachedVisitorData = "";

    private static final class CachedStream {
        final JSObject data;
        final long expiresAtMs;

        CachedStream(JSObject data, long expiresAtMs) {
            this.data = data;
            this.expiresAtMs = expiresAtMs;
        }
    }

    private static final class AudioCandidate {
        final String url;
        final String mimeType;
        final int itag;
        final int bitrate;
        final int codecRank;
        final long contentLength;

        AudioCandidate(String url, String mimeType, int itag, int bitrate, int codecRank, long contentLength) {
            this.url = url;
            this.mimeType = mimeType;
            this.itag = itag;
            this.bitrate = bitrate;
            this.codecRank = codecRank;
            this.contentLength = contentLength;
        }
    }

    @Override
    protected void handleOnDestroy() {
        localProxy.shutdown();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void searchSongs(PluginCall call) {
        String rawQuery = call.getString("query", "");
        String query = rawQuery != null ? rawQuery.trim() : "";
        int limit = Math.max(1, Math.min(30, call.getInt("limit", 20)));
        if (query.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("tracks", new JSArray());
            empty.put("source", "ytmusic");
            call.resolve(empty);
            return;
        }

        executor.execute(() -> {
            try {
                JSONObject client = new JSONObject()
                    .put("clientName", "WEB_REMIX")
                    .put("clientVersion", WEB_REMIX_VERSION)
                    .put("hl", "es")
                    .put("gl", "US");
                String vData = cachedVisitorData;
                if (vData != null && !vData.isEmpty()) {
                    client.put("visitorData", vData);
                }

                JSONObject payload = new JSONObject()
                    .put("context", new JSONObject().put("client", client))
                    .put("query", query)
                    .put("params", SONG_SEARCH_PARAMS);

                JSONObject headers = new JSONObject()
                    .put("Content-Type", "application/json; charset=UTF-8")
                    .put("User-Agent", WEB_DESKTOP_UA)
                    .put("Origin", "https://music.youtube.com")
                    .put("Referer", "https://music.youtube.com/")
                    .put("X-Origin", "https://music.youtube.com")
                    .put("X-Youtube-Client-Name", "67")
                    .put("X-Youtube-Client-Version", WEB_REMIX_VERSION)
                    .put("Accept-Language", "es,en-US;q=0.9,en;q=0.8");

                JSONObject response = postJson(YTMUSIC_SEARCH_URL, payload, headers, 3500, 4500);
                updateVisitorData(response);

                JSArray tracks = parseSearchResults(response, limit);
                JSObject ret = new JSObject();
                ret.put("tracks", tracks);
                ret.put("source", "ytmusic");
                call.resolve(ret);
            } catch (Exception err) {
                Log.w(TAG, "searchSongs failed: " + err.getMessage());
                call.reject("DirectMusic searchSongs failed: " + err.getMessage(), err);
            }
        });
    }

    @PluginMethod
    public void getAudioStream(PluginCall call) {
        String rawVid = call.getString("videoId", "");
        String videoId = rawVid != null ? rawVid.trim() : "";
        boolean forceRefresh = Boolean.TRUE.equals(call.getBoolean("forceRefresh", false));
        if (videoId.isEmpty()) {
            call.reject("Missing videoId");
            return;
        }

        if (!forceRefresh) {
            CachedStream cached = streamCache.get(videoId);
            if (cached != null && cached.expiresAtMs > System.currentTimeMillis()) {
                call.resolve(cached.data);
                return;
            }
        }

        executor.execute(() -> {
            Exception lastErr = null;

            // 1. Cliente principal ANDROID_VR (URLs directas audio/mp4 sin cifrado lento)
            try {
                JSObject vrResult = requestPlayerForClient("ANDROID_VR", videoId);
                if (vrResult != null && !vrResult.optString("url", "").isEmpty()) {
                    streamCache.put(videoId, new CachedStream(vrResult, System.currentTimeMillis() + STREAM_CACHE_TTL_MS));
                    call.resolve(vrResult);
                    return;
                }
            } catch (Exception e) {
                lastErr = e;
                Log.w(TAG, "ANDROID_VR fallback to IOS for " + videoId + ": " + e.getMessage());
            }

            // 2. Respaldo automatico IOS 20.10.4
            try {
                JSObject iosResult = requestPlayerForClient("IOS", videoId);
                if (iosResult != null && !iosResult.optString("url", "").isEmpty()) {
                    streamCache.put(videoId, new CachedStream(iosResult, System.currentTimeMillis() + STREAM_CACHE_TTL_MS));
                    call.resolve(iosResult);
                    return;
                }
            } catch (Exception e) {
                lastErr = e;
                Log.w(TAG, "IOS fallback failed for " + videoId + ": " + e.getMessage());
            }

            String msg = lastErr != null ? lastErr.getMessage() : "No playable direct stream";
            call.reject("DirectMusic getAudioStream failed: " + msg, lastErr);
        });
    }

    private JSObject requestPlayerForClient(String clientType, String videoId) throws Exception {
        JSONObject client = new JSONObject();
        JSONObject headers = new JSONObject().put("Content-Type", "application/json; charset=UTF-8");

        if ("ANDROID_VR".equals(clientType)) {
            client
                .put("clientName", "ANDROID_VR")
                .put("clientVersion", ANDROID_VR_VERSION)
                .put("deviceMake", "Oculus")
                .put("deviceModel", "Quest 3")
                .put("osName", "Android")
                .put("osVersion", "12L")
                .put("androidSdkVersion", 32)
                .put("hl", "es")
                .put("gl", "US");
            headers
                .put("User-Agent", ANDROID_VR_UA)
                .put("X-Youtube-Client-Name", "28")
                .put("X-Youtube-Client-Version", ANDROID_VR_VERSION);
        } else {
            client
                .put("clientName", "IOS")
                .put("clientVersion", IOS_VERSION)
                .put("deviceMake", "Apple")
                .put("deviceModel", "iPhone16,2")
                .put("osName", "iPhone")
                .put("osVersion", "18.3.2.22D82")
                .put("hl", "es")
                .put("gl", "US");
            headers
                .put("User-Agent", IOS_UA)
                .put("X-Youtube-Client-Name", "5")
                .put("X-Youtube-Client-Version", IOS_VERSION);
        }

        String vData = cachedVisitorData;
        if (vData != null && !vData.isEmpty()) {
            client.put("visitorData", vData);
            headers.put("X-Goog-Visitor-Id", vData);
        }

        JSONObject body = new JSONObject()
            .put("context", new JSONObject().put("client", client))
            .put("videoId", videoId)
            .put("contentCheckOk", true)
            .put("racyCheckOk", true);

        int connTimeout = "ANDROID_VR".equals(clientType) ? 2500 : 2800;
        int readTimeout = "ANDROID_VR".equals(clientType) ? 2800 : 3500;
        JSONObject resp = postJson(INNERTUBE_PLAYER_URL, body, headers, connTimeout, readTimeout);
        updateVisitorData(resp);

        JSONObject playability = resp.optJSONObject("playabilityStatus");
        String status = playability != null ? playability.optString("status", "") : "";
        if (!"OK".equalsIgnoreCase(status)) {
            String reason = playability != null ? playability.optString("reason", status) : status;
            throw new IllegalStateException(clientType + " status=" + status + " reason=" + reason);
        }

        JSONObject streamingData = resp.optJSONObject("streamingData");
        if (streamingData == null) {
            throw new IllegalStateException(clientType + " missing streamingData");
        }

        List<AudioCandidate> candidates = collectAudioCandidates(streamingData);
        if (candidates.isEmpty()) {
            throw new IllegalStateException(clientType + " no direct audio formats");
        }

        int winningIdx = -1;
        String clientUa = "ANDROID_VR".equals(clientType) ? ANDROID_VR_UA : IOS_UA;
        for (int i = 0; i < Math.min(candidates.size(), 3); i++) {
            if (probeDirectAudioUrl(candidates.get(i).url, clientUa)) {
                winningIdx = i;
                break;
            }
        }
        if (winningIdx < 0) {
            throw new IllegalStateException(clientType + " stream candidates rejected probe");
        }

        AudioCandidate winner = candidates.get(winningIdx);
        String proxiedPrimary = localProxy.registerStream(winner.url, clientUa, winner.mimeType, winner.contentLength);
        String finalPrimaryUrl = (proxiedPrimary != null && !proxiedPrimary.isEmpty()) ? proxiedPrimary : winner.url;

        JSArray altUrls = new JSArray();
        for (int i = winningIdx + 1; i < candidates.size(); i++) {
            AudioCandidate alt = candidates.get(i);
            String altProxied = localProxy.registerStream(alt.url, clientUa, alt.mimeType, alt.contentLength);
            if (altProxied != null && !altProxied.isEmpty()) {
                altUrls.put(altProxied);
            }
            altUrls.put(alt.url);
        }
        if (proxiedPrimary != null && !proxiedPrimary.isEmpty()) {
            altUrls.put(winner.url);
        }

        JSONObject details = resp.optJSONObject("videoDetails");
        int durationSec = 0;
        String title = "";
        String author = "";
        String rawThumb = "";
        if (details != null) {
            durationSec = parseIntSafe(details.optString("lengthSeconds", "0"));
            title = details.optString("title", "").trim();
            author = details.optString("author", "").trim();
            JSONObject thumbObj = details.optJSONObject("thumbnail");
            if (thumbObj != null) {
                rawThumb = pickBestThumbnail(thumbObj.optJSONArray("thumbnails"));
            }
        }
        if (durationSec <= 0) {
            long approxMs = 0L;
            JSONArray adaptive = streamingData.optJSONArray("adaptiveFormats");
            if (adaptive != null && adaptive.length() > 0) {
                approxMs = parseLongSafe(adaptive.optJSONObject(0).optString("approxDurationMs", "0"));
            }
            if (approxMs > 0) durationSec = (int) Math.round(approxMs / 1000.0);
        }

        JSObject out = new JSObject();
        out.put("url", finalPrimaryUrl);
        out.put("altUrls", altUrls);
        out.put("duration", Math.max(0, durationSec));
        out.put("mimeType", winner.mimeType);
        out.put("client", clientType);
        out.put("source", "ytmusic");
        out.put("host", "ytmusic_direct:" + clientType);
        out.put("coverUrl", normalizeCoverUrl(rawThumb, videoId));
        if (!title.isEmpty()) out.put("title", title);
        if (!author.isEmpty()) out.put("artist", author);
        return out;
    }

    private List<AudioCandidate> collectAudioCandidates(JSONObject streamingData) {
        List<AudioCandidate> list = new ArrayList<>();
        Set<String> seenUrls = new LinkedHashSet<>();

        JSONArray adaptive = streamingData.optJSONArray("adaptiveFormats");
        if (adaptive != null) {
            for (int i = 0; i < adaptive.length(); i++) {
                JSONObject fmt = adaptive.optJSONObject(i);
                if (fmt == null) continue;
                String mime = fmt.optString("mimeType", "").toLowerCase(Locale.US);
                if (!mime.startsWith("audio/")) continue;
                String url = fmt.optString("url", "").trim();
                if (url.isEmpty() || !seenUrls.add(url)) continue;

                int itag = fmt.optInt("itag", 0);
                int bitrate = fmt.optInt("bitrate", 0);
                long contentLen = parseLongSafe(fmt.optString("contentLength", "0"));
                int rank = mime.contains("audio/mp4") || mime.contains("mp4a") ? 2 : (mime.contains("audio/webm") || mime.contains("opus") ? 1 : 0);
                list.add(new AudioCandidate(url, mime, itag, bitrate, rank, contentLen));
            }
        }

        if (list.isEmpty()) {
            JSONArray muxed = streamingData.optJSONArray("formats");
            if (muxed != null) {
                for (int i = 0; i < muxed.length(); i++) {
                    JSONObject fmt = muxed.optJSONObject(i);
                    if (fmt == null) continue;
                    String mime = fmt.optString("mimeType", "").toLowerCase(Locale.US);
                    String url = fmt.optString("url", "").trim();
                    if (url.isEmpty() || !seenUrls.add(url)) continue;
                    int itag = fmt.optInt("itag", 0);
                    int bitrate = fmt.optInt("bitrate", 0);
                    long contentLen = parseLongSafe(fmt.optString("contentLength", "0"));
                    int rank = mime.contains("mp4") ? 1 : 0;
                    list.add(new AudioCandidate(url, mime, itag, bitrate, rank, contentLen));
                }
            }
        }

        Collections.sort(list, new Comparator<AudioCandidate>() {
            private int itagPriority(int itag) {
                if (itag == 140) return 5;
                if (itag == 139) return 4;
                if (itag == 251) return 3;
                if (itag == 250) return 2;
                if (itag == 249) return 1;
                return 0;
            }

            @Override
            public int compare(AudioCandidate a, AudioCandidate b) {
                if (a.codecRank != b.codecRank) {
                    return Integer.compare(b.codecRank, a.codecRank);
                }
                int pa = itagPriority(a.itag);
                int pb = itagPriority(b.itag);
                if (pa != pb) {
                    return Integer.compare(pb, pa);
                }
                return Integer.compare(b.bitrate, a.bitrate);
            }
        });

        return list;
    }

    private boolean probeDirectAudioUrl(String streamUrl, String ua) {
        if (streamUrl == null || streamUrl.isEmpty()) return false;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(streamUrl).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(1500);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Range", "bytes=0-1");
            conn.setRequestProperty("User-Agent", (ua != null && !ua.isEmpty()) ? ua : WEBVIEW_MOBILE_UA);
            int code = conn.getResponseCode();
            if (code >= 400) return false;
            String ct = conn.getContentType();
            if (ct != null) {
                String lower = ct.toLowerCase(Locale.US);
                if (lower.startsWith("text/") || lower.contains("html") || lower.contains("json")) {
                    return false;
                }
            }
            return true;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private JSArray parseSearchResults(JSONObject root, int limit) {
        JSArray out = new JSArray();
        if (root == null) return out;

        JSONArray sections = null;
        JSONObject contents = root.optJSONObject("contents");
        if (contents != null) {
            JSONObject tabbed = contents.optJSONObject("tabbedSearchResultsRenderer");
            if (tabbed != null) {
                JSONArray tabs = tabbed.optJSONArray("tabs");
                if (tabs != null && tabs.length() > 0) {
                    JSONObject tab0 = tabs.optJSONObject(0);
                    JSONObject tr = tab0 != null ? tab0.optJSONObject("tabRenderer") : null;
                    JSONObject tc = tr != null ? tr.optJSONObject("content") : null;
                    JSONObject sl = tc != null ? tc.optJSONObject("sectionListRenderer") : null;
                    if (sl != null) sections = sl.optJSONArray("contents");
                }
            }
            if (sections == null) {
                JSONObject sl = contents.optJSONObject("sectionListRenderer");
                if (sl != null) sections = sl.optJSONArray("contents");
            }
        }
        if (sections == null) return out;

        Set<String> seenIds = new LinkedHashSet<>();
        for (int sIdx = 0; sIdx < sections.length() && out.length() < limit; sIdx++) {
            JSONObject sec = sections.optJSONObject(sIdx);
            if (sec == null) continue;

            JSONObject shelf = sec.optJSONObject("musicShelfRenderer");
            if (shelf == null) continue;

            JSONArray items = shelf.optJSONArray("contents");
            if (items == null) continue;

            for (int i = 0; i < items.length() && out.length() < limit; i++) {
                JSONObject itemWrap = items.optJSONObject(i);
                JSONObject r = itemWrap != null ? itemWrap.optJSONObject("musicResponsiveListItemRenderer") : null;
                if (r == null) continue;

                JSObject parsed = parseResponsiveTrack(r);
                if (parsed == null) continue;
                String vid = parsed.optString("videoId", "");
                if (vid.isEmpty() || !seenIds.add(vid)) continue;
                out.put(parsed);
            }
        }
        return out;
    }

    private JSObject parseResponsiveTrack(JSONObject r) {
        String rawThumb = "";
        JSONObject thumbOuter = r.optJSONObject("thumbnail");
        if (thumbOuter != null) {
            JSONObject musicThumb = thumbOuter.optJSONObject("musicThumbnailRenderer");
            JSONObject thumbInner = musicThumb != null ? musicThumb.optJSONObject("thumbnail") : null;
            if (thumbInner != null) {
                rawThumb = pickBestThumbnail(thumbInner.optJSONArray("thumbnails"));
            }
        }

        String videoId = extractVideoId(r, rawThumb);
        if (videoId.isEmpty()) return null;

        JSONArray flexCols = r.optJSONArray("flexColumns");
        if (flexCols == null || flexCols.length() == 0) return null;

        String title = extractFlexColumnText(flexCols.optJSONObject(0)).trim();
        if (title.isEmpty()) return null;

        String artist = "";
        String album = "";
        int durationSec = 0;

        if (flexCols.length() > 1) {
            JSONArray runs = extractFlexColumnRuns(flexCols.optJSONObject(1));
            if (runs != null) {
                List<RunGroup> groups = splitRunsIntoGroups(runs);
                List<RunGroup> nonTypeGroups = new ArrayList<>();
                for (RunGroup g : groups) {
                    String txt = g.text.trim();
                    if (txt.isEmpty()) continue;
                    if (!g.hasBrowseEndpoint && isMediaTypeLabel(txt)) continue;

                    if (DURATION_PATTERN.matcher(txt).matches()) {
                        durationSec = parseDurationText(txt);
                        continue;
                    }
                    if ("MUSIC_PAGE_TYPE_ARTIST".equals(g.pageType)) {
                        if (artist.isEmpty()) artist = txt;
                        else artist += ", " + txt;
                        continue;
                    }
                    if ("MUSIC_PAGE_TYPE_ALBUM".equals(g.pageType)) {
                        if (album.isEmpty()) album = txt;
                        continue;
                    }
                    nonTypeGroups.add(g);
                }

                for (RunGroup g : nonTypeGroups) {
                    if (artist.isEmpty()) {
                        artist = g.text.trim();
                    } else if (album.isEmpty() && !g.text.trim().equalsIgnoreCase(artist)) {
                        // Evitar confundir conteos de reproducciones ("1.2 M de reproducciones") con album
                        if (!looksLikePlayCount(g.text)) {
                            album = g.text.trim();
                        }
                    }
                }
            }
        }

        if (album.isEmpty() && flexCols.length() > 2) {
            String col2 = extractFlexColumnText(flexCols.optJSONObject(2)).trim();
            if (!col2.isEmpty() && !looksLikePlayCount(col2) && !col2.equalsIgnoreCase(artist)) {
                album = col2;
            }
        }

        if (durationSec <= 0) {
            JSONArray fixedCols = r.optJSONArray("fixedColumns");
            if (fixedCols != null && fixedCols.length() > 0) {
                JSONObject fc0 = fixedCols.optJSONObject(0);
                JSONObject fcr = fc0 != null ? fc0.optJSONObject("musicResponsiveListItemFixedColumnRenderer") : null;
                JSONObject txtObj = fcr != null ? fcr.optJSONObject("text") : null;
                String fixedTxt = joinRunsText(txtObj != null ? txtObj.optJSONArray("runs") : null).trim();
                if (DURATION_PATTERN.matcher(fixedTxt).matches()) {
                    durationSec = parseDurationText(fixedTxt);
                }
            }
        }

        if (artist.isEmpty()) artist = "Artista";

        JSObject row = new JSObject();
        row.put("videoId", videoId);
        row.put("title", title);
        row.put("artist", artist);
        row.put("album", album);
        row.put("durationSeconds", Math.max(0, durationSec));
        row.put("coverUrl", normalizeCoverUrl(rawThumb, videoId));
        return row;
    }

    private static final class RunGroup {
        final String text;
        final String pageType;
        final boolean hasBrowseEndpoint;

        RunGroup(String text, String pageType, boolean hasBrowseEndpoint) {
            this.text = text;
            this.pageType = pageType;
            this.hasBrowseEndpoint = hasBrowseEndpoint;
        }
    }

    private List<RunGroup> splitRunsIntoGroups(JSONArray runs) {
        List<RunGroup> groups = new ArrayList<>();
        StringBuilder sb = new StringBuilder();
        String currentPageType = "";
        boolean hasBrowse = false;

        for (int i = 0; i < runs.length(); i++) {
            JSONObject run = runs.optJSONObject(i);
            if (run == null) continue;
            String text = run.optString("text", "");
            String trimmed = text.trim();
            if ("•".equals(trimmed) || "·".equals(trimmed) || "|".equals(trimmed)) {
                if (sb.length() > 0) {
                    groups.add(new RunGroup(sb.toString().trim(), currentPageType, hasBrowse));
                    sb.setLength(0);
                    currentPageType = "";
                    hasBrowse = false;
                }
                continue;
            }
            sb.append(text);
            JSONObject nav = run.optJSONObject("navigationEndpoint");
            JSONObject browse = nav != null ? nav.optJSONObject("browseEndpoint") : null;
            if (browse != null) {
                hasBrowse = true;
                String pt = extractPageType(browse);
                if (!pt.isEmpty() && currentPageType.isEmpty()) {
                    currentPageType = pt;
                }
            }
        }
        if (sb.length() > 0) {
            groups.add(new RunGroup(sb.toString().trim(), currentPageType, hasBrowse));
        }
        return groups;
    }

    private String extractPageType(JSONObject browseEndpoint) {
        if (browseEndpoint == null) return "";
        JSONObject configs = browseEndpoint.optJSONObject("browseEndpointContextSupportedConfigs");
        JSONObject musicCfg = configs != null ? configs.optJSONObject("browseEndpointContextMusicConfig") : null;
        return musicCfg != null ? musicCfg.optString("pageType", "") : "";
    }

    private boolean isMediaTypeLabel(String text) {
        String low = text.toLowerCase(Locale.US).trim();
        return "song".equals(low) || "canción".equals(low) || "cancion".equals(low) || "video".equals(low) || "vídeo".equals(low);
    }

    private boolean looksLikePlayCount(String text) {
        String low = text.toLowerCase(Locale.US);
        return low.contains("play") || low.contains("reproduc") || low.contains("view") || low.contains("vista");
    }

    private String extractVideoId(JSONObject r, String rawThumb) {
        JSONObject plData = r.optJSONObject("playlistItemData");
        String vid = plData != null ? plData.optString("videoId", "").trim() : "";
        if (isValidVideoId(vid)) return vid;

        JSONObject overlay = r.optJSONObject("overlay");
        if (overlay != null) {
            JSONObject thumbOverlay = overlay.optJSONObject("musicItemThumbnailOverlayRenderer");
            JSONObject content = thumbOverlay != null ? thumbOverlay.optJSONObject("content") : null;
            JSONObject playBtn = content != null ? content.optJSONObject("musicPlayButtonRenderer") : null;
            JSONObject playNav = playBtn != null ? playBtn.optJSONObject("playNavigationEndpoint") : null;
            JSONObject watch = playNav != null ? playNav.optJSONObject("watchEndpoint") : null;
            vid = watch != null ? watch.optString("videoId", "").trim() : "";
            if (isValidVideoId(vid)) return vid;
        }

        JSONArray flexCols = r.optJSONArray("flexColumns");
        if (flexCols != null && flexCols.length() > 0) {
            JSONArray runs = extractFlexColumnRuns(flexCols.optJSONObject(0));
            if (runs != null) {
                for (int i = 0; i < runs.length(); i++) {
                    JSONObject run = runs.optJSONObject(i);
                    JSONObject nav = run != null ? run.optJSONObject("navigationEndpoint") : null;
                    JSONObject watch = nav != null ? nav.optJSONObject("watchEndpoint") : null;
                    vid = watch != null ? watch.optString("videoId", "").trim() : "";
                    if (isValidVideoId(vid)) return vid;
                }
            }
        }

        JSONObject menu = r.optJSONObject("menu");
        JSONObject mr = menu != null ? menu.optJSONObject("menuRenderer") : null;
        JSONArray mItems = mr != null ? mr.optJSONArray("items") : null;
        if (mItems != null) {
            for (int i = 0; i < mItems.length(); i++) {
                JSONObject mi = mItems.optJSONObject(i);
                JSONObject mni = mi != null ? mi.optJSONObject("menuNavigationItemRenderer") : null;
                JSONObject nav = mni != null ? mni.optJSONObject("navigationEndpoint") : null;
                JSONObject watch = nav != null ? nav.optJSONObject("watchEndpoint") : null;
                vid = watch != null ? watch.optString("videoId", "").trim() : "";
                if (isValidVideoId(vid)) return vid;
            }
        }

        if (rawThumb != null && !rawThumb.isEmpty()) {
            Matcher m = YT_THUMB_VID_PATTERN.matcher(rawThumb);
            if (m.find()) {
                vid = m.group(1);
                if (isValidVideoId(vid)) return vid;
            }
        }
        return "";
    }

    private boolean isValidVideoId(String vid) {
        return vid != null && vid.length() == 11;
    }

    private JSONArray extractFlexColumnRuns(JSONObject flexColObj) {
        if (flexColObj == null) return null;
        JSONObject renderer = flexColObj.optJSONObject("musicResponsiveListItemFlexColumnRenderer");
        JSONObject txt = renderer != null ? renderer.optJSONObject("text") : null;
        return txt != null ? txt.optJSONArray("runs") : null;
    }

    private String extractFlexColumnText(JSONObject flexColObj) {
        return joinRunsText(extractFlexColumnRuns(flexColObj));
    }

    private String joinRunsText(JSONArray runs) {
        if (runs == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < runs.length(); i++) {
            JSONObject r = runs.optJSONObject(i);
            if (r != null) sb.append(r.optString("text", ""));
        }
        return sb.toString();
    }

    private String pickBestThumbnail(JSONArray thumbs) {
        if (thumbs == null || thumbs.length() == 0) return "";
        String bestUrl = "";
        int bestWidth = -1;
        for (int i = 0; i < thumbs.length(); i++) {
            JSONObject t = thumbs.optJSONObject(i);
            if (t == null) continue;
            String u = t.optString("url", "").trim();
            int w = t.optInt("width", 0);
            if (!u.isEmpty() && w >= bestWidth) {
                bestWidth = w;
                bestUrl = u;
            }
        }
        return bestUrl;
    }

    private String normalizeCoverUrl(String rawUrl, String videoId) {
        String clean = rawUrl != null ? rawUrl.trim() : "";
        if (!clean.isEmpty()) {
            if (clean.startsWith("//")) clean = "https:" + clean;
            if (clean.contains("lh3.googleusercontent.com") || clean.contains("yt3.ggpht.com")) {
                Matcher m = GOOGLE_SIZE_PATTERN.matcher(clean);
                if (m.find()) {
                    clean = m.replaceFirst("=w544-h544-l90-rj");
                }
                return clean;
            }
            if (clean.contains("i.ytimg.com/vi/")) {
                return clean
                    .replace("/default.jpg", "/hqdefault.jpg")
                    .replace("/mqdefault.jpg", "/hqdefault.jpg");
            }
            return clean;
        }
        if (videoId != null && !videoId.isEmpty()) {
            return "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg";
        }
        return "";
    }

    private int parseDurationText(String text) {
        if (text == null || text.isEmpty()) return 0;
        String[] parts = text.trim().split(":");
        try {
            if (parts.length == 2) {
                return Integer.parseInt(parts[0]) * 60 + Integer.parseInt(parts[1]);
            }
            if (parts.length == 3) {
                return Integer.parseInt(parts[0]) * 3600 + Integer.parseInt(parts[1]) * 60 + Integer.parseInt(parts[2]);
            }
        } catch (Exception ignored) {}
        return 0;
    }

    private int parseIntSafe(String s) {
        try {
            return Integer.parseInt(s.trim());
        } catch (Exception ignored) {
            return 0;
        }
    }

    private long parseLongSafe(String s) {
        try {
            return Long.parseLong(s.trim());
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private void updateVisitorData(JSONObject root) {
        if (root == null) return;
        JSONObject ctx = root.optJSONObject("responseContext");
        String vd = ctx != null ? ctx.optString("visitorData", "").trim() : "";
        if (!vd.isEmpty()) {
            cachedVisitorData = vd;
        }
    }

    private JSONObject postJson(String targetUrl, JSONObject body, JSONObject headers, int connectMs, int readMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(targetUrl).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(connectMs);
            conn.setReadTimeout(readMs);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            if (headers != null) {
                JSONArray names = headers.names();
                if (names != null) {
                    for (int i = 0; i < names.length(); i++) {
                        String key = names.optString(i, "");
                        if (!key.isEmpty()) {
                            conn.setRequestProperty(key, headers.optString(key, ""));
                        }
                    }
                }
            }
            byte[] outBytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(outBytes);
            }
            int code = conn.getResponseCode();
            InputStream stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            StringBuilder respSb = new StringBuilder();
            if (stream != null) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        respSb.append(line);
                    }
                }
            }
            if (code >= 400) {
                throw new IllegalStateException("HTTP " + code + ": " + respSb.substring(0, Math.min(200, respSb.length())));
            }
            return new JSONObject(respSb.toString());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
