package com.nyxo.musicplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Base64;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.media.AudioAttributesCompat;
import androidx.media.AudioFocusRequestCompat;
import androidx.media.AudioManagerCompat;
import androidx.media.session.MediaButtonReceiver;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class NyxoMediaService extends Service {

    public static final String CHANNEL_ID = "nyxo_media_playback";
    public static final int NOTIFICATION_ID = 7401;

    public static final String ACTION_SYNC = "com.nyxo.musicplayer.action.SYNC";
    public static final String ACTION_PLAY = "com.nyxo.musicplayer.action.PLAY";
    public static final String ACTION_PAUSE = "com.nyxo.musicplayer.action.PAUSE";
    public static final String ACTION_NEXT = "com.nyxo.musicplayer.action.NEXT";
    public static final String ACTION_PREV = "com.nyxo.musicplayer.action.PREV";
    public static final String ACTION_STOP = "com.nyxo.musicplayer.action.STOP";

    private static final String MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    public static final class PlaybackSnapshot {
        public String title = "Nyxo";
        public String artist = "Offline & Online";
        public String album = "Nyxo";
        public String artworkUrl = "";
        public double durationSec = 0;
        public double positionSec = 0;
        public boolean isPlaying = false;
        public boolean isLive = false;
        public boolean hasTrack = false;
    }

    private static volatile NyxoMediaService activeService;
    private static volatile PlaybackSnapshot latestSnapshot = new PlaybackSnapshot();

    public static NyxoMediaService getInstance() {
        return activeService;
    }

    public static void updateSnapshot(PlaybackSnapshot snap) {
        if (snap != null) {
            latestSnapshot = snap;
        }
    }

    public static PlaybackSnapshot getLatestSnapshot() {
        return latestSnapshot;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();

    private MediaSessionCompat mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequestCompat audioFocusRequest;
    private boolean hasAudioFocus = false;
    private boolean resumeOnFocusGain = false;
    private boolean duckedByFocus = false;
    private PowerManager.WakeLock wakeLock;
    private boolean isForeground = false;

    private String cachedArtworkUrl = "";
    private Bitmap cachedArtworkBitmap = null;
    private Bitmap defaultArtworkBitmap = null;

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent != null ? intent.getAction() : null)) {
                latestSnapshot.isPlaying = false;
                syncWakeLock(false);
                refreshMediaStateAndNotification();
                NyxoMediaPlugin.dispatchMediaEvent("pause", null);
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        activeService = this;
        createNotificationChannel();
        initMediaSession();
        initAudioFocus();
        initWakeLock();
        defaultArtworkBitmap = loadFallbackBitmap();

        ContextCompat.registerReceiver(
            this,
            noisyReceiver,
            new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_EXPORTED
        );
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_SYNC;

        if (Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            if (mediaSession != null) {
                MediaButtonReceiver.handleIntent(mediaSession, intent);
            }
            if (!isForeground && latestSnapshot.isPlaying) {
                promoteForeground();
            }
            return START_NOT_STICKY;
        }

        if (ACTION_PLAY.equals(action)) {
            requestMediaFocus();
            latestSnapshot.isPlaying = true;
            syncWakeLock(true);
            refreshMediaStateAndNotification();
            promoteForeground();
            NyxoMediaPlugin.dispatchMediaEvent("play", null);
            return START_STICKY;
        }

        if (ACTION_PAUSE.equals(action)) {
            resumeOnFocusGain = false;
            latestSnapshot.isPlaying = false;
            syncWakeLock(false);
            if (!isForeground) {
                promoteForeground();
            }
            refreshMediaStateAndNotification();
            detachForegroundKeepNotification();
            NyxoMediaPlugin.dispatchMediaEvent("pause", null);
            return START_NOT_STICKY;
        }

        if (ACTION_NEXT.equals(action)) {
            if (!isForeground && latestSnapshot.isPlaying) {
                promoteForeground();
            }
            NyxoMediaPlugin.dispatchMediaEvent("next", null);
            return START_STICKY;
        }

        if (ACTION_PREV.equals(action)) {
            if (!isForeground && latestSnapshot.isPlaying) {
                promoteForeground();
            }
            NyxoMediaPlugin.dispatchMediaEvent("previous", null);
            return START_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            stopAndClearService();
            return START_NOT_STICKY;
        }

        // ACTION_SYNC (disparado al iniciar reproduccion o actualizar estado desde JS)
        applyCurrentState(true);
        return latestSnapshot.isPlaying ? START_STICKY : START_NOT_STICKY;
    }

    public void updateStateFromPlugin(PlaybackSnapshot snap) {
        latestSnapshot = snap;
        mainHandler.post(() -> applyCurrentState(false));
    }

    public void updatePositionFromPlugin(double positionSec, double durationSec, boolean isPlaying) {
        PlaybackSnapshot snap = latestSnapshot;
        snap.positionSec = positionSec;
        if (durationSec > 0) snap.durationSec = durationSec;
        snap.isPlaying = isPlaying;
        mainHandler.post(() -> {
            updatePlaybackStateCompat();
            syncWakeLock(latestSnapshot.isPlaying);
        });
    }

    private void applyCurrentState(boolean fromStartCommand) {
        PlaybackSnapshot snap = latestSnapshot;
        if (snap.isPlaying) {
            boolean granted = requestMediaFocus();
            if (!granted) {
                snap.isPlaying = false;
                syncWakeLock(false);
                NyxoMediaPlugin.dispatchMediaEvent("pause", null);
            } else {
                syncWakeLock(true);
            }
        } else {
            syncWakeLock(false);
        }

        ensureArtworkAsync(snap.artworkUrl);
        refreshMediaStateAndNotification();

        if (snap.isPlaying) {
            promoteForeground();
        } else if (fromStartCommand && !isForeground) {
            // Cumplir contrato startForegroundService en Android 8+ antes de desacoplar
            promoteForeground();
            detachForegroundKeepNotification();
        } else if (isForeground) {
            detachForegroundKeepNotification();
        }
    }

    private void initMediaSession() {
        ComponentName mbr = new ComponentName(getApplicationContext(), MediaButtonReceiver.class);
        mediaSession = new MediaSessionCompat(this, "NyxoMediaSession", mbr, null);
        mediaSession.setFlags(
            MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS |
            MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS
        );

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent sessionActivity = PendingIntent.getActivity(this, 0, openIntent, pendingIntentFlags());
        mediaSession.setSessionActivity(sessionActivity);

        mediaSession.setCallback(
            new MediaSessionCompat.Callback() {
                @Override
                public void onPlay() {
                    requestMediaFocus();
                    latestSnapshot.isPlaying = true;
                    syncWakeLock(true);
                    refreshMediaStateAndNotification();
                    promoteForeground();
                    NyxoMediaPlugin.dispatchMediaEvent("play", null);
                }

                @Override
                public void onPause() {
                    resumeOnFocusGain = false;
                    latestSnapshot.isPlaying = false;
                    syncWakeLock(false);
                    refreshMediaStateAndNotification();
                    detachForegroundKeepNotification();
                    NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                }

                @Override
                public void onSkipToNext() {
                    NyxoMediaPlugin.dispatchMediaEvent("next", null);
                }

                @Override
                public void onSkipToPrevious() {
                    NyxoMediaPlugin.dispatchMediaEvent("previous", null);
                }

                @Override
                public void onSeekTo(long posMs) {
                    double sec = Math.max(0.0, posMs / 1000.0);
                    latestSnapshot.positionSec = sec;
                    updatePlaybackStateCompat();
                    NyxoMediaPlugin.dispatchMediaEvent("seek", sec);
                }

                @Override
                public void onStop() {
                    stopAndClearService();
                    NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                }
            }
        );
        mediaSession.setActive(true);
    }

    private void initAudioFocus() {
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        AudioAttributesCompat attrs = new AudioAttributesCompat.Builder()
            .setUsage(AudioAttributesCompat.USAGE_MEDIA)
            .setContentType(AudioAttributesCompat.CONTENT_TYPE_MUSIC)
            .build();
        audioFocusRequest = new AudioFocusRequestCompat.Builder(AudioManagerCompat.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener(this::handleAudioFocusChange, mainHandler)
            .build();
    }

    private boolean requestMediaFocus() {
        if (audioManager == null || audioFocusRequest == null) return true;
        if (hasAudioFocus) return true;
        int res = AudioManagerCompat.requestAudioFocus(audioManager, audioFocusRequest);
        hasAudioFocus = (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
        return hasAudioFocus;
    }

    private void abandonMediaFocus() {
        if (audioManager != null && audioFocusRequest != null && hasAudioFocus) {
            try {
                AudioManagerCompat.abandonAudioFocusRequest(audioManager, audioFocusRequest);
            } catch (Exception ignored) {}
        }
        hasAudioFocus = false;
        resumeOnFocusGain = false;
        duckedByFocus = false;
    }

    private void handleAudioFocusChange(int focusChange) {
        switch (focusChange) {
            case AudioManager.AUDIOFOCUS_LOSS:
                hasAudioFocus = false;
                resumeOnFocusGain = false;
                duckedByFocus = false;
                if (latestSnapshot.isPlaying) {
                    latestSnapshot.isPlaying = false;
                    syncWakeLock(false);
                    refreshMediaStateAndNotification();
                    detachForegroundKeepNotification();
                    NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                hasAudioFocus = false;
                if (latestSnapshot.isPlaying) {
                    resumeOnFocusGain = true;
                    latestSnapshot.isPlaying = false;
                    syncWakeLock(false);
                    refreshMediaStateAndNotification();
                    detachForegroundKeepNotification();
                    NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                duckedByFocus = true;
                NyxoMediaPlugin.dispatchDuckEvent(true);
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                hasAudioFocus = true;
                if (duckedByFocus) {
                    duckedByFocus = false;
                    NyxoMediaPlugin.dispatchDuckEvent(false);
                }
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    latestSnapshot.isPlaying = true;
                    syncWakeLock(true);
                    refreshMediaStateAndNotification();
                    promoteForeground();
                    NyxoMediaPlugin.dispatchMediaEvent("play", null);
                }
                break;
            default:
                break;
        }
    }

    private void initWakeLock() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nyxo::MediaPlaybackWakeLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    private void syncWakeLock(boolean hold) {
        if (wakeLock == null) return;
        try {
            if (hold) {
                // Re-adquirir con timeout generoso de seguridad mientras suene audio activo
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            } else if (wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {}
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Reproducción Nyxo",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Controles multimedia en segundo plano de Nyxo");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(channel);
        }
    }

    private void refreshMediaStateAndNotification() {
        updateMediaMetadataCompat();
        updatePlaybackStateCompat();
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && latestSnapshot.hasTrack) {
            try {
                nm.notify(NOTIFICATION_ID, buildMediaNotification());
            } catch (SecurityException ignored) {}
        }
    }

    private void updateMediaMetadataCompat() {
        if (mediaSession == null) return;
        PlaybackSnapshot snap = latestSnapshot;
        long durationMs = (snap.isLive || snap.durationSec <= 0) ? -1L : (long) (snap.durationSec * 1000.0);
        Bitmap art = getCurrentArtworkBitmap();

        MediaMetadataCompat.Builder meta = new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, safeStr(snap.title, "Nyxo"))
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, safeStr(snap.artist, "Offline & Online"))
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, safeStr(snap.album, "Nyxo"))
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs);
        if (art != null) {
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, art);
        }
        mediaSession.setMetadata(meta.build());
    }

    private void updatePlaybackStateCompat() {
        if (mediaSession == null) return;
        PlaybackSnapshot snap = latestSnapshot;
        int state = snap.isPlaying
            ? PlaybackStateCompat.STATE_PLAYING
            : (snap.hasTrack ? PlaybackStateCompat.STATE_PAUSED : PlaybackStateCompat.STATE_STOPPED);
        long posMs = Math.max(0L, (long) (snap.positionSec * 1000.0));
        float speed = snap.isPlaying ? 1.0f : 0.0f;
        long actions =
            PlaybackStateCompat.ACTION_PLAY |
            PlaybackStateCompat.ACTION_PAUSE |
            PlaybackStateCompat.ACTION_PLAY_PAUSE |
            PlaybackStateCompat.ACTION_SKIP_TO_NEXT |
            PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS |
            PlaybackStateCompat.ACTION_SEEK_TO |
            PlaybackStateCompat.ACTION_STOP;

        PlaybackStateCompat playbackState = new PlaybackStateCompat.Builder()
            .setActions(actions)
            .setState(state, posMs, speed, SystemClock.elapsedRealtime())
            .build();
        mediaSession.setPlaybackState(playbackState);
    }

    private Notification buildMediaNotification() {
        PlaybackSnapshot snap = latestSnapshot;

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent, pendingIntentFlags());

        PendingIntent prevIntent = serviceActionIntent(ACTION_PREV, 1);
        PendingIntent toggleIntent = serviceActionIntent(snap.isPlaying ? ACTION_PAUSE : ACTION_PLAY, 2);
        PendingIntent nextIntent = serviceActionIntent(ACTION_NEXT, 3);
        PendingIntent stopIntent = serviceActionIntent(ACTION_STOP, 4);

        Bitmap largeIcon = getCurrentArtworkBitmap();

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_nyxo_note)
            .setLargeIcon(largeIcon)
            .setContentTitle(safeStr(snap.title, "Nyxo"))
            .setContentText(safeStr(snap.artist, "Offline & Online"))
            .setSubText(safeStr(snap.album, "Nyxo"))
            .setContentIntent(contentIntent)
            .setDeleteIntent(stopIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(snap.isPlaying)
            .addAction(android.R.drawable.ic_media_previous, "Anterior", prevIntent)
            .addAction(
                snap.isPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                snap.isPlaying ? "Pausar" : "Reproducir",
                toggleIntent
            )
            .addAction(android.R.drawable.ic_media_next, "Siguiente", nextIntent);

        if (mediaSession != null) {
            builder.setStyle(
                new androidx.media.app.NotificationCompat.MediaStyle()
                    .setMediaSession(mediaSession.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2)
                    .setShowCancelButton(true)
                    .setCancelButtonIntent(stopIntent)
            );
        }
        return builder.build();
    }

    private void promoteForeground() {
        Notification notification = buildMediaNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            isForeground = true;
        } catch (Exception ignored) {}
    }

    private void detachForegroundKeepNotification() {
        if (!isForeground) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_DETACH);
            } else {
                stopForeground(false);
            }
        } catch (Exception ignored) {}
        isForeground = false;
    }

    private void stopAndClearService() {
        syncWakeLock(false);
        abandonMediaFocus();
        latestSnapshot.isPlaying = false;
        updatePlaybackStateCompat();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {}
        isForeground = false;
        stopSelf();
    }

    private PendingIntent serviceActionIntent(String action, int reqCode) {
        Intent i = new Intent(this, NyxoMediaService.class);
        i.setAction(action);
        return PendingIntent.getService(this, reqCode, i, pendingIntentFlags());
    }

    private int pendingIntentFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    private Bitmap getCurrentArtworkBitmap() {
        if (cachedArtworkBitmap != null && !cachedArtworkBitmap.isRecycled()) {
            return cachedArtworkBitmap;
        }
        return defaultArtworkBitmap;
    }

    private void ensureArtworkAsync(String rawUrl) {
        String url = rawUrl != null ? rawUrl.trim() : "";
        if (url.isEmpty() || url.startsWith("./")) {
            cachedArtworkUrl = "";
            cachedArtworkBitmap = null;
            return;
        }
        if (url.equals(cachedArtworkUrl) && cachedArtworkBitmap != null && !cachedArtworkBitmap.isRecycled()) {
            return;
        }
        cachedArtworkUrl = url;
        cachedArtworkBitmap = null;
        artworkExecutor.execute(() -> {
            Bitmap bmp = decodeArtworkUrl(url);
            mainHandler.post(() -> {
                if (!url.equals(latestSnapshot.artworkUrl)) return;
                if (bmp != null) {
                    cachedArtworkBitmap = bmp;
                    refreshMediaStateAndNotification();
                }
            });
        });
    }

    private Bitmap decodeArtworkUrl(String url) {
        try {
            if (url.startsWith("data:image")) {
                int comma = url.indexOf(',');
                if (comma > 0) {
                    byte[] decoded = Base64.decode(url.substring(comma + 1), Base64.DEFAULT);
                    return decodeSampledBytes(decoded, 512);
                }
                return null;
            }
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                return null;
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(3500);
            conn.setRequestProperty("User-Agent", MOBILE_UA);
            conn.connect();
            if (conn.getResponseCode() >= 400) {
                conn.disconnect();
                return null;
            }
            try (InputStream is = conn.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                int total = 0;
                while ((n = is.read(buf)) != -1) {
                    total += n;
                    if (total > 4 * 1024 * 1024) break;
                    bos.write(buf, 0, n);
                }
                return decodeSampledBytes(bos.toByteArray(), 512);
            } finally {
                conn.disconnect();
            }
        } catch (Exception ignored) {
            return null;
        }
    }

    private Bitmap decodeSampledBytes(byte[] bytes, int maxPx) {
        if (bytes == null || bytes.length == 0) return null;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        int sample = 1;
        while ((opts.outWidth / sample) > maxPx || (opts.outHeight / sample) > maxPx) {
            sample *= 2;
        }
        opts.inJustDecodeBounds = false;
        opts.inSampleSize = Math.max(1, sample);
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
    }

    private Bitmap loadFallbackBitmap() {
        try (InputStream is = getAssets().open("public/assets/nyxo_logo_glass.png")) {
            Bitmap bmp = BitmapFactory.decodeStream(is);
            if (bmp != null) return bmp;
        } catch (Exception ignored) {}
        return BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
    }

    private String safeStr(String v, String fallback) {
        return (v != null && !v.trim().isEmpty()) ? v.trim() : fallback;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        if (!latestSnapshot.isPlaying) {
            stopAndClearService();
        }
    }

    @Override
    public void onDestroy() {
        activeService = null;
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Exception ignored) {}
        syncWakeLock(false);
        abandonMediaFocus();
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception ignored) {}
        }
        artworkExecutor.shutdownNow();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
