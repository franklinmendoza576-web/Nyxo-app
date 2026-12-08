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
import android.util.LruCache;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.media.session.MediaButtonReceiver;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class NyxoMediaService extends Service {

    public static final String CHANNEL_ID = "nyxo_media_playback";
    public static final int NOTIFICATION_ID = 7401;
    private static final int MAX_ARTWORK_PX = 256;

    public static final String ACTION_SYNC = "com.nyxo.musicplayer.action.SYNC";
    public static final String ACTION_LOAD_AND_PLAY = "com.nyxo.musicplayer.action.LOAD_AND_PLAY";
    public static final String ACTION_PLAY = "com.nyxo.musicplayer.action.PLAY";
    public static final String ACTION_PAUSE = "com.nyxo.musicplayer.action.PAUSE";
    public static final String ACTION_NEXT = "com.nyxo.musicplayer.action.NEXT";
    public static final String ACTION_PREV = "com.nyxo.musicplayer.action.PREV";
    public static final String ACTION_STOP = "com.nyxo.musicplayer.action.STOP";

    private static final String MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    public static final class PlaybackSnapshot {
        public String mediaId = "";
        public String title = "VynCloud";
        public String artist = "Offline & Online";
        public String album = "VynCloud";
        public String artworkUrl = "";
        public double durationSec = 0;
        public double positionSec = 0;
        public boolean isPlaying = false;
        public String playbackState = "stopped";
        public boolean isLive = false;
        public boolean hasTrack = false;
    }

    public static final class PendingLoad {
        public final String url;
        public final String userAgent;
        public final String requestId;
        public final boolean autoPlay;
        public final PlaybackSnapshot snapshot;

        public PendingLoad(String url, String userAgent, String requestId, boolean autoPlay, PlaybackSnapshot snapshot) {
            this.url = url;
            this.userAgent = userAgent;
            this.requestId = requestId;
            this.autoPlay = autoPlay;
            this.snapshot = snapshot;
        }
    }

    private static volatile NyxoMediaService activeService;
    private static volatile PlaybackSnapshot latestSnapshot = new PlaybackSnapshot();
    private static volatile PendingLoad pendingLoad;

    public static NyxoMediaService getInstance() {
        return activeService;
    }

    public static boolean isInForeground() {
        NyxoMediaService svc = activeService;
        return svc != null && svc.isForeground;
    }

    public static void updateSnapshot(PlaybackSnapshot snap) {
        if (snap != null) {
            latestSnapshot = snap;
        }
    }

    public static void setPendingLoad(PendingLoad load) {
        pendingLoad = load;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();
    private final LruCache<String, Bitmap> artworkCache = new LruCache<>(16);
    private final java.util.Set<String> inFlightArtworkUrls =
        java.util.Collections.synchronizedSet(new java.util.HashSet<>());

    private MediaSessionCompat mediaSession;
    private PowerManager.WakeLock wakeLock;
    private ExoPlayer exoPlayer;
    private DefaultHttpDataSource.Factory httpDataSourceFactory;

    private volatile boolean isForeground = false;
    private volatile boolean isNativePlayerMode = false;
    private volatile boolean isApplyingPluginState = false;
    private volatile String activeStreamRequestId = "";

    private Bitmap defaultArtworkBitmap = null;

    private final Runnable progressTicker = new Runnable() {
        @Override
        public void run() {
            if (!isNativePlayerMode || exoPlayer == null) return;
            int st = exoPlayer.getPlaybackState();
            if (st == Player.STATE_READY || st == Player.STATE_BUFFERING) {
                syncSnapshotFromExo();
                updatePlaybackStateCompat();
                NyxoMediaPlugin.dispatchPlayerEvent(
                    "timeupdate",
                    activeStreamRequestId,
                    latestSnapshot.positionSec,
                    latestSnapshot.durationSec,
                    0,
                    null
                );
            }
            if (exoPlayer.isPlaying() || exoPlayer.getPlayWhenReady()) {
                mainHandler.postDelayed(this, 500);
            }
        }
    };

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent != null ? intent.getAction() : null)) {
                if (isNativePlayerMode && exoPlayer != null) {
                    exoPlayer.setPlayWhenReady(false);
                    exoPlayer.pause();
                } else if (isActivePlaybackState(latestSnapshot)) {
                    latestSnapshot.isPlaying = false;
                    latestSnapshot.playbackState = "paused";
                    syncWakeLock(false);
                    refreshMediaStateAndNotification();
                    detachForegroundKeepNotification();
                    NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                }
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        activeService = this;
        createNotificationChannel();
        initMediaSession();
        initWakeLock();
        defaultArtworkBitmap = loadFallbackBitmap();

        try {
            ContextCompat.registerReceiver(
                this,
                noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_EXPORTED
            );
        } catch (Throwable ignored) {}
    }

    private void ensureExoPlayer() {
        if (exoPlayer != null) return;
        httpDataSourceFactory = new DefaultHttpDataSource.Factory()
            .setUserAgent(MOBILE_UA)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(8000)
            .setReadTimeoutMs(12000);
        DefaultDataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, httpDataSourceFactory);

        AudioAttributes audioAttributes = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build();

        exoPlayer = new ExoPlayer.Builder(this)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(this).setDataSourceFactory(dataSourceFactory))
            .build();
        exoPlayer.setAudioAttributes(audioAttributes, true);
        exoPlayer.setHandleAudioBecomingNoisy(true);
        exoPlayer.setWakeMode(C.WAKE_MODE_NETWORK);

        exoPlayer.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (!isNativePlayerMode || exoPlayer == null) return;
                syncSnapshotFromExo();
                if (playbackState == Player.STATE_BUFFERING) {
                    if (exoPlayer.getPlayWhenReady()) {
                        latestSnapshot.playbackState = "buffering";
                        latestSnapshot.isPlaying = false;
                        syncWakeLock(true);
                        refreshMediaStateAndNotification();
                        promoteForeground();
                        NyxoMediaPlugin.dispatchPlayerEvent(
                            "buffering",
                            activeStreamRequestId,
                            latestSnapshot.positionSec,
                            latestSnapshot.durationSec,
                            0,
                            null
                        );
                    }
                } else if (playbackState == Player.STATE_READY) {
                    boolean active = exoPlayer.getPlayWhenReady() || exoPlayer.isPlaying();
                    latestSnapshot.playbackState = active ? "playing" : "paused";
                    latestSnapshot.isPlaying = active;
                    syncWakeLock(active);
                    refreshMediaStateAndNotification();
                    if (active) {
                        promoteForeground();
                        startProgressTicker();
                        NyxoMediaPlugin.dispatchPlayerEvent(
                            "playing",
                            activeStreamRequestId,
                            latestSnapshot.positionSec,
                            latestSnapshot.durationSec,
                            0,
                            null
                        );
                    } else {
                        stopProgressTicker();
                        detachForegroundKeepNotification();
                        NyxoMediaPlugin.dispatchPlayerEvent(
                            "paused",
                            activeStreamRequestId,
                            latestSnapshot.positionSec,
                            latestSnapshot.durationSec,
                            0,
                            null
                        );
                    }
                } else if (playbackState == Player.STATE_ENDED) {
                    stopProgressTicker();
                    latestSnapshot.playbackState = "paused";
                    latestSnapshot.isPlaying = false;
                    syncWakeLock(false);
                    refreshMediaStateAndNotification();
                    NyxoMediaPlugin.dispatchPlayerEvent(
                        "ended",
                        activeStreamRequestId,
                        latestSnapshot.positionSec,
                        latestSnapshot.durationSec,
                        0,
                        null
                    );
                }
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                if (!isNativePlayerMode || exoPlayer == null) return;
                int st = exoPlayer.getPlaybackState();
                if (st == Player.STATE_IDLE || st == Player.STATE_ENDED) return;
                syncSnapshotFromExo();
                if (!isPlaying && st == Player.STATE_BUFFERING && exoPlayer.getPlayWhenReady()) {
                    latestSnapshot.playbackState = "buffering";
                    latestSnapshot.isPlaying = false;
                    refreshMediaStateAndNotification();
                    NyxoMediaPlugin.dispatchPlayerEvent(
                        "buffering",
                        activeStreamRequestId,
                        latestSnapshot.positionSec,
                        latestSnapshot.durationSec,
                        0,
                        null
                    );
                    return;
                }
                latestSnapshot.isPlaying = isPlaying;
                latestSnapshot.playbackState = isPlaying ? "playing" : "paused";
                syncWakeLock(isPlaying);
                refreshMediaStateAndNotification();
                if (isPlaying) {
                    promoteForeground();
                    startProgressTicker();
                    NyxoMediaPlugin.dispatchPlayerEvent(
                        "playing",
                        activeStreamRequestId,
                        latestSnapshot.positionSec,
                        latestSnapshot.durationSec,
                        0,
                        null
                    );
                } else {
                    stopProgressTicker();
                    detachForegroundKeepNotification();
                    NyxoMediaPlugin.dispatchPlayerEvent(
                        "paused",
                        activeStreamRequestId,
                        latestSnapshot.positionSec,
                        latestSnapshot.durationSec,
                        0,
                        null
                    );
                }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                if (!isNativePlayerMode) return;
                stopProgressTicker();
                int statusCode = 0;
                String reason = "Error de reproduccion";
                Throwable cause = error.getCause();
                while (cause != null) {
                    if (cause instanceof HttpDataSource.InvalidResponseCodeException) {
                        statusCode = ((HttpDataSource.InvalidResponseCodeException) cause).responseCode;
                        reason = "Error " + statusCode;
                        break;
                    }
                    if (cause instanceof SocketTimeoutException) {
                        reason = "Timeout";
                        break;
                    }
                    cause = cause.getCause();
                }
                if (statusCode == 0 && "Error de reproduccion".equals(reason)) {
                    if (error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
                        error.errorCode == PlaybackException.ERROR_CODE_TIMEOUT) {
                        reason = "Timeout";
                    } else if (error.errorCode == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS) {
                        reason = "Error HTTP";
                    } else if (error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED) {
                        reason = "Sin conexion";
                    } else if (error.getMessage() != null && !error.getMessage().isEmpty()) {
                        reason = error.getMessage();
                    }
                }
                latestSnapshot.isPlaying = false;
                latestSnapshot.playbackState = "paused";
                syncWakeLock(false);
                refreshMediaStateAndNotification();
                NyxoMediaPlugin.dispatchPlayerEvent(
                    "error",
                    activeStreamRequestId,
                    latestSnapshot.positionSec,
                    latestSnapshot.durationSec,
                    statusCode,
                    reason
                );
            }
        });
    }

    private void syncSnapshotFromExo() {
        if (exoPlayer == null) return;
        long posMs = Math.max(0L, exoPlayer.getCurrentPosition());
        long durMs = exoPlayer.getDuration();
        latestSnapshot.positionSec = posMs / 1000.0;
        if (durMs != C.TIME_UNSET && durMs > 0L && durMs <= 43200_000L) {
            latestSnapshot.durationSec = durMs / 1000.0;
        }
    }

    private void startProgressTicker() {
        mainHandler.removeCallbacks(progressTicker);
        mainHandler.postDelayed(progressTicker, 500);
    }

    private void stopProgressTicker() {
        mainHandler.removeCallbacks(progressTicker);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_SYNC;

        if (Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            if (mediaSession != null) {
                MediaButtonReceiver.handleIntent(mediaSession, intent);
            }
            if (!isForeground && isActivePlaybackState(latestSnapshot)) {
                promoteForeground();
            }
            return START_NOT_STICKY;
        }

        if (ACTION_LOAD_AND_PLAY.equals(action)) {
            PendingLoad load = pendingLoad;
            pendingLoad = null;
            if (load != null) {
                executeLoadAndPlay(load);
            } else {
                applyCurrentState(true);
            }
            return START_STICKY;
        }

        if (ACTION_PLAY.equals(action)) {
            if (isNativePlayerMode && exoPlayer != null) {
                promoteForeground();
                playExoInternal();
            } else {
                latestSnapshot.isPlaying = true;
                latestSnapshot.playbackState = "buffering";
                syncWakeLock(true);
                refreshMediaStateAndNotification();
                promoteForeground();
                NyxoMediaPlugin.dispatchMediaEvent("play", null);
            }
            return START_STICKY;
        }

        if (ACTION_PAUSE.equals(action)) {
            if (isNativePlayerMode && exoPlayer != null) {
                pauseExoInternal();
            } else {
                latestSnapshot.isPlaying = false;
                latestSnapshot.playbackState = "paused";
                syncWakeLock(false);
                if (!isForeground) {
                    promoteForeground();
                }
                refreshMediaStateAndNotification();
                detachForegroundKeepNotification();
                NyxoMediaPlugin.dispatchMediaEvent("pause", null);
            }
            return START_NOT_STICKY;
        }

        if (ACTION_NEXT.equals(action)) {
            latestSnapshot.isPlaying = false;
            latestSnapshot.playbackState = "buffering";
            latestSnapshot.positionSec = 0.0;
            syncWakeLock(true);
            refreshMediaStateAndNotification();
            promoteForeground();
            NyxoMediaPlugin.dispatchMediaEvent("next", null);
            return START_STICKY;
        }

        if (ACTION_PREV.equals(action)) {
            latestSnapshot.isPlaying = false;
            latestSnapshot.playbackState = "buffering";
            latestSnapshot.positionSec = 0.0;
            syncWakeLock(true);
            refreshMediaStateAndNotification();
            promoteForeground();
            NyxoMediaPlugin.dispatchMediaEvent("previous", null);
            return START_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            stopAndClearService();
            return START_NOT_STICKY;
        }

        // ACTION_SYNC: solo actualiza notificacion y MediaSession sin rebotar callbacks a JS
        applyCurrentState(true);
        return isActivePlaybackState(latestSnapshot) ? START_STICKY : START_NOT_STICKY;
    }

    public void loadAndPlayFromPlugin(PendingLoad load) {
        if (load == null) return;
        mainHandler.post(() -> executeLoadAndPlay(load));
    }

    public void playFromPlugin() {
        mainHandler.post(() -> {
            if (isNativePlayerMode && exoPlayer != null) {
                promoteForeground();
                playExoInternal();
            }
        });
    }

    public void pauseFromPlugin() {
        mainHandler.post(() -> {
            if (isNativePlayerMode && exoPlayer != null) {
                pauseExoInternal();
            }
        });
    }

    public void seekToFromPlugin(long positionMs) {
        mainHandler.post(() -> {
            if (isNativePlayerMode && exoPlayer != null) {
                exoPlayer.seekTo(Math.max(0L, positionMs));
                syncSnapshotFromExo();
                updatePlaybackStateCompat();
            }
        });
    }

    public void setVolumeFromPlugin(float vol) {
        float clamped = Math.max(0.0f, Math.min(1.0f, vol));
        mainHandler.post(() -> {
            if (exoPlayer != null) {
                exoPlayer.setVolume(clamped);
            }
        });
    }

    private void executeLoadAndPlay(PendingLoad load) {
        isApplyingPluginState = true;
        try {
            ensureExoPlayer();
            stopProgressTicker();
            isNativePlayerMode = true;
            activeStreamRequestId = load.requestId;
            latestSnapshot = load.snapshot;

            exoPlayer.stop();
            exoPlayer.clearMediaItems();

            String ua = (load.userAgent != null && !load.userAgent.isEmpty()) ? load.userAgent : MOBILE_UA;
            httpDataSourceFactory.setUserAgent(ua);

            ensureArtworkAsync(load.snapshot.mediaId, load.snapshot.artworkUrl);
            refreshMediaStateAndNotification();

            if (load.autoPlay) {
                promoteForeground();
                syncWakeLock(true);
            } else if (!isForeground) {
                promoteForeground();
                detachForegroundKeepNotification();
            }

            exoPlayer.setMediaItem(MediaItem.fromUri(load.url));
            exoPlayer.setPlayWhenReady(load.autoPlay);
            exoPlayer.prepare();

            if (load.autoPlay) {
                NyxoMediaPlugin.dispatchPlayerEvent("buffering", activeStreamRequestId, 0.0, latestSnapshot.durationSec, 0, null);
            } else {
                NyxoMediaPlugin.dispatchPlayerEvent("paused", activeStreamRequestId, 0.0, latestSnapshot.durationSec, 0, null);
            }
        } finally {
            isApplyingPluginState = false;
        }
    }

    private void playExoInternal() {
        if (exoPlayer == null) return;
        if (exoPlayer.getPlaybackState() == Player.STATE_IDLE) {
            exoPlayer.prepare();
        }
        exoPlayer.setPlayWhenReady(true);
        exoPlayer.play();
        if (exoPlayer.getPlaybackState() == Player.STATE_BUFFERING) {
            latestSnapshot.playbackState = "buffering";
            latestSnapshot.isPlaying = false;
            refreshMediaStateAndNotification();
            NyxoMediaPlugin.dispatchPlayerEvent("buffering", activeStreamRequestId, latestSnapshot.positionSec, latestSnapshot.durationSec, 0, null);
        }
    }

    private void pauseExoInternal() {
        if (exoPlayer == null) return;
        stopProgressTicker();
        exoPlayer.setPlayWhenReady(false);
        exoPlayer.pause();
        syncSnapshotFromExo();
        latestSnapshot.isPlaying = false;
        latestSnapshot.playbackState = "paused";
        syncWakeLock(false);
        refreshMediaStateAndNotification();
        detachForegroundKeepNotification();
        NyxoMediaPlugin.dispatchPlayerEvent("paused", activeStreamRequestId, latestSnapshot.positionSec, latestSnapshot.durationSec, 0, null);
    }

    public void updateStateFromPlugin(PlaybackSnapshot snap) {
        latestSnapshot = snap;
        mainHandler.post(() -> {
            // Al cambiar a modo offline WebView (blob:), detener ExoPlayer nativo sin destruir el servicio
            if (isNativePlayerMode && exoPlayer != null) {
                isNativePlayerMode = false;
                activeStreamRequestId = "";
                stopProgressTicker();
                exoPlayer.setPlayWhenReady(false);
                exoPlayer.stop();
                exoPlayer.clearMediaItems();
            }
            applyCurrentState(false);
        });
    }

    public void updatePositionFromPlugin(
        String mediaId,
        double positionSec,
        double durationSec,
        boolean isPlaying,
        String playbackState
    ) {
        if (isNativePlayerMode) return;
        PlaybackSnapshot snap = latestSnapshot;
        if (mediaId != null && !mediaId.isEmpty() && !mediaId.equals(snap.mediaId)) {
            return;
        }
        boolean durationChanged =
            Double.isFinite(durationSec) &&
            durationSec > 0.0 &&
            durationSec <= 43200.0 &&
            Math.abs(durationSec - snap.durationSec) >= 1.0;
        if (Double.isFinite(positionSec) && positionSec >= 0.0 && positionSec <= 43200.0) {
            snap.positionSec = positionSec;
        }
        if (Double.isFinite(durationSec) && durationSec > 0.0 && durationSec <= 43200.0) {
            snap.durationSec = durationSec;
        }
        if (playbackState != null && !playbackState.trim().isEmpty()) {
            snap.playbackState = playbackState.trim().toLowerCase();
            snap.isPlaying = "playing".equals(snap.playbackState);
        } else if (!"buffering".equals(snap.playbackState)) {
            snap.isPlaying = isPlaying;
            snap.playbackState = isPlaying ? "playing" : (snap.hasTrack ? "paused" : "stopped");
        }
        mainHandler.post(() -> {
            if (durationChanged) {
                updateMediaMetadataCompat();
            }
            updatePlaybackStateCompat();
            syncWakeLock(isActivePlaybackState(latestSnapshot));
        });
    }

    private boolean isActivePlaybackState(PlaybackSnapshot snap) {
        if (snap == null) return false;
        return "playing".equals(snap.playbackState) || "buffering".equals(snap.playbackState) || snap.isPlaying;
    }

    private void applyCurrentState(boolean fromStartCommand) {
        isApplyingPluginState = true;
        try {
            PlaybackSnapshot snap = latestSnapshot;
            boolean keepForeground = snap.hasTrack && isActivePlaybackState(snap);
            syncWakeLock(keepForeground);
            ensureArtworkAsync(snap.mediaId, snap.artworkUrl);
            refreshMediaStateAndNotification();

            if (keepForeground) {
                promoteForeground();
            } else if (fromStartCommand && !isForeground) {
                promoteForeground();
                detachForegroundKeepNotification();
            } else if (isForeground) {
                detachForegroundKeepNotification();
            }
        } finally {
            isApplyingPluginState = false;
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
                    if (isApplyingPluginState) return;
                    if (isNativePlayerMode && exoPlayer != null) {
                        promoteForeground();
                        playExoInternal();
                    } else {
                        latestSnapshot.isPlaying = true;
                        latestSnapshot.playbackState = "buffering";
                        syncWakeLock(true);
                        refreshMediaStateAndNotification();
                        promoteForeground();
                        NyxoMediaPlugin.dispatchMediaEvent("play", null);
                    }
                }

                @Override
                public void onPause() {
                    if (isApplyingPluginState) return;
                    if (isNativePlayerMode && exoPlayer != null) {
                        pauseExoInternal();
                    } else {
                        latestSnapshot.isPlaying = false;
                        latestSnapshot.playbackState = "paused";
                        syncWakeLock(false);
                        refreshMediaStateAndNotification();
                        detachForegroundKeepNotification();
                        NyxoMediaPlugin.dispatchMediaEvent("pause", null);
                    }
                }

                @Override
                public void onSkipToNext() {
                    if (isApplyingPluginState) return;
                    latestSnapshot.isPlaying = false;
                    latestSnapshot.playbackState = "buffering";
                    latestSnapshot.positionSec = 0.0;
                    syncWakeLock(true);
                    refreshMediaStateAndNotification();
                    promoteForeground();
                    NyxoMediaPlugin.dispatchMediaEvent("next", null);
                }

                @Override
                public void onSkipToPrevious() {
                    if (isApplyingPluginState) return;
                    latestSnapshot.isPlaying = false;
                    latestSnapshot.playbackState = "buffering";
                    latestSnapshot.positionSec = 0.0;
                    syncWakeLock(true);
                    refreshMediaStateAndNotification();
                    promoteForeground();
                    NyxoMediaPlugin.dispatchMediaEvent("previous", null);
                }

                @Override
                public void onSeekTo(long posMs) {
                    if (isNativePlayerMode && exoPlayer != null) {
                        exoPlayer.seekTo(Math.max(0L, posMs));
                        syncSnapshotFromExo();
                        updatePlaybackStateCompat();
                        NyxoMediaPlugin.dispatchPlayerEvent(
                            "timeupdate",
                            activeStreamRequestId,
                            latestSnapshot.positionSec,
                            latestSnapshot.durationSec,
                            0,
                            null
                        );
                    } else {
                        double sec = Math.max(0.0, posMs / 1000.0);
                        latestSnapshot.positionSec = sec;
                        updatePlaybackStateCompat();
                        NyxoMediaPlugin.dispatchMediaEvent("seek", sec);
                    }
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

    private void initWakeLock() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VynCloud::MediaPlaybackWakeLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    private void syncWakeLock(boolean hold) {
        if (wakeLock == null) return;
        try {
            if (hold) {
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            } else if (wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {}
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Reproducción VynCloud",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Controles multimedia en segundo plano de VynCloud");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(channel);
        }
    }

    private void refreshMediaStateAndNotification() {
        updateMediaMetadataCompat();
        updatePlaybackStateCompat();
        publishNotificationSafe();
    }

    private void publishNotificationSafe() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && latestSnapshot.hasTrack) {
            try {
                nm.notify(NOTIFICATION_ID, buildMediaNotification());
            } catch (Throwable ignored) {}
        }
    }

    private void updateMediaMetadataCompat() {
        if (mediaSession == null) return;
        PlaybackSnapshot snap = latestSnapshot;
        mediaSession.setActive(snap.hasTrack);
        long durationMs = snap.isLive
            ? -1L
            : (Double.isFinite(snap.durationSec) && snap.durationSec > 0.0 && snap.durationSec <= 43200.0)
            ? Math.round(snap.durationSec * 1000.0)
            : 0L;
        Bitmap art = getCurrentArtworkBitmap();

        MediaMetadataCompat.Builder meta = new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_MEDIA_ID, safeStr(snap.mediaId, "vyncloud-track"))
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, safeStr(snap.title, "VynCloud"))
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, safeStr(snap.artist, "Offline & Online"))
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, safeStr(snap.album, "VynCloud"))
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs);
        if (art != null) {
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, art);
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, art);
        }
        mediaSession.setMetadata(meta.build());
    }

    private void updatePlaybackStateCompat() {
        if (mediaSession == null) return;
        PlaybackSnapshot snap = latestSnapshot;
        int state;
        float speed;
        if ("buffering".equals(snap.playbackState)) {
            state = PlaybackStateCompat.STATE_BUFFERING;
            speed = 0.0f;
        } else if ("playing".equals(snap.playbackState) || snap.isPlaying) {
            state = PlaybackStateCompat.STATE_PLAYING;
            speed = 1.0f;
        } else if (snap.hasTrack) {
            state = PlaybackStateCompat.STATE_PAUSED;
            speed = 0.0f;
        } else {
            state = PlaybackStateCompat.STATE_STOPPED;
            speed = 0.0f;
        }
        long posMs = Math.max(0L, (long) (snap.positionSec * 1000.0));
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
        boolean ongoingActive = isActivePlaybackState(snap);

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent, pendingIntentFlags());

        PendingIntent prevIntent = serviceActionIntent(ACTION_PREV, 1);
        PendingIntent toggleIntent = serviceActionIntent(ongoingActive ? ACTION_PAUSE : ACTION_PLAY, 2);
        PendingIntent nextIntent = serviceActionIntent(ACTION_NEXT, 3);
        PendingIntent stopIntent = serviceActionIntent(ACTION_STOP, 4);

        Bitmap largeIcon = getCurrentArtworkBitmap();

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_nyxo_note)
            .setLargeIcon(largeIcon)
            .setContentTitle(safeStr(snap.title, "VynCloud"))
            .setContentText(safeStr(snap.artist, "Offline & Online"))
            .setSubText(safeStr(snap.album, "VynCloud"))
            .setContentIntent(contentIntent)
            .setDeleteIntent(stopIntent)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(ongoingActive)
            .addAction(android.R.drawable.ic_media_previous, "Anterior", prevIntent)
            .addAction(
                ongoingActive ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                ongoingActive ? "Pausar" : "Reproducir",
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
        } catch (Throwable t) {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIFICATION_ID, notification);
            } catch (Throwable ignored) {}
        }
    }

    private void detachForegroundKeepNotification() {
        if (!isForeground) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_DETACH);
            } else {
                stopForeground(false);
            }
        } catch (Throwable ignored) {}
        isForeground = false;
    }

    private void stopAndClearService() {
        stopProgressTicker();
        if (exoPlayer != null) {
            try {
                exoPlayer.setPlayWhenReady(false);
                exoPlayer.stop();
                exoPlayer.clearMediaItems();
            } catch (Throwable ignored) {}
        }
        isNativePlayerMode = false;
        activeStreamRequestId = "";
        syncWakeLock(false);
        latestSnapshot.isPlaying = false;
        latestSnapshot.playbackState = "stopped";
        updatePlaybackStateCompat();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Throwable ignored) {}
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
        String url = safeStr(latestSnapshot != null ? latestSnapshot.artworkUrl : "", "");
        if (!url.isEmpty() && !url.startsWith("./")) {
            Bitmap hit = artworkCache.get(url);
            if (hit != null && !hit.isRecycled()) {
                return hit;
            }
        }
        return defaultArtworkBitmap;
    }

    private void ensureArtworkAsync(String expectedMediaId, String rawUrl) {
        String url = rawUrl != null ? rawUrl.trim() : "";
        if (url.isEmpty() || url.startsWith("./")) {
            return;
        }
        Bitmap cached = artworkCache.get(url);
        if (cached != null && !cached.isRecycled()) {
            return;
        }
        if (!inFlightArtworkUrls.add(url)) {
            return;
        }
        artworkExecutor.execute(() -> {
            Bitmap bmp = null;
            try {
                bmp = decodeArtworkUrl(url);
                if (bmp == null && !url.contains("i.ytimg.com")) {
                    String ytVid = extractYouTubeVideoIdFromMediaId(expectedMediaId);
                    if (!ytVid.isEmpty()) {
                        bmp = decodeArtworkUrl("https://i.ytimg.com/vi/" + ytVid + "/hqdefault.jpg");
                    }
                }
                if (bmp != null) {
                    artworkCache.put(url, bmp);
                }
            } finally {
                inFlightArtworkUrls.remove(url);
            }
            final Bitmap finalBmp = bmp;
            mainHandler.post(() -> {
                if (finalBmp == null || finalBmp.isRecycled()) return;
                PlaybackSnapshot cur = latestSnapshot;
                String curUrl = cur != null && cur.artworkUrl != null ? cur.artworkUrl.trim() : "";
                if (!url.equals(curUrl)) return;
                if (expectedMediaId != null && !expectedMediaId.isEmpty() && cur != null && !expectedMediaId.equals(cur.mediaId)) {
                    return;
                }
                updateMediaMetadataCompat();
                publishNotificationSafe();
            });
        });
    }

    private String extractYouTubeVideoIdFromMediaId(String mediaId) {
        if (mediaId == null) return "";
        int ytIdx = mediaId.indexOf("yt:");
        if (ytIdx >= 0) {
            String tail = mediaId.substring(ytIdx + 3).trim();
            if (tail.length() >= 11) return tail.substring(0, 11);
        }
        return "";
    }

    private Bitmap decodeArtworkUrl(String url) {
        try {
            if (url.startsWith("data:image")) {
                int comma = url.indexOf(',');
                if (comma > 0) {
                    byte[] decoded = Base64.decode(url.substring(comma + 1), Base64.DEFAULT);
                    return decodeSampledBytes(decoded, MAX_ARTWORK_PX);
                }
                return null;
            }
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                return null;
            }
            String currentUrl = url;
            for (int hop = 0; hop < 3; hop++) {
                HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(5000);
                conn.setRequestProperty("User-Agent", MOBILE_UA);
                conn.setRequestProperty("Accept", "image/webp,image/png,image/jpeg,*/*");
                conn.connect();
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM ||
                    code == HttpURLConnection.HTTP_MOVED_TEMP ||
                    code == HttpURLConnection.HTTP_SEE_OTHER ||
                    code == 307 ||
                    code == 308) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (location == null || location.trim().isEmpty()) return null;
                    currentUrl = new URL(new URL(currentUrl), location.trim()).toString();
                    continue;
                }
                if (code >= 400) {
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
                    return decodeSampledBytes(bos.toByteArray(), MAX_ARTWORK_PX);
                } finally {
                    conn.disconnect();
                }
            }
            return null;
        } catch (Throwable ignored) {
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
        Bitmap raw = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        return downscaleBitmap(raw, maxPx);
    }

    private Bitmap downscaleBitmap(Bitmap src, int maxPx) {
        if (src == null) return null;
        int w = src.getWidth();
        int h = src.getHeight();
        if (w <= maxPx && h <= maxPx) return src;
        float ratio = Math.min((float) maxPx / Math.max(1, w), (float) maxPx / Math.max(1, h));
        int nw = Math.max(1, Math.round(w * ratio));
        int nh = Math.max(1, Math.round(h * ratio));
        try {
            Bitmap scaled = Bitmap.createScaledBitmap(src, nw, nh, true);
            if (scaled != src) src.recycle();
            return scaled;
        } catch (Throwable t) {
            return src;
        }
    }

    private Bitmap loadFallbackBitmap() {
        try (InputStream is = getAssets().open("public/assets/vyncloud_icon.png")) {
            Bitmap bmp = BitmapFactory.decodeStream(is);
            if (bmp != null) return downscaleBitmap(bmp, MAX_ARTWORK_PX);
        } catch (Throwable ignored) {}
        return downscaleBitmap(BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher), MAX_ARTWORK_PX);
    }

    private String safeStr(String v, String fallback) {
        return (v != null && !v.trim().isEmpty()) ? v.trim() : fallback;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        if (!isActivePlaybackState(latestSnapshot)) {
            stopAndClearService();
        }
    }

    @Override
    public void onDestroy() {
        activeService = null;
        stopProgressTicker();
        if (exoPlayer != null) {
            try {
                exoPlayer.release();
            } catch (Throwable ignored) {}
            exoPlayer = null;
        }
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Throwable ignored) {}
        syncWakeLock(false);
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Throwable ignored) {}
        }
        artworkCache.evictAll();
        artworkExecutor.shutdownNow();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
