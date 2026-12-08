package com.nyxo.musicplayer;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.media.AudioManager;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(NyxoMediaPlugin.class);
        registerPlugin(DirectMusicPlugin.class);
        super.onCreate(savedInstanceState);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        configureSystemBarsAndInsets();
        configureAudioWebView();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        configureSystemBarsAndInsets();
        configureAudioWebView();
    }

    @Override
    public void onStart() {
        super.onStart();
        configureSystemBarsAndInsets();
        configureAudioWebView();
    }

    @Override
    public void onResume() {
        super.onResume();
        configureSystemBarsAndInsets();
        configureAudioWebView();
    }

    private void configureSystemBarsAndInsets() {
        int pureBlack = Color.BLACK;
        try {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            getWindow().setBackgroundDrawable(new ColorDrawable(pureBlack));
            getWindow().setStatusBarColor(pureBlack);
            getWindow().setNavigationBarColor(pureBlack);
            View decor = getWindow().getDecorView();
            decor.setBackgroundColor(pureBlack);
            WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), decor);
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        } catch (Throwable ignored) {}

        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView != null) {
            webView.setBackgroundColor(pureBlack);
        }
        View container = (webView != null && webView.getParent() instanceof View)
            ? (View) webView.getParent()
            : findViewById(android.R.id.content);
        if (container == null) return;

        container.setBackgroundColor(pureBlack);
        ViewCompat.setOnApplyWindowInsetsListener(container, (v, windowInsets) -> {
            Insets safeInsets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            int bottomPad = Math.max(safeInsets.bottom, imeInsets.bottom);
            v.setPadding(safeInsets.left, safeInsets.top, safeInsets.right, bottomPad);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(container);
    }

    private void configureAudioWebView() {
        if (this.bridge == null) return;
        WebView webView = this.bridge.getWebView();
        if (webView == null) return;
        webView.setBackgroundColor(Color.BLACK);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings settings = webView.getSettings();
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setAllowFileAccess(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.resumeTimers();
    }
}
