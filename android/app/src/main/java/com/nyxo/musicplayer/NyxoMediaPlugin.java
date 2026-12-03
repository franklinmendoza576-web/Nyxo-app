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

    public static void dispatchDuckEvent(boolean isDucking) {
        NyxoMediaPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject payload = new JSObject();
        payload.put("action", "duck");
        payload.put("isDucking", isDucking);
        MAIN_HANDLER.post(() -> plugin.notifyListeners("mediaAction", payload));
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

    @PluginMethod
    public void updatePlaybackState(PluginCall call) {
        NyxoMediaService.PlaybackSnapshot snap = new NyxoMediaService.PlaybackSnapshot();
        snap.mediaId = call.getString("mediaId", "");
        snap.title = call.getString("title", "Nyxo");
        snap.artist = call.getString("artist", "Offline & Online");
        snap.album = call.getString("album", "Nyxo");
        snap.artworkUrl = call.getString("artworkUrl", "");
        snap.durationSec = call.getDouble("duration", 0.0);
        snap.positionSec = call.getDouble("position", 0.0);
        snap.isPlaying = Boolean.TRUE.equals(call.getBoolean("isPlaying", false));
        snap.isLive = Boolean.TRUE.equals(call.getBoolean("isLive", false));
        snap.hasTrack = Boolean.TRUE.equals(call.getBoolean("hasTrack", true));

        NyxoMediaService.updateSnapshot(snap);
        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.updateStateFromPlugin(snap);
        } else if (snap.isPlaying) {
            startMediaServiceSafe();
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void updatePosition(PluginCall call) {
        String mediaId = call.getString("mediaId", "");
        double position = call.getDouble("position", 0.0);
        double duration = call.getDouble("duration", 0.0);
        boolean isPlaying = Boolean.TRUE.equals(call.getBoolean("isPlaying", false));

        NyxoMediaService service = NyxoMediaService.getInstance();
        if (service != null) {
            service.updatePositionFromPlugin(mediaId, position, duration, isPlaying);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context ctx = getContext();
        try {
            Intent stopIntent = new Intent(ctx, NyxoMediaService.class);
            stopIntent.setAction(NyxoMediaService.ACTION_STOP);
            ctx.startService(stopIntent);
        } catch (Exception ignored) {}
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private void startMediaServiceSafe() {
        Context ctx = getContext();
        Intent intent = new Intent(ctx, NyxoMediaService.class);
        intent.setAction(NyxoMediaService.ACTION_SYNC);
        try {
            ContextCompat.startForegroundService(ctx, intent);
        } catch (Exception ignored) {}
    }
}
