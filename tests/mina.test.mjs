import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const brain = require(path.join(ROOT, "www", "js", "mina-brain.js"));
const gemini = require(path.join(ROOT, "www", "js", "gemini.js"));
const vrmStage = require(path.join(ROOT, "www", "js", "vrm-stage.js"));

test("stripReasoning strips <think>...</think> and unclosed tags", () => {
  assert.equal(
    gemini.stripReasoning("<think>internal thoughts</think>Hey there!"),
    "Hey there!"
  );
  assert.equal(
    gemini.stripReasoning("<thinking>step 1\nstep 2</thinking>\n\nHow was your day?"),
    "How was your day?"
  );
  assert.equal(
    gemini.stripReasoning("<think>unclosed reasoning still here"),
    "unclosed reasoning still here"
  );
  assert.equal(gemini.stripReasoning("plain reply"), "plain reply");
});

test("cleanForSpeech strips markdown, code blocks, links, remember tags, and emojis", () => {
  const raw = [
    "<think>secret</think>",
    "# Hey friend ✨",
    "Check **this** _out_ `const x = 1`.",
    "```js\nconsole.log('hi');\n```",
    "Look at [my site](https://example.com/test) and https://example.org/abc",
    "[remember: profile — prefers concise voice replies]",
  ].join("\n");

  const spoken = gemini.cleanForSpeech(raw);
  assert.ok(!spoken.includes("secret"));
  assert.ok(!spoken.includes("#"));
  assert.ok(!spoken.includes("*"));
  assert.ok(!spoken.includes("_"));
  assert.ok(!spoken.includes("`"));
  assert.ok(!spoken.includes("https://"));
  assert.ok(!spoken.includes("✨"));
  assert.ok(!spoken.includes("[remember:"));
  assert.ok(spoken.includes("Hey friend"));
  assert.ok(spoken.includes("Check this out const x = 1."));
  assert.ok(spoken.includes("my site"));
});

test("parseRemember extracts profile, tuning, and moment tags cleanly", () => {
  const reply = [
    "Good night, get some rest.",
    "[remember: profile — loves coffee and hiking]",
    "[remember: tuning — keep voice lines short]",
    "[remember: moment — first live voice call together]",
  ].join("\n");

  const { cleanedText, entries } = gemini.parseRemember(reply);
  assert.equal(cleanedText, "Good night, get some rest.");
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], {
    type: "profile",
    category: "profile",
    text: "loves coffee and hiking",
  });
  assert.deepEqual(entries[1], {
    type: "tuning",
    category: "tuning",
    text: "keep voice lines short",
  });
  assert.deepEqual(entries[2], {
    type: "moment",
    category: "moments",
    text: "first live voice call together",
  });
});

test("float32ToPcm16Base64 & pcm16Base64ToFloat32 round-trip accuracy", () => {
  const input = new Float32Array([0, 0.5, -0.5, 0.25, -0.25, 0.9, -0.9, 1, -1]);
  const b64 = gemini.float32ToPcm16Base64(input);
  assert.equal(typeof b64, "string");
  assert.ok(b64.length > 0);

  const output = gemini.pcm16Base64ToFloat32(b64);
  assert.equal(output.length, input.length);
  for (let i = 0; i < input.length; i++) {
    assert.ok(
      Math.abs(output[i] - input[i]) < 1e-4,
      `sample ${i}: expected ~${input[i]}, got ${output[i]}`
    );
  }
});

test("FALLBACK_MODELS puts fast gemini-3.5-flash first and TTS_MODELS has 4 models", () => {
  assert.ok(Array.isArray(gemini.FALLBACK_MODELS));
  assert.equal(gemini.FALLBACK_MODELS[0], "gemini-3.5-flash");

  assert.ok(Array.isArray(gemini.TTS_MODELS));
  assert.equal(gemini.TTS_MODELS.length, 4);
  assert.equal(gemini.TTS_MODELS[0], "gemini-3.8-flash-tts");
  assert.ok(gemini.TTS_MODELS.includes("gemini-3.8-flash-lite-tts"));
});

test("ZERO personal memory & ZERO embedded API key across Mina", () => {
  assert.equal(brain.MINA_DEFAULT_KEY, undefined);
  assert.equal(brain.MINA_APP_VERSION, "1.1.1");
  assert.equal(brain.MINA_VERSION_CODE, 6);
  assert.equal(brain.MINA_GITHUB_REPO, "DALI951/mina");

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "1.1.1");

  assert.equal(brain.MINA_SEED_BOOK.profile.length, 0);
  assert.equal(brain.MINA_SEED_BOOK.tuning.length, 0);
  assert.equal(brain.MINA_SEED_BOOK.moments.length, 0);
  assert.deepEqual(brain.MINA_SEED_BOOK, {
    profile: [],
    tuning: [],
    moments: [],
    updatedAt: null,
  });

  assert.ok(Array.isArray(brain.MINA_VOICES) && brain.MINA_VOICES.length === 7);

  function collectAllFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(ROOT, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (
          entry.name === "keystore" ||
          entry.name === ".git" ||
          entry.name === "node_modules" ||
          entry.name === "build" ||
          entry.name === "dist" ||
          entry.name === "tests"
        ) {
          continue;
        }
        collectAllFiles(full, out);
      } else {
        if (entry.name.toLowerCase().endsWith(".png")) continue;
        out.push({ full, rel });
      }
    }
    return out;
  }

  const allFiles = collectAllFiles(ROOT);
  assert.ok(allFiles.length >= 15, `Expected to audit all project files, found ${allFiles.length}`);
  assert.ok(allFiles.some((f) => f.rel === "www/js/vrm-stage.js"), "Privacy scan must include www/js/vrm-stage.js");
  assert.ok(allFiles.some((f) => f.rel === "www/js/vrm-vendor.js"), "Privacy scan must include www/js/vrm-vendor.js");

  const forbiddenPatterns = [
    /AQ\.Ab8RN6/i,
    /AIza[0-9A-Za-z_-]{20,}/,
    /\bDali\b/i,
    /\bTunisia\b/i,
    /\bBen Arous\b/i,
    /\bSwitzerland\b/i,
    /\bLuna\b/i,
    /\bSAMU\b/i,
    /\b190\b/,
    /\b197\b/,
  ];

  for (const { full, rel } of allFiles) {
    const content = fs.readFileSync(full, "utf8");
    for (const pat of forbiddenPatterns) {
      assert.doesNotMatch(
        content,
        pat,
        `Forbidden personal/key/branding pattern ${pat} found in ${rel}`
      );
    }
  }

  assert.equal(fs.existsSync(path.join(ROOT, "serve.js")), false, "serve.js must not exist in standalone Mina");
});

test("MinaLiveSession setup includes NO_INTERRUPTION default, START_OF_ACTIVITY_INTERRUPTS barge-in, uses realtimeInput.audio, gates auto-greeting/headset/isSpeakerBusy, and bypasses only when allowSpeakerBargeIn === true", async () => {
  const geminiSrc = fs.readFileSync(path.join(ROOT, "www", "js", "gemini.js"), "utf8");
  assert.ok(!geminiSrc.includes("mediaChunks"), "www/js/gemini.js must not use deprecated mediaChunks");

  const sentPayloads = [];
  const origWS = globalThis.WebSocket;
  const origMinaNative = globalThis.MinaNative;
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      setTimeout(() => {
        if (this.onopen) this.onopen();
      }, 0);
    }
    send(data) {
      sentPayloads.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = FakeWebSocket;
  delete globalThis.MinaNative;
  try {
    const session = new gemini.MinaLiveSession({
      apiKey: "test-key",
      voiceName: "Aoede",
      systemInstruction: "You are Mina.",
    });

    await session.start();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].setup.model, "models/gemini-3.8-live");
    assert.equal(
      sentPayloads[0].setup.realtimeInputConfig.activityHandling,
      "NO_INTERRUPTION"
    );
    assert.equal(
      sentPayloads[0].setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity,
      "START_SENSITIVITY_LOW"
    );
    assert.equal(
      sentPayloads[0].setup.realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity,
      "END_SENSITIVITY_LOW"
    );
    assert.equal(
      sentPayloads[0].setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs,
      650
    );

    await session._handleServerMessage({ setupComplete: {} });
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1].clientContent.turnComplete, true);
    assert.match(sentPayloads[1].clientContent.turns[0].parts[0].text, /Greet them warmly/i);

    const speechSamples = new Float32Array(320);
    for (let i = 0; i < speechSamples.length; i++) {
      speechSamples[i] = i % 2 === 0 ? 0.45 : -0.45;
    }
    const nonSilentPcmB64 = gemini.float32ToPcm16Base64(speechSamples);

    // 1. Immediately echo-gated right after setupComplete auto-greeting triggers
    assert.equal(session.state, "speaking");
    assert.equal(session.modelGeneratingAudio, true);
    assert.ok(session.echoTailUntilMs > Date.now());
    assert.equal(session.isEchoGated(), true);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.ok(
      gemini.pcm16Base64ToFloat32(sentPayloads.at(-1).realtimeInput.audio.data).every((s) => s === 0),
      "Expected all-zero PCM immediately after setupComplete auto-greeting"
    );

    // 2. While speaking, mic PCM is zeroed
    session._setState("speaking");
    assert.equal(session.isEchoGated(), true);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.ok(
      gemini.pcm16Base64ToFloat32(sentPayloads.at(-1).realtimeInput.audio.data).every((s) => s === 0)
    );

    // 3. When native isSpeakerBusy() returns true, gate remains active even after JS timers/tail clear
    session._setState("listening");
    session.modelGeneratingAudio = false;
    session.echoTailUntilMs = Date.now() - 5;
    let speakerBusy = true;
    const echoGateCalls = [];
    globalThis.MinaNative = {
      isHeadsetConnected: () => false,
      isSpeakerBusy: () => speakerBusy,
      setEchoGateEnabled: (enabled) => echoGateCalls.push(enabled),
    };
    assert.equal(session.isEchoGated(), true);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.ok(
      gemini.pcm16Base64ToFloat32(sentPayloads.at(-1).realtimeInput.audio.data).every((s) => s === 0),
      "Expected all-zero PCM while native isSpeakerBusy() is true"
    );

    // 4. After speaker is idle and tail expired, real PCM passes through
    speakerBusy = false;
    assert.equal(session.isEchoGated(), false);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.equal(sentPayloads.at(-1).realtimeInput.audio.data, nonSilentPcmB64);

    // 5. interrupt() without native stopAudio un-gates immediately
    delete globalThis.MinaNative;
    session._setState("speaking");
    session.modelGeneratingAudio = true;
    session.echoTailUntilMs = Date.now() + 5000;
    session.interrupt();
    assert.equal(session.state, "listening");
    assert.equal(session.isEchoGated(), false);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.equal(sentPayloads.at(-1).realtimeInput.audio.data, nonSilentPcmB64);

    // 6. Headset/Bluetooth connected MUST NOT automatically bypass the echo gate
    globalThis.MinaNative = {
      isHeadsetConnected: () => true,
      isSpeakerBusy: () => false,
      setEchoGateEnabled: (enabled) => echoGateCalls.push(enabled),
    };
    session._setState("speaking");
    assert.equal(session.isEchoGated(), true);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.ok(
      gemini.pcm16Base64ToFloat32(sentPayloads.at(-1).realtimeInput.audio.data).every((s) => s === 0),
      "Headset/Bluetooth connection must NOT automatically bypass speaker echo gate"
    );

    // 7. ONLY allowSpeakerBargeIn === true bypasses the echo gate
    session.setAllowSpeakerBargeIn(true);
    assert.equal(echoGateCalls.at(-1), false);
    assert.equal(session.isEchoGated(), false);
    assert.equal(session.sendMicPcmBase64(nonSilentPcmB64), true);
    assert.equal(sentPayloads.at(-1).realtimeInput.audio.data, nonSilentPcmB64);

    session.stop();

    // 8. allowSpeakerBargeIn: true sends START_OF_ACTIVITY_INTERRUPTS in setup frame
    const bargeInIdx = sentPayloads.length;
    const bargeInSession = new gemini.MinaLiveSession({
      apiKey: "test-key",
      voiceName: "Aoede",
      systemInstruction: "You are Mina.",
      allowSpeakerBargeIn: true,
    });
    await bargeInSession.start();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      sentPayloads[bargeInIdx].setup.realtimeInputConfig.activityHandling,
      "START_OF_ACTIVITY_INTERRUPTS"
    );
    bargeInSession.stop();
  } finally {
    globalThis.WebSocket = origWS;
    if (origMinaNative === undefined) {
      delete globalThis.MinaNative;
    } else {
      globalThis.MinaNative = origMinaNative;
    }
  }
});

test("DOM integrity, API key gate, warm ivory theme, autoSpeak ON, and auto-expanding textarea", () => {
  const appJs = fs.readFileSync(path.join(ROOT, "www", "js", "app.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "www", "index.html"), "utf8");
  const styleCss = fs.readFileSync(path.join(ROOT, "www", "css", "style.css"), "utf8");

  assert.match(indexHtml, /<textarea\b[^>]*\bid=["']input["'][^>]*>/i);
  assert.doesNotMatch(appJs, /inputEl\.blur\(\)/);
  assert.match(appJs, /visualViewport/);
  assert.match(appJs, /let\s+autoSpeak\s*=\s*localStorage\.getItem\(LS\.autoSpeak\)\s*!==\s*["']0["']/);
  assert.match(appJs, /Mina is speaking · tap heart to interrupt/);
  assert.match(appJs, /liveSession\.interrupt\(\)/);
  assert.match(appJs, /function\s+speakText[\s\S]*?if\s*\(\s*liveSession\s*\)\s*return;/);
  assert.match(styleCss, /#FAF6F2/i);
  assert.match(styleCss, /#E15B64/i);

  const htmlIds = new Set();
  for (const m of indexHtml.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
    htmlIds.add(m[1]);
  }
  const dynamicIds = new Set();
  for (const m of appJs.matchAll(/\.id\s*=\s*["']([^"']+)["']/g)) {
    dynamicIds.add(m[1]);
  }
  const referencedIds = new Set();
  for (const m of appJs.matchAll(/(?:\$|getElementById)\(\s*["']([^"']+)["']\s*\)/g)) {
    referencedIds.add(m[1]);
  }

  for (const id of referencedIds) {
    assert.ok(
      htmlIds.has(id) || dynamicIds.has(id),
      `DOM id "${id}" referenced in www/js/app.js is missing from www/index.html`
    );
  }

  for (const requiredId of [
    "keyGateOverlay",
    "gateKeyInput",
    "gateKeyBadge",
    "gateToggleKeyBtn",
    "gatePasteKeyBtn",
    "gateKeyHint",
    "gateStartBtn",
    "apiKeyInput",
    "pasteSettingsKeyBtn",
    "saveKeyBtn",
    "clearKeyBtn",
    "tab-you",
    "tab-tuning",
    "tab-moments",
    "tab-settings",
    "callOverlay",
    "callAvatar",
    "callMinaCaption",
    "vrmCanvas",
    "pickVrmBtn",
    "removeVrmBtn",
    "previewVrmBtn",
    "callPickVrmBtn",
    "callFrameBtn",
    "vrmPreviewOverlay",
  ]) {
    assert.ok(htmlIds.has(requiredId), `Expected #${requiredId} in www/index.html`);
  }

  assert.match(indexHtml, /<label\s+for=["']gateKeyInput["']/i, "API key gate must have explicit visible label");
  assert.match(styleCss, /\.key-gate-overlay[\s\S]*?overflow-y:\s*auto/i, "API key gate overlay must scroll when keyboard opens");
  assert.match(styleCss, /-webkit-touch-callout:\s*default/i, "Inputs must allow native Android touch callout / paste");
  assert.match(appJs, /MinaNative\.readClipboard/);
  assert.match(appJs, /window\.scrollTo\(0,\s*0\)/);
  assert.match(appJs, /compositionend/);
});

test("Android integrity: keystore/mina.jks, build.gradle v1.1.1, MinaNative, VRM bridge, clipboard bridge, safe IME insets, STREAM_MUSIC, synchronous echo gate, and light status bar", () => {
  const keystorePath = path.join(ROOT, "keystore", "mina.jks");
  assert.ok(fs.existsSync(keystorePath), "keystore/mina.jks must exist");
  assert.ok(fs.statSync(keystorePath).size > 500, "keystore/mina.jks must be non-empty");

  const buildGradle = fs.readFileSync(path.join(ROOT, "build.gradle"), "utf8");
  assert.match(buildGradle, /namespace\s+'com\.dali951\.mina'/);
  assert.match(buildGradle, /applicationId\s+'com\.dali951\.mina'/);
  assert.match(buildGradle, /versionCode\s+6\b/);
  assert.match(buildGradle, /versionName\s+'1\.1\.1'/);
  assert.match(buildGradle, /keystore\/mina\.jks/);

  const manifest = fs.readFileSync(path.join(ROOT, "src", "main", "AndroidManifest.xml"), "utf8");
  assert.match(manifest, /com\.dali951\.mina\.fileprovider/);
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
  assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(manifest, /hardwareAccelerated="true"/);

  const stylesXml = fs.readFileSync(path.join(ROOT, "src", "main", "res", "values", "styles.xml"), "utf8");
  assert.match(stylesXml, /windowLightStatusBar">true</);

  const mainActivity = fs.readFileSync(
    path.join(ROOT, "src", "main", "java", "com", "dali951", "mina", "MainActivity.java"),
    "utf8"
  );
  assert.match(mainActivity, /package com\.dali951\.mina;/);
  assert.match(mainActivity, /APP_VERSION\s*=\s*"1\.1\.1"/);
  assert.match(mainActivity, /APP_VERSION_CODE\s*=\s*6\b/);
  assert.match(mainActivity, /mina\.androidplatform\.net/);
  assert.match(mainActivity, /addJavascriptInterface\(new MinaNativeBridge\(\),\s*"MinaNative"\)/);
  assert.match(mainActivity, /pickVrmModel/);
  assert.match(mainActivity, /getVrmInfo/);
  assert.match(mainActivity, /clearVrmModel/);
  assert.match(mainActivity, /\/__local\/avatar\.vrm/);
  assert.match(mainActivity, /onShowFileChooser/);
  assert.match(mainActivity, /__onMinaAudioLevel/);
  assert.match(mainActivity, /public String readClipboard\s*\(\s*\)/);
  assert.match(mainActivity, /ClipboardManager/);
  assert.match(mainActivity, /setDecorFitsSystemWindows\(false\)/);
  assert.match(mainActivity, /IME_FLAG_NO_EXTRACT_UI/);
  assert.match(mainActivity, /IME_FLAG_NO_FULLSCREEN/);
  assert.match(mainActivity, /alreadyTrimmedBottom/);
  assert.match(mainActivity, /coveredBottom/);
  assert.match(mainActivity, /sameOrientation/);
  assert.match(mainActivity, /onConfigurationChanged/);
  assert.match(mainActivity, /shouldGateMicForSpeakerEcho\s*\(\s*\)/);
  const gateMethodMatch = mainActivity.match(
    /private\s+boolean\s+shouldGateMicForSpeakerEcho\s*\(\s*\)\s*\{[\s\S]*?\n    \}/
  );
  assert.ok(gateMethodMatch, "shouldGateMicForSpeakerEcho method body must be present");
  assert.doesNotMatch(
    gateMethodMatch[0],
    /if\s*\(\s*isHeadsetConnected\s*\(\s*\)\s*\)/,
    "shouldGateMicForSpeakerEcho must NOT bypass echo gate via if (isHeadsetConnected())"
  );
  assert.match(mainActivity, /pendingPcmTasks/);
  assert.match(mainActivity, /queuedAudioEndMs/);
  assert.match(mainActivity, /public\s+boolean\s+isSpeakerBusy\s*\(\s*\)/);
  assert.match(mainActivity, /public\s+void\s+setEchoGateEnabled\s*\(\s*boolean\b/);
  assert.match(mainActivity, /flushChunksRemaining/);
  assert.match(mainActivity, /getPlaybackHeadPosition\s*\(\s*\)/);
  assert.match(mainActivity, /AudioManager\.STREAM_MUSIC/);
  assert.match(mainActivity, /#FAF6F2/i);
});

test("VRM bundle syntax, lip-sync weights & computePcm16Rms", () => {
  const vendorPath = path.join(ROOT, "www", "js", "vrm-vendor.js");
  const stagePath = path.join(ROOT, "www", "js", "vrm-stage.js");
  assert.ok(fs.existsSync(vendorPath), "www/js/vrm-vendor.js must exist");
  assert.ok(fs.existsSync(stagePath), "www/js/vrm-stage.js must exist");
  assert.ok(fs.statSync(vendorPath).size > 100_000, "vrm-vendor.js must be non-empty bundle");
  assert.ok(fs.statSync(stagePath).size > 1_000, "vrm-stage.js must be non-empty");

  execFileSync(process.execPath, ["--check", vendorPath], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", stagePath], { stdio: "pipe" });

  const silentWeights = vrmStage.computeLipSyncWeights(0, 0);
  for (const [k, v] of Object.entries(silentWeights)) {
    assert.ok(Math.abs(v) < 1e-3, `Expected silent weight ${k} ~0, got ${v}`);
  }
  const loudWeights = vrmStage.computeLipSyncWeights(0.8, 0.5);
  assert.ok(
    loudWeights.aa > 0 && loudWeights.aa <= 1,
    `Expected positive aa weight in (0, 1], got ${loudWeights.aa}`
  );

  const silence = new Float32Array(256);
  assert.equal(gemini.computePcm16Rms(silence), 0);

  const sine = new Float32Array(480);
  for (let i = 0; i < sine.length; i++) {
    sine[i] = 0.8 * Math.sin((2 * Math.PI * 440 * i) / 24000);
  }
  const sineRms = gemini.computePcm16Rms(sine);
  assert.ok(sineRms > 0.3, `Expected loud sine RMS > 0.3, got ${sineRms}`);
});
