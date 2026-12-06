package com.dali951.mina;

import android.Manifest;
import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Rect;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import javax.net.ssl.HttpsURLConnection;

public class MainActivity extends Activity {
    private static final String APP_HOST = "mina.androidplatform.net";
    private static final String START_URL = "https://" + APP_HOST + "/";
    private static final String APP_VERSION = "1.1.1";
    private static final int APP_VERSION_CODE = 6;
    private static final int REQ_RECORD_AUDIO = 1001;
    private static final int REQ_PICK_VRM = 1002;
    private static final int REQ_FILE_CHOOSER = 1003;
    private static final String VRM_FILE_NAME = "avatar.vrm";
    private static final String VRM_TMP_NAME = "avatar.vrm.tmp";
    private static final String VRM_META_NAME = "avatar.name";
    private static final String VRM_LOCAL_PATH = "/__local/avatar.vrm";
    private static final long AUDIO_LEVEL_THROTTLE_MS = 40L;
    private static final int TTS_SAMPLE_RATE = 24000;
    private static final int MIC_SAMPLE_RATE = 16000;

    private FrameLayout rootLayout;
    private WebView web;
    private PermissionRequest pendingAudioRequest;
    private ValueCallback<Uri[]> pendingFileChooserCallback;
    private volatile long lastAudioLevelPushMs = 0L;
    private volatile float lastAudioLevelSent = 0f;
    private final ExecutorService bgExecutor = Executors.newCachedThreadPool();
    private final ExecutorService audioExecutor = Executors.newSingleThreadExecutor();
    private final Object audioTrackLock = new Object();
    private AudioTrack activeAudioTrack = null;
    private int activeAudioTrackRate = 0;
    private long totalPcmFramesWritten = 0;
    private long lastPlaybackHead = -1;
    private long lastPlaybackAdvanceMs = 0;
    private long lastPcmWriteMs = 0;
    private volatile long speakerTailUntilMs = 0;
    private volatile long audioGeneration = 0;
    private volatile boolean echoGateEnabled = true;
    private final AtomicInteger pendingPcmTasks = new AtomicInteger(0);
    private volatile long queuedAudioEndMs = 0L;

    private final Object micLock = new Object();
    private volatile boolean micRunning = false;
    private volatile boolean pendingNativeMicStart = false;
    private AudioRecord audioRecord = null;
    private AcousticEchoCanceler echoCanceler = null;
    private NoiseSuppressor noiseSuppressor = null;
    private Thread micThread = null;

    private volatile boolean pendingApkInstall = false;
    private boolean hasReceivedWindowInsets = false;
    private int lastSysLeft = 0;
    private int lastSysTop = 0;
    private int lastSysRight = 0;
    private int systemBarsBottom = 0;
    private int lastImeBottom = 0;
    private int lastNotifiedKeyboardHeight = 0;

    private static final class MinaWebView extends WebView {
        MinaWebView(Context context) {
            super(context);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            InputConnection ic = super.onCreateInputConnection(outAttrs);
            if (outAttrs != null) {
                outAttrs.imeOptions |= EditorInfo.IME_FLAG_NO_EXTRACT_UI
                        | EditorInfo.IME_FLAG_NO_FULLSCREEN;
            }
            return ic;
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        web = new MinaWebView(this);
        web.setBackgroundColor(Color.parseColor("#FAF6F2"));
        web.setFocusable(true);
        web.setFocusableInTouchMode(true);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#FAF6F2"));
        rootLayout.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(rootLayout);

        if (0 != (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE)) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        if (Build.VERSION.SDK_INT >= 30) {
            applyEdgeToEdgeInsets();
        }
        attachKeyboardLayoutListener();

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        web.addJavascriptInterface(new MinaNativeBridge(), "MinaNative");
        web.setWebViewClient(new MinaWebViewClient());
        web.setWebChromeClient(new MinaWebChromeClient());

        requestAudioPermissionIfMissing();

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl(START_URL);
        }
        web.requestFocus();
    }

    @TargetApi(30)
    private void applyEdgeToEdgeInsets() {
        getWindow().setDecorFitsSystemWindows(false);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller != null) {
            int lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(lightBars, lightBars);
        }
        rootLayout.setOnApplyWindowInsetsListener((view, windowInsets) -> {
            hasReceivedWindowInsets = true;
            Insets sysBars = windowInsets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsets.Type.ime());
            lastSysLeft = sysBars.left;
            lastSysTop = sysBars.top;
            lastSysRight = sysBars.right;
            systemBarsBottom = sysBars.bottom;
            lastImeBottom = ime.bottom;
            applySafeRootPadding();
            notifyKeyboardHeight(ime.bottom);
            return WindowInsets.CONSUMED;
        });
        rootLayout.requestApplyInsets();
    }

    private void applySafeRootPadding() {
        if (rootLayout == null) {
            return;
        }
        int left = lastSysLeft;
        int top = lastSysTop;
        int right = lastSysRight;
        int bottom = Math.max(systemBarsBottom, lastImeBottom);

        View rootView = rootLayout.getRootView();
        int rootH = rootLayout.getHeight();
        int rootW = rootLayout.getWidth();
        int containerH = rootView != null ? rootView.getHeight() : 0;
        int containerW = rootView != null ? rootView.getWidth() : 0;

        if (Build.VERSION.SDK_INT >= 30 && rootH > 0 && rootW > 0) {
            try {
                Rect bounds = getWindowManager().getCurrentWindowMetrics().getBounds();
                boolean sameOrientation = (bounds.width() >= bounds.height()) == (rootW >= rootH);
                if (sameOrientation) {
                    if (bounds.height() > containerH) {
                        containerH = bounds.height();
                    }
                    if (bounds.width() > containerW) {
                        containerW = bounds.width();
                    }
                }
            } catch (Exception ignored) {
            }
        }

        if (rootH > 0 && containerH > 0) {
            int[] winLoc = new int[2];
            rootLayout.getLocationInWindow(winLoc);
            int alreadyTrimmedTop = Math.max(0, winLoc[1]);
            int alreadyTrimmedBottom = Math.max(0, containerH - (winLoc[1] + rootH));
            top = Math.max(0, top - alreadyTrimmedTop);
            bottom = Math.max(0, bottom - alreadyTrimmedBottom);

            // Prevent double-subtraction or collapsing the WebView to a blank 0px strip
            float density = getResources().getDisplayMetrics().density;
            int minWebHeight = Math.min((int) (120f * density), Math.max(1, rootH / 3));
            int maxBottom = Math.max(0, rootH - top - minWebHeight);
            if (bottom > maxBottom) {
                bottom = maxBottom;
            }
        }

        if (rootW > 0 && containerW > 0) {
            int[] winLoc = new int[2];
            rootLayout.getLocationInWindow(winLoc);
            int alreadyTrimmedLeft = Math.max(0, winLoc[0]);
            int alreadyTrimmedRight = Math.max(0, containerW - (winLoc[0] + rootW));
            left = Math.max(0, left - alreadyTrimmedLeft);
            right = Math.max(0, right - alreadyTrimmedRight);
        }

        if (rootLayout.getPaddingLeft() != left
                || rootLayout.getPaddingTop() != top
                || rootLayout.getPaddingRight() != right
                || rootLayout.getPaddingBottom() != bottom) {
            rootLayout.setPadding(left, top, right, bottom);
        }
    }

    private void notifyKeyboardHeight(int keyboardHeight) {
        int clamped = Math.max(0, keyboardHeight);
        if (clamped == lastNotifiedKeyboardHeight || web == null) {
            return;
        }
        lastNotifiedKeyboardHeight = clamped;
        web.evaluateJavascript(
                "window.__onAndroidKeyboard && window.__onAndroidKeyboard(" + clamped + ")",
                null
        );
    }

    private void attachKeyboardLayoutListener() {
        rootLayout.getViewTreeObserver().addOnGlobalLayoutListener(new ViewTreeObserver.OnGlobalLayoutListener() {
            @Override
            public void onGlobalLayout() {
                if (rootLayout == null || web == null) {
                    return;
                }
                int rootH = rootLayout.getHeight();
                View rootView = rootLayout.getRootView();
                int screenH = rootView != null ? rootView.getHeight() : 0;
                if (rootH <= 0 || screenH <= 0) {
                    return;
                }

                Rect visibleRect = new Rect();
                rootLayout.getWindowVisibleDisplayFrame(visibleRect);
                int[] screenLoc = new int[2];
                rootLayout.getLocationOnScreen(screenLoc);
                int rootBottomOnScreen = screenLoc[1] + rootH;
                // Only pixels of rootLayout actually overlapped by the soft keyboard (0 when adjustResize already shrunk it)
                int coveredBottom = Math.max(0, rootBottomOnScreen - visibleRect.bottom);
                int totalKb = Math.max(0, screenH - visibleRect.bottom);
                boolean kbLikelyOpen = totalKb > screenH * 0.15;

                if (Build.VERSION.SDK_INT >= 30 && hasReceivedWindowInsets) {
                    // Fallback only if OEM failed to report IME via WindowInsets while rootLayout is truly covered
                    if (lastImeBottom == 0 && coveredBottom > screenH * 0.15) {
                        lastImeBottom = coveredBottom;
                    } else if (!kbLikelyOpen && lastImeBottom > 0 && coveredBottom <= systemBarsBottom) {
                        lastImeBottom = 0;
                    }
                    applySafeRootPadding();
                    notifyKeyboardHeight(lastImeBottom > 0 ? lastImeBottom : (kbLikelyOpen ? totalKb : 0));
                } else {
                    lastImeBottom = (kbLikelyOpen && coveredBottom > screenH * 0.15) ? coveredBottom : 0;
                    applySafeRootPadding();
                    notifyKeyboardHeight(kbLikelyOpen ? totalKb : 0);
                }
            }
        });
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (rootLayout != null) {
            rootLayout.post(() -> {
                if (rootLayout != null) {
                    rootLayout.requestApplyInsets();
                    applySafeRootPadding();
                }
                if (web != null) {
                    web.evaluateJavascript(
                            "window.__onAndroidKeyboard && window.__onAndroidKeyboard(" + lastImeBottom + ")",
                            null
                    );
                }
            });
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingApkInstall) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls()) {
                pendingApkInstall = false;
                notifyUpdateStatus("installing", 100, "Launching Android package installer...");
                launchApkInstaller();
            }
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) {
            web.saveState(outState);
        }
    }

    private boolean hasAudioPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestAudioPermissionIfMissing() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !hasAudioPermission()) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (pendingAudioRequest != null) {
                PermissionRequest req = pendingAudioRequest;
                pendingAudioRequest = null;
                if (granted) {
                    req.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    req.deny();
                }
            }
            if (pendingNativeMicStart) {
                pendingNativeMicStart = false;
                if (granted) {
                    startNativeMicLoop();
                }
            }
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER) {
            ValueCallback<Uri[]> cb = pendingFileChooserCallback;
            pendingFileChooserCallback = null;
            if (cb != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                    if (results == null && data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                try {
                    cb.onReceiveValue(results);
                } catch (Exception ignored) {
                }
            }
            return;
        }
        if (requestCode == REQ_PICK_VRM) {
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                notifyNativeVrmPicked(false, "", 0L, "");
                return;
            }
            final Uri uri = data.getData();
            bgExecutor.execute(() -> importVrmFromUri(uri));
        }
    }

    private String queryDisplayName(Uri uri) {
        String fallback = "model.vrm";
        if (uri == null) {
            return fallback;
        }
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(
                    uri,
                    new String[]{OpenableColumns.DISPLAY_NAME},
                    null,
                    null,
                    null
            );
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) {
                try {
                    cursor.close();
                } catch (Exception ignored) {
                }
            }
        }
        String lastSeg = uri.getLastPathSegment();
        if (lastSeg != null) {
            int slash = lastSeg.lastIndexOf('/');
            String base = slash >= 0 ? lastSeg.substring(slash + 1) : lastSeg;
            if (!base.trim().isEmpty()) {
                return base.trim();
            }
        }
        return fallback;
    }

    private String readSavedVrmName() {
        File nameFile = new File(getFilesDir(), VRM_META_NAME);
        if (!nameFile.exists() || !nameFile.isFile()) {
            return "model.vrm";
        }
        try (FileInputStream fis = new FileInputStream(nameFile)) {
            String raw = new String(readAllBytes(fis), StandardCharsets.UTF_8).trim();
            return raw.isEmpty() ? "model.vrm" : raw;
        } catch (Exception e) {
            return "model.vrm";
        }
    }

    private void importVrmFromUri(Uri uri) {
        File tmpFile = new File(getFilesDir(), VRM_TMP_NAME);
        File finalFile = new File(getFilesDir(), VRM_FILE_NAME);
        File nameFile = new File(getFilesDir(), VRM_META_NAME);
        try {
            String displayName = queryDisplayName(uri);
            byte[] header = new byte[4];
            int headerRead = 0;
            long totalBytes = 0L;

            try (InputStream is = getContentResolver().openInputStream(uri)) {
                if (is == null) {
                    throw new IOException("Could not open selected file.");
                }
                try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        if (headerRead < 4) {
                            int need = Math.min(4 - headerRead, n);
                            System.arraycopy(buf, 0, header, headerRead, need);
                            headerRead += need;
                        }
                        fos.write(buf, 0, n);
                        totalBytes += n;
                    }
                    fos.flush();
                }
            }

            if (headerRead < 4
                    || totalBytes < 12
                    || header[0] != 'g'
                    || header[1] != 'l'
                    || header[2] != 'T'
                    || header[3] != 'F') {
                if (tmpFile.exists()) {
                    tmpFile.delete();
                }
                notifyNativeVrmPicked(
                        false,
                        "",
                        0L,
                        "Invalid model file. Please select a binary glTF (.vrm or .glb) avatar."
                );
                return;
            }

            if (!tmpFile.renameTo(finalFile)) {
                if (finalFile.exists() && !finalFile.delete()) {
                    throw new IOException("Could not replace existing avatar file.");
                }
                if (!tmpFile.renameTo(finalFile)) {
                    throw new IOException("Could not save avatar file.");
                }
            }

            try (FileOutputStream nameOut = new FileOutputStream(nameFile)) {
                nameOut.write(displayName.getBytes(StandardCharsets.UTF_8));
                nameOut.flush();
            }

            notifyNativeVrmPicked(true, displayName, finalFile.length(), "");
        } catch (Exception e) {
            if (tmpFile.exists()) {
                tmpFile.delete();
            }
            String msg = e.getMessage() != null ? e.getMessage() : "Failed to load .vrm model.";
            notifyNativeVrmPicked(false, "", 0L, msg);
        }
    }

    private void notifyNativeVrmPicked(final boolean ok, final String name, final long size, final String error) {
        runOnUiThread(() -> {
            if (web != null) {
                String js = "window.__onNativeVrmPicked && window.__onNativeVrmPicked("
                        + ok + ", " + jsQuote(name) + ", " + size + ", " + jsQuote(error) + ")";
                web.evaluateJavascript(js, null);
            }
        });
    }

    private static float computePcm16Rms(byte[] pcm, int offset, int length) {
        if (pcm == null || length < 2 || offset < 0 || offset >= pcm.length) {
            return 0f;
        }
        int avail = Math.min(pcm.length - offset, length) & ~1;
        int samples = avail / 2;
        if (samples <= 0) {
            return 0f;
        }
        int end = offset + avail;
        double sumSq = 0.0;
        for (int i = offset; i + 1 < end; i += 2) {
            int lo = pcm[i] & 0xFF;
            int hi = pcm[i + 1];
            int sample = (hi << 8) | lo;
            double norm = sample / 32768.0;
            sumSq += norm * norm;
        }
        double rms = Math.sqrt(sumSq / samples);
        if (rms <= 0.0 || Double.isNaN(rms)) {
            return 0f;
        }
        return (float) Math.min(1.0, rms);
    }

    private void pushAudioLevel(final float rawLevel, final boolean force) {
        final float clamped = Float.isFinite(rawLevel)
                ? Math.max(0f, Math.min(1f, rawLevel))
                : 0f;
        long now = System.currentTimeMillis();
        if (!force && (now - lastAudioLevelPushMs) < AUDIO_LEVEL_THROTTLE_MS) {
            return;
        }
        lastAudioLevelPushMs = now;
        lastAudioLevelSent = clamped;
        final String formatted = clamped <= 0.0001f
                ? "0"
                : String.format(Locale.US, "%.4f", clamped);
        runOnUiThread(() -> {
            if (web != null) {
                web.evaluateJavascript(
                        "window.__onMinaAudioLevel && window.__onMinaAudioLevel(" + formatted + ")",
                        null
                );
            }
        });
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web == null) {
            super.onBackPressed();
            return;
        }
        web.evaluateJavascript("(window.appBack && window.appBack()) === true", value -> {
            if ("true".equals(value)) {
                return;
            }
            if (web.canGoBack()) {
                web.goBack();
            } else {
                MainActivity.super.onBackPressed();
            }
        });
    }

    @Override
    protected void onDestroy() {
        stopNativeMicLoop();
        stopInternalAudio();
        audioExecutor.shutdownNow();
        bgExecutor.shutdownNow();
        if (pendingAudioRequest != null) {
            pendingAudioRequest.deny();
            pendingAudioRequest = null;
        }
        if (pendingFileChooserCallback != null) {
            try {
                pendingFileChooserCallback.onReceiveValue(null);
            } catch (Exception ignored) {
            }
            pendingFileChooserCallback = null;
        }
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private AudioTrack ensureStreamingAudioTrack(int sampleRate) {
        int rate = (sampleRate >= 8000 && sampleRate <= 96000) ? sampleRate : TTS_SAMPLE_RATE;
        synchronized (audioTrackLock) {
            if (activeAudioTrack != null
                    && activeAudioTrackRate == rate
                    && activeAudioTrack.getState() == AudioTrack.STATE_INITIALIZED) {
                if (activeAudioTrack.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                    activeAudioTrack.play();
                }
                return activeAudioTrack;
            }
            releaseAudioTrackLocked();
            int minBuf = AudioTrack.getMinBufferSize(
                    rate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
            );
            if (minBuf <= 0) {
                minBuf = rate * 2;
            }
            int bufferSize = Math.max(minBuf * 2, 9600);
            AudioTrack track = new AudioTrack(
                    AudioManager.STREAM_MUSIC,
                    rate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize,
                    AudioTrack.MODE_STREAM
            );
            if (track.getState() == AudioTrack.STATE_INITIALIZED) {
                track.play();
                activeAudioTrack = track;
                activeAudioTrackRate = rate;
                return track;
            } else {
                track.release();
                return null;
            }
        }
    }

    private void releaseAudioTrackLocked() {
        totalPcmFramesWritten = 0;
        lastPlaybackHead = -1;
        lastPlaybackAdvanceMs = 0;
        lastPcmWriteMs = 0;
        if (activeAudioTrack != null) {
            try {
                if (activeAudioTrack.getState() == AudioTrack.STATE_INITIALIZED) {
                    activeAudioTrack.pause();
                    activeAudioTrack.flush();
                    activeAudioTrack.stop();
                }
            } catch (Exception ignored) {
            }
            try {
                activeAudioTrack.release();
            } catch (Exception ignored) {
            }
            activeAudioTrack = null;
            activeAudioTrackRate = 0;
        }
    }

    private void stopInternalAudio() {
        audioGeneration++;
        synchronized (audioTrackLock) {
            releaseAudioTrackLocked();
            totalPcmFramesWritten = 0;
            queuedAudioEndMs = 0L;
            speakerTailUntilMs = System.currentTimeMillis() + 300L;
        }
        pushAudioLevel(0f, true);
    }

    @SuppressLint("InlinedApi")
    private boolean isHeadsetConnected() {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) {
                return false;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                AudioDeviceInfo[] devices = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
                if (devices != null) {
                    for (AudioDeviceInfo dev : devices) {
                        int type = dev.getType();
                        if (type == AudioDeviceInfo.TYPE_WIRED_HEADSET
                                || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                                || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                                || type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                                || type == AudioDeviceInfo.TYPE_USB_HEADSET
                                || type == 26 /* TYPE_BLE_HEADSET */) {
                            return true;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private boolean shouldGateMicForSpeakerEcho() {
        if (!echoGateEnabled) {
            return false;
        }
        if (pendingPcmTasks.get() > 0) {
            return true;
        }
        long now = System.currentTimeMillis();
        synchronized (audioTrackLock) {
            if (now < queuedAudioEndMs + 1100L) {
                return true;
            }
            if (activeAudioTrack != null
                    && activeAudioTrack.getState() == AudioTrack.STATE_INITIALIZED
                    && totalPcmFramesWritten > 0) {
                long head = activeAudioTrack.getPlaybackHeadPosition() & 0xFFFFFFFFL;
                if (head != lastPlaybackHead) {
                    lastPlaybackHead = head;
                    lastPlaybackAdvanceMs = now;
                }
                if (head < totalPcmFramesWritten
                        && (now - lastPlaybackAdvanceMs < 1500L || now - lastPcmWriteMs < 1500L)) {
                    speakerTailUntilMs = Math.max(speakerTailUntilMs, now + 1100L);
                    return true;
                }
            }
        }
        return now < speakerTailUntilMs;
    }

    @SuppressLint("MissingPermission")
    private boolean startNativeMicLoop() {
        synchronized (micLock) {
            if (micRunning && audioRecord != null) {
                return true;
            }
            stopNativeMicLoop();

            int minBuf = AudioRecord.getMinBufferSize(
                    MIC_SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
            );
            if (minBuf <= 0) {
                minBuf = 6400;
            }
            int bufferSize = Math.max(minBuf * 2, 6400);

            AudioRecord rec = null;
            try {
                rec = new AudioRecord(
                        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                        MIC_SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufferSize
                );
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                    rec.release();
                    rec = new AudioRecord(
                            MediaRecorder.AudioSource.MIC,
                            MIC_SAMPLE_RATE,
                            AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT,
                            bufferSize
                    );
                }
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                    rec.release();
                    return false;
                }
            } catch (Exception e) {
                if (rec != null) {
                    try {
                        rec.release();
                    } catch (Exception ignored) {
                    }
                }
                return false;
            }

            int sessionId = rec.getAudioSessionId();
            try {
                if (AcousticEchoCanceler.isAvailable()) {
                    echoCanceler = AcousticEchoCanceler.create(sessionId);
                    if (echoCanceler != null) {
                        echoCanceler.setEnabled(true);
                    }
                }
            } catch (Exception ignored) {
            }
            try {
                if (NoiseSuppressor.isAvailable()) {
                    noiseSuppressor = NoiseSuppressor.create(sessionId);
                    if (noiseSuppressor != null) {
                        noiseSuppressor.setEnabled(true);
                    }
                }
            } catch (Exception ignored) {
            }

            try {
                rec.startRecording();
            } catch (Exception e) {
                try {
                    rec.release();
                } catch (Exception ignored) {
                }
                return false;
            }

            audioRecord = rec;
            micRunning = true;
            final AudioRecord activeRec = rec;
            micThread = new Thread(() -> {
                byte[] buf = new byte[3200];
                int flushChunksRemaining = 0;
                while (micRunning) {
                    int read;
                    try {
                        read = activeRec.read(buf, 0, buf.length);
                    } catch (Exception e) {
                        break;
                    }
                    if (read > 0 && micRunning) {
                        int validBytes = read & ~1;
                        if (validBytes > 0) {
                            if (shouldGateMicForSpeakerEcho()) {
                                flushChunksRemaining = 3;
                                Arrays.fill(buf, 0, validBytes, (byte) 0);
                            } else if (flushChunksRemaining > 0) {
                                flushChunksRemaining--;
                                Arrays.fill(buf, 0, validBytes, (byte) 0);
                            }
                            if (lastAudioLevelSent > 0f && (System.currentTimeMillis() - lastAudioLevelPushMs) > 220L) {
                                pushAudioLevel(0f, true);
                            }
                            final String b64 = Base64.encodeToString(buf, 0, validBytes, Base64.NO_WRAP);
                            runOnUiThread(() -> {
                                if (web != null && micRunning) {
                                    web.evaluateJavascript(
                                            "window.__onMinaNativeMic && window.__onMinaNativeMic(\"" + b64 + "\")",
                                            null
                                    );
                                }
                            });
                        }
                    } else if (read < 0) {
                        break;
                    }
                }
            }, "MinaMicThread");
            micThread.setDaemon(true);
            micThread.start();
            return true;
        }
    }

    private void stopNativeMicLoop() {
        pendingNativeMicStart = false;
        micRunning = false;
        synchronized (micLock) {
            if (echoCanceler != null) {
                try {
                    echoCanceler.release();
                } catch (Exception ignored) {
                }
                echoCanceler = null;
            }
            if (noiseSuppressor != null) {
                try {
                    noiseSuppressor.release();
                } catch (Exception ignored) {
                }
                noiseSuppressor = null;
            }
            if (audioRecord != null) {
                try {
                    if (audioRecord.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                        audioRecord.stop();
                    }
                } catch (Exception ignored) {
                }
                try {
                    audioRecord.release();
                } catch (Exception ignored) {
                }
                audioRecord = null;
            }
            micThread = null;
        }
    }

    private static String jsQuote(String str) {
        String quoted = JSONObject.quote(str != null ? str : "");
        return quoted.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    private void notifyUpdateStatus(final String state, final int percent, final String message) {
        runOnUiThread(() -> {
            if (web != null) {
                String js = "window.__onMinaUpdateStatus && window.__onMinaUpdateStatus("
                        + jsQuote(state) + ", " + percent + ", " + jsQuote(message) + ")";
                web.evaluateJavascript(js, null);
            }
        });
    }

    private void launchApkInstaller() {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(
                    Uri.parse("content://com.dali951.mina.fileprovider/mina-update.apk"),
                    "application/vnd.android.package-archive"
            );
            intent.setFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            notifyUpdateStatus("error", 0, "Failed to open installer: " + e.getMessage());
        }
    }

    private static byte[] readAllBytes(InputStream is) throws IOException {
        if (is == null) {
            return new byte[0];
        }
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = is.read(chunk)) != -1) {
            buffer.write(chunk, 0, n);
        }
        return buffer.toByteArray();
    }

    private void downloadUrlToFile(String urlStr, File destFile) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(60000);
            conn.setRequestProperty("User-Agent", "Mina-Android/" + APP_VERSION);
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = conn.getHeaderField("Location");
                if (loc != null && !loc.isEmpty()) {
                    conn.disconnect();
                    downloadUrlToFile(loc, destFile);
                    return;
                }
            }
            if (code < 200 || code >= 400) {
                throw new IOException("HTTP " + code + " downloading APK");
            }
            int total = conn.getContentLength();
            try (InputStream is = conn.getInputStream();
                 FileOutputStream fos = new FileOutputStream(destFile)) {
                byte[] buf = new byte[8192];
                long downloaded = 0;
                int n;
                while ((n = is.read(buf)) != -1) {
                    fos.write(buf, 0, n);
                    downloaded += n;
                    if (total > 0) {
                        int pct = 20 + (int) Math.min(60, (downloaded * 60L) / total);
                        notifyUpdateStatus("downloading", pct, "Downloading APK...");
                    }
                }
                fos.flush();
            }
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    public class MinaNativeBridge {
        @JavascriptInterface
        public String getAppVersion() {
            return APP_VERSION;
        }

        @JavascriptInterface
        public int getVersionCode() {
            return APP_VERSION_CODE;
        }

        @JavascriptInterface
        public boolean isHeadsetConnected() {
            return MainActivity.this.isHeadsetConnected();
        }

        @JavascriptInterface
        public boolean isSpeakerBusy() {
            return shouldGateMicForSpeakerEcho();
        }

        @JavascriptInterface
        public void setEchoGateEnabled(boolean enabled) {
            echoGateEnabled = enabled;
        }

        @JavascriptInterface
        public String readClipboard() {
            final AtomicReference<String> result = new AtomicReference<>("");
            final CountDownLatch latch = new CountDownLatch(1);
            Runnable task = () -> {
                try {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null && cm.hasPrimaryClip()) {
                        ClipData clip = cm.getPrimaryClip();
                        if (clip != null && clip.getItemCount() > 0) {
                            CharSequence cs = clip.getItemAt(0).coerceToText(MainActivity.this);
                            if (cs != null) {
                                result.set(cs.toString().trim());
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    latch.countDown();
                }
            };
            if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
                task.run();
            } else {
                runOnUiThread(task);
                try {
                    latch.await(1500, TimeUnit.MILLISECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
            return result.get();
        }

        @JavascriptInterface
        public boolean shareText(final String title, final String text) {
            try {
                Intent sendIntent = new Intent(Intent.ACTION_SEND);
                sendIntent.setType("text/plain");
                sendIntent.putExtra(Intent.EXTRA_SUBJECT, title != null ? title : "Mina Book");
                sendIntent.putExtra(Intent.EXTRA_TEXT, text != null ? text : "");
                Intent chooser = Intent.createChooser(sendIntent, title != null ? title : "Export Mina Book");
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(chooser);
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void pickVrmModel() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    startActivityForResult(intent, REQ_PICK_VRM);
                } catch (Exception e) {
                    String msg = e.getMessage() != null ? e.getMessage() : "Could not open file picker";
                    notifyNativeVrmPicked(false, "", 0L, msg);
                }
            });
        }

        @JavascriptInterface
        public String getVrmInfo() {
            try {
                File vrmFile = new File(getFilesDir(), VRM_FILE_NAME);
                if (!vrmFile.exists() || !vrmFile.isFile() || vrmFile.length() < 12) {
                    return "{\"exists\":false}";
                }
                JSONObject obj = new JSONObject();
                obj.put("exists", true);
                obj.put("name", readSavedVrmName());
                obj.put("size", vrmFile.length());
                return obj.toString();
            } catch (Exception e) {
                return "{\"exists\":false}";
            }
        }

        @JavascriptInterface
        public boolean clearVrmModel() {
            boolean ok = true;
            File vrmFile = new File(getFilesDir(), VRM_FILE_NAME);
            File tmpFile = new File(getFilesDir(), VRM_TMP_NAME);
            File nameFile = new File(getFilesDir(), VRM_META_NAME);
            if (vrmFile.exists() && !vrmFile.delete()) {
                ok = false;
            }
            if (tmpFile.exists()) {
                tmpFile.delete();
            }
            if (nameFile.exists() && !nameFile.delete()) {
                ok = false;
            }
            return ok;
        }

        @JavascriptInterface
        public void playAudioBase64(final String b64, final String mimeType) {
            stopInternalAudio();
            if (b64 == null || b64.isEmpty()) {
                return;
            }
            final long gen = audioGeneration;
            pendingPcmTasks.incrementAndGet();
            final long now = System.currentTimeMillis();
            final long estBytes = (b64.length() * 3L) / 4L;
            final long chunkMs = Math.max(40L, (estBytes * 1000L) / (TTS_SAMPLE_RATE * 2L));
            synchronized (audioTrackLock) {
                queuedAudioEndMs = Math.max(queuedAudioEndMs, now) + chunkMs + 120L;
                speakerTailUntilMs = Math.max(speakerTailUntilMs, queuedAudioEndMs + 1100L);
            }
            try {
                audioExecutor.execute(() -> {
                    try {
                        if (gen != audioGeneration) {
                            return;
                        }
                        byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                        if (raw.length == 0 || gen != audioGeneration) {
                            return;
                        }
                        int sampleRate = TTS_SAMPLE_RATE;
                        int pcmOffset = 0;
                        if (raw.length >= 44
                                && raw[0] == 'R'
                                && raw[1] == 'I'
                                && raw[2] == 'F'
                                && raw[3] == 'F') {
                            int wavRate = (raw[24] & 0xFF)
                                    | ((raw[25] & 0xFF) << 8)
                                    | ((raw[26] & 0xFF) << 16)
                                    | ((raw[27] & 0xFF) << 24);
                            if (wavRate >= 8000 && wavRate <= 96000) {
                                sampleRate = wavRate;
                            }
                            int dataOffset = 44;
                            int pos = 12;
                            while (pos + 8 <= raw.length && pos < 256) {
                                int chunkSize = (raw[pos + 4] & 0xFF)
                                        | ((raw[pos + 5] & 0xFF) << 8)
                                        | ((raw[pos + 6] & 0xFF) << 16)
                                        | ((raw[pos + 7] & 0xFF) << 24);
                                if (raw[pos] == 'd'
                                        && raw[pos + 1] == 'a'
                                        && raw[pos + 2] == 't'
                                        && raw[pos + 3] == 'a') {
                                    dataOffset = pos + 8;
                                    break;
                                }
                                if (chunkSize < 0 || pos + 8 + chunkSize > raw.length) {
                                    break;
                                }
                                pos += 8 + chunkSize;
                            }
                            pcmOffset = Math.min(dataOffset, raw.length);
                        }
                        int pcmLength = (raw.length - pcmOffset) & ~1;
                        AudioTrack track = ensureStreamingAudioTrack(sampleRate);
                        if (track != null && pcmLength > 0) {
                            synchronized (audioTrackLock) {
                                if (gen == audioGeneration) {
                                    speakerTailUntilMs = Math.max(speakerTailUntilMs, System.currentTimeMillis() + 1100L);
                                }
                            }
                            int written = 0;
                            int chunkSize = 2048;
                            while (written < pcmLength && gen == audioGeneration) {
                                int toWrite = Math.min(chunkSize, pcmLength - written);
                                float rms = computePcm16Rms(raw, pcmOffset + written, toWrite);
                                pushAudioLevel(Math.min(1f, rms * 2.0f), false);
                                int res = track.write(raw, pcmOffset + written, toWrite);
                                if (res <= 0) {
                                    break;
                                }
                                written += res;
                                if (gen == audioGeneration) {
                                    synchronized (audioTrackLock) {
                                        if (activeAudioTrack == track) {
                                            totalPcmFramesWritten += (res / 2);
                                            lastPcmWriteMs = System.currentTimeMillis();
                                            speakerTailUntilMs = Math.max(speakerTailUntilMs, lastPcmWriteMs + 1100L);
                                        }
                                    }
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        pendingPcmTasks.decrementAndGet();
                        if (gen == audioGeneration) {
                            pushAudioLevel(0f, true);
                            runOnUiThread(() -> {
                                if (web != null) {
                                    web.evaluateJavascript(
                                            "window.__onMinaNativeAudioDone && window.__onMinaNativeAudioDone()",
                                            null
                                    );
                                }
                            });
                        }
                    }
                });
            } catch (RejectedExecutionException e) {
                pendingPcmTasks.decrementAndGet();
            }
        }

        @JavascriptInterface
        public void playPcmChunk(final String b64, final int sampleRate) {
            if (b64 == null || b64.isEmpty()) {
                return;
            }
            final long gen = audioGeneration;
            final int rate = (sampleRate >= 8000 && sampleRate <= 96000) ? sampleRate : TTS_SAMPLE_RATE;
            pendingPcmTasks.incrementAndGet();
            final long now = System.currentTimeMillis();
            final long estBytes = (b64.length() * 3L) / 4L;
            final long chunkMs = Math.max(40L, (estBytes * 1000L) / (rate * 2L));
            synchronized (audioTrackLock) {
                queuedAudioEndMs = Math.max(queuedAudioEndMs, now) + chunkMs + 120L;
                speakerTailUntilMs = Math.max(speakerTailUntilMs, queuedAudioEndMs + 1100L);
            }
            try {
                audioExecutor.execute(() -> {
                    try {
                        if (gen != audioGeneration) {
                            return;
                        }
                        byte[] pcm = Base64.decode(b64, Base64.DEFAULT);
                        int pcmLength = pcm.length & ~1;
                        if (pcmLength <= 0 || gen != audioGeneration) {
                            return;
                        }
                        AudioTrack track = ensureStreamingAudioTrack(rate);
                        if (track == null) {
                            return;
                        }
                        synchronized (audioTrackLock) {
                            if (gen == audioGeneration) {
                                speakerTailUntilMs = Math.max(speakerTailUntilMs, System.currentTimeMillis() + 1100L);
                            }
                        }
                        int offset = 0;
                        int chunkSize = 2048;
                        while (offset < pcmLength && gen == audioGeneration) {
                            int toWrite = Math.min(chunkSize, pcmLength - offset);
                            float rms = computePcm16Rms(pcm, offset, toWrite);
                            pushAudioLevel(Math.min(1f, rms * 2.0f), false);
                            int res = track.write(pcm, offset, toWrite);
                            if (res <= 0) {
                                break;
                            }
                            offset += res;
                            if (gen == audioGeneration) {
                                synchronized (audioTrackLock) {
                                    if (activeAudioTrack == track) {
                                        totalPcmFramesWritten += (res / 2);
                                        lastPcmWriteMs = System.currentTimeMillis();
                                        speakerTailUntilMs = Math.max(speakerTailUntilMs, lastPcmWriteMs + 1100L);
                                    }
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        pendingPcmTasks.decrementAndGet();
                    }
                });
            } catch (RejectedExecutionException e) {
                pendingPcmTasks.decrementAndGet();
            }
        }

        @JavascriptInterface
        public void stopAudio() {
            stopInternalAudio();
        }

        @JavascriptInterface
        public boolean startMic() {
            if (!hasAudioPermission()) {
                pendingNativeMicStart = true;
                runOnUiThread(MainActivity.this::requestAudioPermissionIfMissing);
                return true;
            }
            return startNativeMicLoop();
        }

        @JavascriptInterface
        public void stopMic() {
            stopNativeMicLoop();
        }

        @JavascriptInterface
        public void httpPost(final String reqId, final String urlStr, final String bodyJson) {
            bgExecutor.execute(() -> {
                int status = 0;
                String responseText = "";
                HttpsURLConnection conn = null;
                try {
                    URL url = new URL(urlStr);
                    conn = (HttpsURLConnection) url.openConnection();
                    conn.setRequestMethod("POST");
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(20000);
                    conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                    conn.setRequestProperty("Accept", "application/json");
                    conn.setDoOutput(true);

                    byte[] payload = (bodyJson != null ? bodyJson : "").getBytes(StandardCharsets.UTF_8);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(payload);
                        os.flush();
                    }

                    status = conn.getResponseCode();
                    InputStream is = (status >= 200 && status < 400)
                            ? conn.getInputStream()
                            : conn.getErrorStream();
                    responseText = new String(readAllBytes(is), StandardCharsets.UTF_8);
                } catch (Exception e) {
                    status = 0;
                    String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    responseText = "{\"error\":{\"message\":" + JSONObject.quote(msg) + "}}";
                } finally {
                    if (conn != null) {
                        conn.disconnect();
                    }
                }

                final int finalStatus = status;
                final String finalBodyEncoded = jsQuote(responseText);
                final String finalReqId = jsQuote(reqId);
                runOnUiThread(() -> {
                    if (web != null) {
                        web.evaluateJavascript(
                                "window.__onMinaNativeHttp && window.__onMinaNativeHttp("
                                        + finalReqId + ", " + finalStatus + ", " + finalBodyEncoded + ")",
                                null
                        );
                    }
                });
            });
        }

        @JavascriptInterface
        public void installUpdate(final String payloadJson) {
            bgExecutor.execute(() -> {
                try {
                    notifyUpdateStatus("downloading", 10, "Preparing update...");
                    JSONObject payload = (payloadJson != null && !payloadJson.trim().isEmpty())
                            ? new JSONObject(payloadJson)
                            : new JSONObject();

                    String apkUrl = payload.optString("apkUrl", "").trim();
                    if (apkUrl.isEmpty()) {
                        throw new IOException("No APK download URL available");
                    }

                    File updatesDir = new File(getCacheDir(), "updates");
                    if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                        throw new IOException("Could not create updates cache directory");
                    }
                    File apkFile = new File(updatesDir, "mina-update.apk");

                    notifyUpdateStatus("downloading", 20, "Downloading APK...");
                    downloadUrlToFile(apkUrl, apkFile);

                    notifyUpdateStatus("verifying", 85, "Verifying APK package...");
                    if (!apkFile.exists() || apkFile.length() <= 10000) {
                        throw new IOException("APK file is too small or incomplete");
                    }
                    byte[] header = new byte[2];
                    try (FileInputStream fis = new FileInputStream(apkFile)) {
                        if (fis.read(header) != 2 || header[0] != 'P' || header[1] != 'K') {
                            throw new IOException("Invalid APK archive header");
                        }
                    }

                    runOnUiThread(() -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                                && !getPackageManager().canRequestPackageInstalls()) {
                            pendingApkInstall = true;
                            notifyUpdateStatus("permission", 95, "Please allow 'Install unknown apps' for Mina...");
                            Intent permIntent = new Intent(
                                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + getPackageName())
                            );
                            startActivity(permIntent);
                        } else {
                            pendingApkInstall = false;
                            notifyUpdateStatus("installing", 100, "Opening Android package installer...");
                            launchApkInstaller();
                        }
                    });
                } catch (Exception e) {
                    String msg = e.getMessage() != null ? e.getMessage() : "Update failed";
                    notifyUpdateStatus("error", 0, msg);
                }
            });
        }
    }

    private class MinaWebChromeClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(
                WebView webView,
                ValueCallback<Uri[]> filePathCallback,
                FileChooserParams fileChooserParams
        ) {
            if (pendingFileChooserCallback != null) {
                try {
                    pendingFileChooserCallback.onReceiveValue(null);
                } catch (Exception ignored) {
                }
                pendingFileChooserCallback = null;
            }
            pendingFileChooserCallback = filePathCallback;
            try {
                Intent intent;
                if (fileChooserParams != null) {
                    intent = fileChooserParams.createIntent();
                } else {
                    intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                }
                startActivityForResult(intent, REQ_FILE_CHOOSER);
                return true;
            } catch (Exception e) {
                if (pendingFileChooserCallback != null) {
                    try {
                        pendingFileChooserCallback.onReceiveValue(null);
                    } catch (Exception ignored) {
                    }
                    pendingFileChooserCallback = null;
                }
                return false;
            }
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            runOnUiThread(() -> {
                boolean wantsAudio = false;
                for (String res : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                        wantsAudio = true;
                        break;
                    }
                }
                if (!wantsAudio) {
                    request.deny();
                    return;
                }
                if (hasAudioPermission()) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    if (pendingAudioRequest != null) {
                        pendingAudioRequest.deny();
                    }
                    pendingAudioRequest = request;
                    requestAudioPermissionIfMissing();
                }
            });
        }
    }

    private class MinaWebViewClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri == null
                    || !"https".equalsIgnoreCase(uri.getScheme())
                    || !APP_HOST.equalsIgnoreCase(uri.getHost())) {
                return null;
            }

            String rawPath = uri.getPath();
            if (VRM_LOCAL_PATH.equals(rawPath)) {
                File vrmFile = new File(getFilesDir(), VRM_FILE_NAME);
                if (!vrmFile.exists() || !vrmFile.isFile() || vrmFile.length() < 12) {
                    return notFoundResponse();
                }
                try {
                    FileInputStream fis = new FileInputStream(vrmFile);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Cache-Control", "no-store");
                    headers.put("Access-Control-Allow-Origin", "*");
                    headers.put("Content-Length", String.valueOf(vrmFile.length()));
                    return new WebResourceResponse("model/gltf-binary", null, 200, "OK", headers, fis);
                } catch (IOException e) {
                    return notFoundResponse();
                }
            }

            String assetPath = normalizeAssetPath(rawPath);
            if (assetPath == null) {
                return notFoundResponse();
            }

            try {
                InputStream stream = getAssets().open(assetPath);
                String mimeType = mimeTypeFor(assetPath);
                String encoding = isTextMime(mimeType) ? "UTF-8" : null;
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-cache");
                return new WebResourceResponse(mimeType, encoding, 200, "OK", headers, stream);
            } catch (IOException e) {
                return notFoundResponse();
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri == null) {
                return false;
            }
            if ("https".equalsIgnoreCase(uri.getScheme()) && APP_HOST.equalsIgnoreCase(uri.getHost())) {
                return false;
            }
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {
                // No browser or handler installed for external URI.
            }
            return true;
        }
    }

    private static String normalizeAssetPath(String rawPath) {
        if (rawPath == null || rawPath.isEmpty() || "/".equals(rawPath)) {
            return "index.html";
        }
        String path = rawPath;
        while (path.startsWith("/")) {
            path = path.substring(1);
        }
        if (path.isEmpty()) {
            return "index.html";
        }
        if (path.contains("..") || path.contains("\\")) {
            return null;
        }
        return path;
    }

    private static WebResourceResponse notFoundResponse() {
        return new WebResourceResponse(
                "text/plain",
                "UTF-8",
                404,
                "Not Found",
                null,
                new ByteArrayInputStream(new byte[0])
        );
    }

    private static String mimeTypeFor(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) {
            return "text/html";
        }
        if (lower.endsWith(".css")) {
            return "text/css";
        }
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
            return "application/javascript";
        }
        if (lower.endsWith(".json")) {
            return "application/json";
        }
        if (lower.endsWith(".png")) {
            return "image/png";
        }
        if (lower.endsWith(".svg")) {
            return "image/svg+xml";
        }
        if (lower.endsWith(".vrm") || lower.endsWith(".glb")) {
            return "model/gltf-binary";
        }
        return "application/octet-stream";
    }

    private static boolean isTextMime(String mimeType) {
        return mimeType.startsWith("text/")
                || "application/javascript".equals(mimeType)
                || "application/json".equals(mimeType)
                || "image/svg+xml".equals(mimeType);
    }
}
