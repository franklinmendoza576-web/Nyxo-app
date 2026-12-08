package com.nyxo.musicplayer;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "NyxoMedia",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class NyxoMediaPlugin extends Plugin {

    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static volatile NyxoMediaPlugin activeInstance;

    @Override
    public void load() {
        super.load();
        activeInstance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    public static void dispatchMediaEvent(String action, Double positionSec) {
        NyxoMediaPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject payload = new JSObject();
        payload.put("action", action);
        if (positionSec != null) {
            payload.put("position", positionSec);
        }
        MAIN_HANDLER.post(() -> {
            try {
                WebView wv = plugin.getBridge() != null ? plugin.getBridge().getWebView() : null;
                if (wv != null) {
                    wv.resumeTimers();
                }
            } catch (Exception ignored) {}
            plugin.notifyListeners("mediaAction", payload);
        });
    }

    public static void dispatchPlayerEvent(
        String type,
        String requestId,
        double positionSec,
        double durationSec,
        int statusCode,
        String reason
    ) {
        NyxoMediaPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject payload = new JSObject();
        payload.put("type", type);
        if (requestId != null) payload.put("requestId", requestId);
        if (Double.isFinite(positionSec) && positionSec >= 0.0) payload.put("position", positionSec);
        if (Double.isFinite(durationSec) && durationSec > 0.0) payload.put("duration", durationSec);
        if (statusCode > 0) payload.put("statusCode", statusCode);
        if (reason != null && !reason.isEmpty()) payload.put("reason", reason);

        MAIN_HANDLER.post(() -> {
            try {
                WebView wv = plugin.getBridge() != null ? plugin.getBridge().getWebView() : null;
                if (wv != null) {
                    wv.resumeTimers();
                }
            } catch (Exception ignored) {}
            plugin.notifyListeners("playerEvent", payload);
        });
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        Context ctx = getContext();
        if (ActivityCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationsPermsCallback");
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        PermissionState state = getPermissionState("notifications");
        boolean granted = (state == PermissionState.GRANTED);
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        ret.put("state", state != null ? state.toString() : "denied");
        call.resolve(ret);
    }

    private static double safeDurationSec(double v) {
        if (!Double.isFinite(v) || v <= 0.0 || v > 43200.0) return 0.0;
        return v;
    }

    private static double safePositionSec(double v) {
        if (!Double.isFinite(v) || v < 0.0 || v > 43200.0) return 0.0;
        return v;
    }

    @PluginMethod
    public void loadAndPlay(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Missing stream url");
            return;
        }
        String userAgent = call.getString("userAgent", "");
        String requestId = call.getString("requestId", "");
        boolean autoPlay = Boolean.TRUE.equals(call.getBoolean("autoPlay", true));

        NyxoMediaService.PlaybackSnapshot snap = new NyxoMediaService.PlaybackSnapshot();
        snap.mediaId = call.getString("mediaId", "");
        snap.title = call.getString("title", "VynCloud");
        snap.artist = call.getString("artist", "Offline & Online");
        snap.album = call.getString("album", "VynCloud");
        snap.artworkUrl = call.getString("artworkUrl", "");
        snap.durationSec = safeDurationSec(call.getDouble("duration", 0.0));
        snap.positionSec = 0.0;
        snap.isLive = Boolean.TRUE.equals(call.getBoolean("isLive", false));
        snap.hasTrack = true;
        snap.playbackState = autoPlay ? "buffering" : "paused";
        snap.isPlaying = false;

        NyxoMediaService.PendingLoad pending = new NyxoMediaService.PendingLoad(
            url.trim(),
            userAgent != null ? userAgent.trim() : "",
            requestId != null ? requestId : "",
            autoPlay,
            snap
        );
        NyxoMediaService.updateSnapshot(snap);
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null && (!autoPlay || NyxoMediaService.isInForeground())) {
            service.loadAndPlayFromPlugin(pending);
        } else {
            NyxoMediaService.setPendingLoad(pending);
            startServiceActionSafe(NyxoMediaService.ACTION_LOAD_AND_PLAY);
        }

        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void play(PluginCall call) {
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.playFromPlugin();
        } else {
            startServiceActionSafe(NyxoMediaService.ACTION_PLAY);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void pause(PluginCall call) {
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.pauseFromPlugin();
        } else {
            startServiceActionSafe(NyxoMediaService.ACTION_PAUSE);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        long ms = Math.max(0L, Math.round(call.getDouble("ms", 0.0)));
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.seekToFromPlugin(ms);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        float vol = (float) Math.max(0.0, Math.min(1.0, call.getDouble("volume", 1.0)));
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.setVolumeFromPlugin(vol);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void updatePlaybackState(PluginCall call) {
        NyxoMediaService.PlaybackSnapshot snap = new NyxoMediaService.PlaybackSnapshot();
        snap.mediaId = call.getString("mediaId", "");
        snap.title = call.getString("title", "VynCloud");
        snap.artist = call.getString("artist", "Offline & Online");
        snap.album = call.getString("album", "VynCloud");
        snap.artworkUrl = call.getString("artworkUrl", "");
        snap.durationSec = safeDurationSec(call.getDouble("duration", 0.0));
        snap.positionSec = safePositionSec(call.getDouble("position", 0.0));
        snap.isLive = Boolean.TRUE.equals(call.getBoolean("isLive", false));
        snap.hasTrack = Boolean.TRUE.equals(call.getBoolean("hasTrack", true));

        boolean rawIsPlaying = Boolean.TRUE.equals(call.getBoolean("isPlaying", false));
        String reqState = call.getString("playbackState", "");
        if (reqState == null || reqState.trim().isEmpty()) {
            reqState = snap.hasTrack ? (rawIsPlaying ? "playing" : "paused") : "stopped";
        } else {
            reqState = reqState.trim().toLowerCase();
        }
        snap.playbackState = reqState;
        snap.isPlaying = "playing".equals(reqState);

        boolean activeOrBuffering = "playing".equals(reqState) || "buffering".equals(reqState);
        NyxoMediaService.updateSnapshot(snap);
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null && (!activeOrBuffering || NyxoMediaService.isInForeground())) {
            service.updateStateFromPlugin(snap);
        } else if (activeOrBuffering) {
            // Requisito While-In-Use Android 14-17: iniciar/promover FGS de inmediato mientras la UI esta en primer plano
            startServiceActionSafe(NyxoMediaService.ACTION_SYNC);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void updatePosition(PluginCall call) {
        String mediaId = call.getString("mediaId", "");
        double position = safePositionSec(call.getDouble("position", 0.0));
        double duration = safeDurationSec(call.getDouble("duration", 0.0));
        boolean isPlaying = Boolean.TRUE.equals(call.getBoolean("isPlaying", false));
        String playbackState = call.getString("playbackState", "");

        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.updatePositionFromPlugin(mediaId, position, duration, isPlaying, playbackState);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        NyxoMediaService.setPendingLoad(null);
        Context ctx = getContext();
        try {
            Intent stopIntent = new Intent(ctx, NyxoMediaService.class);
            stopIntent.setAction(NyxoMediaService.ACTION_STOP);
            ctx.startService(stopIntent);
        } catch (Throwable ignored) {}
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private void startServiceActionSafe(String action) {
        Context ctx = getContext();
        Intent intent = new Intent(ctx, NyxoMediaService.class);
        intent.setAction(action);
        try {
            ContextCompat.startForegroundService(ctx, intent);
        } catch (Throwable ignored) {}
    }
}
