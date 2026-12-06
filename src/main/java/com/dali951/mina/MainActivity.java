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
import android.provider.Settings;
import android.util.Base64;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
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
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import javax.net.ssl.HttpsURLConnection;

public class MainActivity extends Activity {
    private static final String APP_HOST = "mina.androidplatform.net";
    private static final String START_URL = "https://" + APP_HOST + "/";
    private static final String APP_VERSION = "1.0.1";
    private static final int APP_VERSION_CODE = 2;
    private static final int REQ_RECORD_AUDIO = 1001;
    private static final int TTS_SAMPLE_RATE = 24000;
    private static final int MIC_SAMPLE_RATE = 16000;

    private FrameLayout rootLayout;
    private WebView web;
    private PermissionRequest pendingAudioRequest;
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

    private final Object micLock = new Object();
    private volatile boolean micRunning = false;
    private volatile boolean pendingNativeMicStart = false;
    private AudioRecord audioRecord = null;
    private AcousticEchoCanceler echoCanceler = null;
    private NoiseSuppressor noiseSuppressor = null;
    private Thread micThread = null;

    private volatile boolean pendingApkInstall = false;
    private int systemBarsBottom = 0;
    private int lastNotifiedKeyboardHeight = 0;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#FAF6F2"));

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
    }

    @TargetApi(30)
    private void applyEdgeToEdgeInsets() {
        rootLayout.setOnApplyWindowInsetsListener((view, windowInsets) -> {
            Insets sysBars = windowInsets.getInsets(WindowInsets.Type.systemBars());
            systemBarsBottom = sysBars.bottom;
            Insets bars = windowInsets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.ime()
            );
            rootLayout.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            if (web != null) {
                web.requestLayout();
            }
            return WindowInsets.CONSUMED;
        });
    }

    private void attachKeyboardLayoutListener() {
        rootLayout.getViewTreeObserver().addOnGlobalLayoutListener(new ViewTreeObserver.OnGlobalLayoutListener() {
            @Override
            public void onGlobalLayout() {
                if (rootLayout == null || web == null) {
                    return;
                }
                Rect rect = new Rect();
                rootLayout.getWindowVisibleDisplayFrame(rect);
                int screenHeight = rootLayout.getRootView().getHeight();
                if (screenHeight <= 0) {
                    return;
                }
                int keyboardHeight = screenHeight - rect.bottom;
                if (keyboardHeight > screenHeight * 0.15) {
                    if (rootLayout.getPaddingBottom() < keyboardHeight) {
                        rootLayout.setPadding(
                                rootLayout.getPaddingLeft(),
                                rootLayout.getPaddingTop(),
                                rootLayout.getPaddingRight(),
                                keyboardHeight
                        );
                        web.requestLayout();
                    }
                    if (keyboardHeight != lastNotifiedKeyboardHeight) {
                        lastNotifiedKeyboardHeight = keyboardHeight;
                        web.evaluateJavascript("window.__onAndroidKeyboard && window.__onAndroidKeyboard(" + keyboardHeight + ")", null);
                    }
                } else {
                    if (Build.VERSION.SDK_INT < 30 && rootLayout.getPaddingBottom() > 0) {
                        rootLayout.setPadding(
                                rootLayout.getPaddingLeft(),
                                rootLayout.getPaddingTop(),
                                rootLayout.getPaddingRight(),
                                0
                        );
                        web.requestLayout();
                    } else if (Build.VERSION.SDK_INT >= 30 && lastNotifiedKeyboardHeight > 0 && rootLayout.getPaddingBottom() > systemBarsBottom) {
                        rootLayout.setPadding(
                                rootLayout.getPaddingLeft(),
                                rootLayout.getPaddingTop(),
                                rootLayout.getPaddingRight(),
                                systemBarsBottom
                        );
                        web.requestLayout();
                    }
                    if (lastNotifiedKeyboardHeight != 0) {
                        lastNotifiedKeyboardHeight = 0;
                        web.evaluateJavascript("window.__onAndroidKeyboard && window.__onAndroidKeyboard(0)", null);
                    }
                }
            }
        });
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
            speakerTailUntilMs = System.currentTimeMillis() + 120L;
        }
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
        if (isHeadsetConnected()) {
            return false;
        }
        long now = System.currentTimeMillis();
        synchronized (audioTrackLock) {
            if (activeAudioTrack != null
                    && activeAudioTrack.getState() == AudioTrack.STATE_INITIALIZED
                    && totalPcmFramesWritten > 0) {
                long head = activeAudioTrack.getPlaybackHeadPosition() & 0xFFFFFFFFL;
                if (head != lastPlaybackHead) {
                    lastPlaybackHead = head;
                    lastPlaybackAdvanceMs = now;
                }
                if (head < totalPcmFramesWritten
                        && (now - lastPlaybackAdvanceMs < 350L || now - lastPcmWriteMs < 350L)) {
                    speakerTailUntilMs = now + 450L;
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
                                Arrays.fill(buf, 0, validBytes, (byte) 0);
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
        public void playAudioBase64(final String b64, final String mimeType) {
            stopInternalAudio();
            final long gen = audioGeneration;
            audioExecutor.execute(() -> {
                if (gen != audioGeneration || b64 == null || b64.isEmpty()) {
                    return;
                }
                try {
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
                        speakerTailUntilMs = System.currentTimeMillis() + 450L;
                        int written = 0;
                        int chunkSize = 4096;
                        while (written < pcmLength && gen == audioGeneration) {
                            int toWrite = Math.min(chunkSize, pcmLength - written);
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
                                        speakerTailUntilMs = lastPcmWriteMs + 450L;
                                    }
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (gen == audioGeneration) {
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
        }

        @JavascriptInterface
        public void playPcmChunk(final String b64, final int sampleRate) {
            final long gen = audioGeneration;
            final int rate = (sampleRate >= 8000 && sampleRate <= 96000) ? sampleRate : TTS_SAMPLE_RATE;
            audioExecutor.execute(() -> {
                if (gen != audioGeneration || b64 == null || b64.isEmpty()) {
                    return;
                }
                try {
                    byte[] pcm = Base64.decode(b64, Base64.DEFAULT);
                    int pcmLength = pcm.length & ~1;
                    if (pcmLength <= 0 || gen != audioGeneration) {
                        return;
                    }
                    AudioTrack track = ensureStreamingAudioTrack(rate);
                    if (track == null) {
                        return;
                    }
                    speakerTailUntilMs = System.currentTimeMillis() + 450L;
                    int offset = 0;
                    int chunkSize = 4096;
                    while (offset < pcmLength && gen == audioGeneration) {
                        int toWrite = Math.min(chunkSize, pcmLength - offset);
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
                                    speakerTailUntilMs = lastPcmWriteMs + 450L;
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
            });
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

            String assetPath = normalizeAssetPath(uri.getPath());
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
        return "application/octet-stream";
    }

    private static boolean isTextMime(String mimeType) {
        return mimeType.startsWith("text/")
                || "application/javascript".equals(mimeType)
                || "application/json".equals(mimeType)
                || "image/svg+xml".equals(mimeType);
    }
}
