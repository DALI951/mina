/* Mina app — standalone Gemini chat, TTS & Live Call, blank-slate local book,
   user-supplied API key gate, visualViewport keyboard lift, and GitHub Releases updater. */

(() => {
  "use strict";

  const LS = {
    book: "mina.book.v1",
    chat: "mina.chat.v1",
    apiKey: "mina.gemini.key.v1",
    voice: "mina.voice.v1",
    autoSpeak: "mina.autospeak.v1",
    vrmFraming: "mina.vrm.framing.v1",
  };
  const HISTORY_KEEP = 24;
  const MIN_TYPING_MS = 350;
  const VRM_IDB_KEY = "mina.avatar.vrm";
  const FRAMING_LABELS = {
    face: "Face",
    bust: "Bust",
    full: "Full",
  };

  const $ = (id) => document.getElementById(id);
  const chatEl = $("chat");
  const inputEl = $("input");
  const sendBtn = $("sendBtn");
  const drawer = $("drawer");
  const overlay = $("drawerOverlay");
  const callOverlay = $("callOverlay");
  const keyGateOverlay = $("keyGateOverlay");
  const vrmPreviewOverlay = $("vrmPreviewOverlay");

  const Gemini = window.MinaGemini;
  const VrmStage = window.VrmStage || null;
  const VOICES = window.MINA_VOICES || [{ id: "Aoede", label: "Aoede — Warm & breezy" }];

  const APP_VERSION =
    (window.MinaNative &&
      typeof window.MinaNative.getAppVersion === "function" &&
      window.MinaNative.getAppVersion()) ||
    window.MINA_APP_VERSION ||
    "1.1.1";
  const VERSION_CODE = Number(
    (window.MinaNative &&
      typeof window.MinaNative.getVersionCode === "function" &&
      window.MinaNative.getVersionCode()) ||
      window.MINA_VERSION_CODE ||
      6
  );
  const GITHUB_REPO = window.MINA_GITHUB_REPO || "DALI951/mina";

  let book = loadInitialBook();
  let history = loadJSON(LS.chat) || [];
  let bookRaw = "";
  let typingNow = false;
  let lastDate = "";
  let autoSpeak = localStorage.getItem(LS.autoSpeak) !== "0";
  let liveSession = null;
  let pendingUpdate = null;

  let vrmInfo = { exists: false, name: "", size: 0 };
  let vrmRevision = 0;
  let callVrmStage = null;
  let callVrmLoadedRevision = -1;
  let callVrmBlobUrl = null;
  let callHasActiveVrm = false;
  let callVrmLoadToken = 0;
  let previewVrmStage = null;
  let previewVrmBlobUrl = null;
  let previewVrmLoadToken = 0;
  let previewVoiceTesting = false;
  let previewVoiceTestToken = 0;
  let previewUnsubAudioLevel = null;
  let previewSynthTimer = null;

  /* ---------------- book & settings helpers ---------------- */

  function loadJSON(k) {
    try { return JSON.parse(localStorage.getItem(k)); } catch { return null; }
  }

  function cloneSeedBook() {
    const seed = window.MINA_SEED_BOOK;
    if (!seed) return { profile: [], tuning: [], moments: [], updatedAt: null };
    return {
      profile: Array.isArray(seed.profile) ? seed.profile.slice() : [],
      tuning: Array.isArray(seed.tuning) ? seed.tuning.slice() : [],
      moments: Array.isArray(seed.moments) ? seed.moments.slice() : [],
      updatedAt: seed.updatedAt || null,
    };
  }

  function loadInitialBook() {
    const stored = loadJSON(LS.book);
    if (stored && typeof stored === "object") {
      return {
        profile: Array.isArray(stored.profile) ? stored.profile : [],
        tuning: Array.isArray(stored.tuning) ? stored.tuning : [],
        moments: Array.isArray(stored.moments) ? stored.moments : [],
        updatedAt: stored.updatedAt || null,
      };
    }
    const seeded = cloneSeedBook();
    localStorage.setItem(LS.book, JSON.stringify(seeded));
    return seeded;
  }

  function saveBook() {
    book.updatedAt = new Date().toISOString();
    localStorage.setItem(LS.book, JSON.stringify(book));
  }

  function saveChat() {
    localStorage.setItem(LS.chat, JSON.stringify(history));
  }

  function formatBookRaw(b) {
    const parts = [];
    if (b.profile && b.profile.length) {
      parts.push("### ABOUT YOU\n" + b.profile.map((x) => "- " + x).join("\n"));
    }
    if (b.tuning && b.tuning.length) {
      parts.push("### HOW TO TREAT YOU\n" + b.tuning.map((x) => "- " + x).join("\n"));
    }
    if (b.moments && b.moments.length) {
      parts.push("### MEMORIES\n" + b.moments.map((x) => "- " + x).join("\n"));
    }
    return parts.join("\n\n");
  }

  function getApiKey() {
    return (localStorage.getItem(LS.apiKey) || "").trim();
  }

  function setApiKey(rawKey) {
    const trimmed = String(rawKey || "").trim();
    if (trimmed) {
      localStorage.setItem(LS.apiKey, trimmed);
    } else {
      localStorage.removeItem(LS.apiKey);
    }
    syncKeyUi();
  }

  function syncKeyUi() {
    const key = getApiKey();
    if ($("apiKeyInput")) {
      $("apiKeyInput").value = key;
    }
    if ($("apiKeyStatus")) {
      $("apiKeyStatus").textContent = key
        ? "Key saved locally on this device"
        : "No API key set — add one to chat or call Mina";
    }
  }

  function maskKeyPreview(key) {
    const clean = String(key || "").trim();
    if (!clean) return "";
    if (clean.length <= 6) return "••••";
    return "••••" + clean.slice(-4);
  }

  async function readClipboardText() {
    if (window.MinaNative && typeof window.MinaNative.readClipboard === "function") {
      try {
        const nativeText = window.MinaNative.readClipboard();
        if (typeof nativeText === "string") {
          return { ok: true, text: nativeText.trim() };
        }
      } catch { /* fall back to Web Clipboard API */ }
    }
    if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
      try {
        const webText = await navigator.clipboard.readText();
        return { ok: true, text: String(webText || "").trim() };
      } catch {
        return { ok: false, text: "" };
      }
    }
    return { ok: false, text: "" };
  }

  function updateGateKeyBadge() {
    const badge = $("gateKeyBadge");
    if (!badge) return;
    const val = ($("gateKeyInput").value || "").trim();
    if (val.length >= 10) {
      badge.textContent = "Ready · " + maskKeyPreview(val);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  function showKeyGate(message) {
    if (!keyGateOverlay) return;
    $("gateKeyInput").value = getApiKey();
    $("gateKeyInput").type = "password";
    $("gateToggleKeyBtn").textContent = "Show";
    if ($("gateKeyHint")) {
      $("gateKeyHint").textContent = "";
      $("gateKeyHint").hidden = true;
    }
    if (message) {
      $("gateKeyError").textContent = message;
      $("gateKeyError").hidden = false;
    } else {
      $("gateKeyError").textContent = "";
      $("gateKeyError").hidden = true;
    }
    updateGateKeyBadge();
    keyGateOverlay.hidden = false;
    keyGateOverlay.scrollTop = 0;
  }

  function hideKeyGate() {
    if (!keyGateOverlay) return;
    keyGateOverlay.hidden = true;
    $("gateKeyError").hidden = true;
    if ($("gateKeyHint")) $("gateKeyHint").hidden = true;
  }

  function ensureApiKey() {
    const key = getApiKey();
    if (!key) {
      showKeyGate("Paste your Gemini API key to start talking to Mina.");
      return "";
    }
    return key;
  }

  function getVoice() {
    const v = localStorage.getItem(LS.voice) || VOICES[0].id;
    return VOICES.some((item) => item.id === v) ? v : VOICES[0].id;
  }

  function setVoice(v) {
    localStorage.setItem(LS.voice, v);
    if ($("voiceSelect")) $("voiceSelect").value = v;
    if ($("callVoiceSelect")) $("callVoiceSelect").value = v;
    if (liveSession) liveSession.setVoice(v);
  }

  function populateVoiceSelect(el) {
    if (!el) return;
    el.innerHTML = "";
    VOICES.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.label;
      el.appendChild(opt);
    });
    el.value = getVoice();
  }

  /* ---------------- viewport & auto-expanding composer ---------------- */

  function scrollChatToBottom() {
    if (!chatEl) return;
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function syncViewportHeight() {
    const ih = window.innerHeight || 0;
    const vvh = window.visualViewport ? window.visualViewport.height : ih;
    // In Android WebView, MainActivity already resizes the WebView cleanly above the keyboard;
    // avoid double-subtracting visualViewport or collapsing to a blank tiny strip on transient frames.
    if (window.MinaNative) {
      if (ih >= 120) {
        document.documentElement.style.setProperty("--vvh", Math.round(ih) + "px");
      } else {
        document.documentElement.style.removeProperty("--vvh");
      }
    } else if (vvh >= 120) {
      document.documentElement.style.setProperty("--vvh", Math.round(vvh) + "px");
    }
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0);
    }
    scrollChatToBottom();
    setTimeout(scrollChatToBottom, 120);
    setTimeout(scrollChatToBottom, 300);
  }

  function resizeComposerInput() {
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewportHeight);
    window.visualViewport.addEventListener("scroll", syncViewportHeight);
  }
  window.addEventListener("resize", syncViewportHeight);
  inputEl.addEventListener("focus", syncViewportHeight);
  window.__onAndroidKeyboard = function () {
    syncViewportHeight();
  };

  /* ---------------- local memory book ---------------- */

  function pushEntry(category, text) {
    const key = category === "tuning" ? "tuning" : category === "moments" ? "moments" : "profile";
    book[key] = book[key] || [];
    if (!book[key].includes(text)) {
      book[key].push(text);
    }
    saveBook();
    bookRaw = formatBookRaw(book);
  }

  /* ---------------- rendering ---------------- */

  function fmtTime(d) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function dayLabel(d) {
    const today = new Date();
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  }

  function daySep(d) {
    const label = dayLabel(d);
    if (label === lastDate) return;
    lastDate = label;
    const el = document.createElement("div");
    el.className = "day-sep";
    el.textContent = label;
    chatEl.appendChild(el);
  }

  async function speakText(text, btn) {
    if (liveSession) return;
    const key = ensureApiKey();
    if (!key) return;
    document.querySelectorAll(".speak-btn.playing").forEach((b) => b.classList.remove("playing"));
    if (btn) btn.classList.add("playing");
    try {
      await Gemini.synthesizeSpeech({ apiKey: key, text, voiceName: getVoice() });
    } catch (err) {
      toast("Voice error: " + String(err.message || err).slice(0, 70));
    } finally {
      if (btn) btn.classList.remove("playing");
    }
  }

  function addBubble(text, who, when) {
    const d = when || new Date();
    daySep(d);
    const div = document.createElement("div");
    div.className = "msg " + who;

    const p = document.createElement("span");
    p.className = "msg-text";
    p.textContent = text;
    div.appendChild(p);

    const meta = document.createElement("div");
    meta.className = "msg-meta";

    if (who === "mina") {
      const spk = document.createElement("button");
      spk.type = "button";
      spk.className = "speak-btn";
      spk.setAttribute("aria-label", "Play Mina voice");
      spk.title = "Hear this message";
      spk.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
      spk.addEventListener("click", () => speakText(text, spk));
      meta.appendChild(spk);
    }

    const t = document.createElement("span");
    t.className = "time";
    t.textContent = fmtTime(d);
    meta.appendChild(t);

    div.appendChild(meta);
    chatEl.appendChild(div);
    scrollChatToBottom();
    if (who === "mina" && navigator.vibrate) navigator.vibrate(14);
    return div;
  }

  function showTyping() {
    const t = document.createElement("div");
    t.className = "typing";
    t.id = "typing";
    t.innerHTML = "<span></span><span></span><span></span>";
    chatEl.appendChild(t);
    scrollChatToBottom();
  }

  function hideTyping() {
    const t = $("typing");
    if (t) t.remove();
  }

  function toast(msg, ms = 3200) {
    const el = $("offlineToast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, ms);
  }

  /* ---------------- in-app GitHub Releases updater ---------------- */

  function compareSemver(a, b) {
    const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      const da = pa[i] || 0;
      const db = pb[i] || 0;
      if (da > db) return 1;
      if (da < db) return -1;
    }
    return 0;
  }

  function isNewerRelease(rel) {
    if (!rel || typeof rel !== "object") return false;
    const remoteCode = Number(rel.versionCode) || 0;
    if (remoteCode > VERSION_CODE) return true;
    if (rel.version && compareSemver(rel.version, APP_VERSION) > 0) return true;
    return false;
  }

  async function fetchGithubLatestRelease() {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error("GitHub release HTTP " + res.status);
    const data = await res.json();
    const version = String(data.tag_name || data.name || "").replace(/^v/i, "");
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const apkAsset = assets.find((a) => a && /\.apk$/i.test(a.name || ""));
    return {
      version,
      versionCode: 0,
      notes: data.body || "",
      apkUrl:
        (apkAsset && apkAsset.browser_download_url) ||
        `https://github.com/${GITHUB_REPO}/releases/download/v${version}/mina-v${version}.apk`,
    };
  }

  function revealUpdateUi(releaseInfo) {
    pendingUpdate = releaseInfo;
    const verLabel = "v" + (releaseInfo.version || "new");
    $("updateBannerText").textContent = `Mina ${verLabel} is available`;
    $("updateBanner").hidden = false;
    $("installUpdateBtn").hidden = false;
    $("updateStatusText").textContent =
      `Update ${verLabel} ready` + (releaseInfo.notes ? ` — ${releaseInfo.notes}` : "");
  }

  async function checkForUpdates({ silent = false } = {}) {
    const checkBtn = $("checkUpdateBtn");
    if (!silent) {
      $("updateStatusText").textContent = "Checking for updates...";
      if (checkBtn) checkBtn.disabled = true;
    }

    let releaseInfo = null;
    try {
      releaseInfo = await fetchGithubLatestRelease();
    } catch {
      releaseInfo = null;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }

    if (!releaseInfo || (!releaseInfo.version && !releaseInfo.versionCode)) {
      if (!silent) {
        $("updateStatusText").textContent = `Up to date (v${APP_VERSION})`;
        toast(`Mina is on v${APP_VERSION}`);
      }
      return false;
    }

    if (isNewerRelease(releaseInfo)) {
      revealUpdateUi(releaseInfo);
      if (!silent) {
        toast(`Mina v${releaseInfo.version} is available! Tap Install update`);
      }
      return true;
    }

    $("updateStatusText").textContent = `Up to date (v${APP_VERSION})`;
    $("installUpdateBtn").hidden = true;
    $("updateBanner").hidden = true;
    if (!silent) {
      toast(`Mina is up to date (v${APP_VERSION})`);
    }
    return false;
  }

  function triggerInstallUpdate() {
    if (!pendingUpdate) {
      checkForUpdates({ silent: false });
      return;
    }

    if (window.MinaNative && typeof window.MinaNative.installUpdate === "function") {
      $("updateProgressWrap").hidden = false;
      $("updateProgressBar").style.width = "8%";
      $("updateBannerBtn").disabled = true;
      $("installUpdateBtn").disabled = true;
      $("updateStatusText").textContent = "Downloading update...";
      $("updateBannerText").textContent = `Updating to v${pendingUpdate.version}...`;

      const payload = {
        version: pendingUpdate.version,
        versionCode: pendingUpdate.versionCode,
        apkUrl: pendingUpdate.apkUrl || "",
      };
      window.MinaNative.installUpdate(JSON.stringify(payload));
      return;
    }

    const targetUrl =
      pendingUpdate.apkUrl || `https://github.com/${GITHUB_REPO}/releases/latest`;
    window.open(targetUrl, "_blank");
  }

  window.__onMinaUpdateStatus = function (state, percent, message) {
    const pct = typeof percent === "number" ? Math.max(0, Math.min(100, percent)) : 0;
    $("updateProgressWrap").hidden = false;
    if (pct > 0) {
      $("updateProgressBar").style.width = pct + "%";
    }
    if (message) {
      $("updateStatusText").textContent = message;
      $("updateBannerText").textContent = message;
    }
    if (state === "error") {
      $("updateBannerBtn").disabled = false;
      $("installUpdateBtn").disabled = false;
      toast("Update failed: " + String(message || "try again").slice(0, 80));
    } else if (state === "done" || state === "installing") {
      $("updateProgressBar").style.width = "100%";
      $("updateBannerBtn").disabled = false;
      $("installUpdateBtn").disabled = false;
      if (message) toast(message);
    }
  };

  /* ---------------- drawer & settings ---------------- */

  function openDrawer() {
    renderBook();
    syncKeyUi();
    updateVrmUi();
    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
    overlay.hidden = false;
  }

  function closeDrawer() {
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
    overlay.hidden = true;
  }

  $("bookBtn").addEventListener("click", openDrawer);
  $("drawerClose").addEventListener("click", closeDrawer);
  overlay.addEventListener("click", closeDrawer);

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      ["you", "tuning", "moments", "settings"].forEach((name) => {
        $("tab-" + name).hidden = name !== tab.dataset.tab;
      });
    });
  });

  function renderBook() {
    renderList("youList", "youEmpty", book.profile, book.profile.length === 0);
    renderList("tuningList", "tuningEmpty", book.tuning, book.tuning.length === 0);
    renderList("momentsList", "momentsEmpty", book.moments, book.moments.length === 0);
  }

  function renderList(id, emptyId, items, isEmpty) {
    const ul = $(id);
    const empty = $(emptyId);
    empty.style.display = isEmpty ? "block" : "none";
    ul.innerHTML = "";
    items.slice().reverse().forEach((it) => {
      const li = document.createElement("li");
      li.textContent = it;
      ul.appendChild(li);
    });
  }

  function bindPasswordToggle(input, btn) {
    if (!input || !btn) return;
    btn.addEventListener("click", () => {
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.textContent = showing ? "Show" : "Hide";
    });
  }

  function initSettings() {
    $("appVersionLabel").textContent = "v" + APP_VERSION;
    $("updateStatusText").textContent = "Up to date (v" + APP_VERSION + ")";
    syncKeyUi();

    bindPasswordToggle($("gateKeyInput"), $("gateToggleKeyBtn"));
    bindPasswordToggle($("apiKeyInput"), $("toggleSettingsKeyBtn"));

    $("gateKeyInput").addEventListener("input", () => {
      updateGateKeyBadge();
      $("gateKeyError").hidden = true;
    });

    $("gateKeyInput").addEventListener("focus", () => {
      syncViewportHeight();
      setTimeout(() => {
        try { $("gateKeyInput").scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* ignore */ }
      }, 220);
    });

    $("gatePasteKeyBtn").addEventListener("click", async () => {
      const res = await readClipboardText();
      if (!res.ok) {
        $("gateKeyError").textContent = "Clipboard unavailable — tap the box and paste manually.";
        $("gateKeyError").hidden = false;
        $("gateKeyHint").hidden = true;
        return;
      }
      if (!res.text) {
        $("gateKeyError").textContent = "Your clipboard is empty. Copy your Gemini API key first.";
        $("gateKeyError").hidden = false;
        $("gateKeyHint").hidden = true;
        return;
      }
      $("gateKeyInput").value = res.text;
      $("gateKeyError").hidden = true;
      $("gateKeyHint").textContent = "Pasted key (" + maskKeyPreview(res.text) + ") — tap Start below.";
      $("gateKeyHint").hidden = false;
      updateGateKeyBadge();
    });

    $("pasteSettingsKeyBtn").addEventListener("click", async () => {
      const res = await readClipboardText();
      if (!res.ok) {
        toast("Clipboard unavailable — paste manually in the box");
        return;
      }
      if (!res.text) {
        toast("Clipboard is empty — copy your Gemini API key first");
        return;
      }
      $("apiKeyInput").value = res.text;
      $("apiKeyStatus").textContent = "Pasted (" + maskKeyPreview(res.text) + ") — tap Save key";
      toast("Pasted API key from clipboard");
    });

    $("gateStartBtn").addEventListener("click", () => {
      const val = ($("gateKeyInput").value || "").trim();
      if (val.length < 10) {
        $("gateKeyError").textContent = "Please paste a valid Gemini API key.";
        $("gateKeyError").hidden = false;
        return;
      }
      setApiKey(val);
      hideKeyGate();
      toast("API key saved — say hi to Mina!");
    });

    $("gateKeyInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        $("gateStartBtn").click();
      }
    });

    $("saveKeyBtn").addEventListener("click", () => {
      const val = ($("apiKeyInput").value || "").trim();
      if (val.length < 10) {
        toast("Please enter a valid Gemini API key");
        return;
      }
      setApiKey(val);
      hideKeyGate();
      toast("API key saved on this device");
    });

    $("clearKeyBtn").addEventListener("click", () => {
      setApiKey("");
      toast("API key cleared");
      closeDrawer();
      showKeyGate("Paste a Gemini API key to continue talking to Mina.");
    });

    populateVoiceSelect($("voiceSelect"));
    populateVoiceSelect($("callVoiceSelect"));

    $("voiceSelect").addEventListener("change", (e) => {
      setVoice(e.target.value);
    });
    $("callVoiceSelect").addEventListener("change", (e) => {
      setVoice(e.target.value);
    });

    $("previewVoiceBtn").addEventListener("click", async () => {
      const btn = $("previewVoiceBtn");
      btn.disabled = true;
      await speakText("Hey, I'm Mina. How does my voice sound to you?", null);
      btn.disabled = false;
    });

    $("pickVrmBtn").addEventListener("click", () => {
      triggerPickVrm();
    });
    $("previewVrmBtn").addEventListener("click", () => {
      openVrmPreview();
    });
    $("removeVrmBtn").addEventListener("click", () => {
      removeVrmModel();
    });
    $("vrmFileInput").addEventListener("change", handleBrowserVrmFileChange);
    $("callPickVrmBtn").addEventListener("click", () => {
      triggerPickVrm();
    });
    $("callFrameBtn").addEventListener("click", () => {
      if (!callVrmStage) return;
      const next = callVrmStage.cycleFraming();
      setSavedFraming(next);
    });
    $("vrmPreviewCloseBtn").addEventListener("click", closeVrmPreview);
    $("vrmPreviewFrameBtn").addEventListener("click", () => {
      if (!previewVrmStage) return;
      const next = previewVrmStage.cycleFraming();
      setSavedFraming(next);
    });
    $("vrmPreviewTestVoiceBtn").addEventListener("click", togglePreviewVoiceTest);
    updateVrmUi();

    $("checkUpdateBtn").addEventListener("click", () => {
      checkForUpdates({ silent: false });
    });
    $("installUpdateBtn").addEventListener("click", triggerInstallUpdate);
    $("updateBannerBtn").addEventListener("click", triggerInstallUpdate);

    $("exportBookBtn").addEventListener("click", async () => {
      const json = JSON.stringify(book, null, 2);
      const filename = "mina-book-" + new Date().toISOString().slice(0, 10) + ".json";
      if (window.MinaNative && typeof window.MinaNative.shareText === "function") {
        try {
          if (window.MinaNative.shareText(filename, json)) {
            toast("Choose where to save or share her book");
            return;
          }
        } catch { /* fall back below */ }
      }
      try {
        const blob = new Blob([json], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toast("Exported her book");
      } catch {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          try {
            await navigator.clipboard.writeText(json);
            toast("Copied her book JSON to clipboard");
            return;
          } catch { /* ignore */ }
        }
        toast("Could not export book on this browser");
      }
    });

    $("importBookBtn").addEventListener("click", () => {
      $("importBookFile").click();
    });

    $("importBookFile").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!parsed || typeof parsed !== "object") throw new Error("invalid json");
        book = {
          profile: Array.isArray(parsed.profile) ? parsed.profile.map(String) : [],
          tuning: Array.isArray(parsed.tuning) ? parsed.tuning.map(String) : [],
          moments: Array.isArray(parsed.moments) ? parsed.moments.map(String) : [],
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
        saveBook();
        bookRaw = formatBookRaw(book);
        renderBook();
        updateSubtitle();
        toast("Imported her book");
      } catch {
        toast("Could not read that book JSON file");
      }
    });

    $("clearChatBtn").addEventListener("click", () => {
      history = [];
      saveChat();
      chatEl.innerHTML = "";
      lastDate = "";
      greeting();
      closeDrawer();
      toast("Cleared chat bubbles — her book still remembers you");
    });

    updateAutoSpeakBtn();
    $("autoSpeakBtn").addEventListener("click", () => {
      autoSpeak = !autoSpeak;
      localStorage.setItem(LS.autoSpeak, autoSpeak ? "1" : "0");
      updateAutoSpeakBtn();
      if (!autoSpeak) Gemini.stopSpeech();
      toast(autoSpeak ? "Auto-speak on" : "Auto-speak off");
    });
  }

  function updateAutoSpeakBtn() {
    const btn = $("autoSpeakBtn");
    btn.classList.toggle("active", autoSpeak);
    btn.setAttribute("aria-pressed", autoSpeak ? "true" : "false");
  }

  /* ---------------- greeting & brain ---------------- */

  function greeting() {
    const firstRun = book.profile.length === 0;
    const d = new Date();
    if (firstRun && !history.length) {
      addBubble(
        "hey, i'm Mina ✨ my book is completely blank right now — i don't know anything about you yet, and i'd love to change that. what should i call you?",
        "mina",
        d
      );
    } else if (!history.length) {
      addBubble("hey, i'm right here — how's your day going?", "mina", d);
    } else {
      const last = book.updatedAt ? new Date(book.updatedAt) : null;
      if (last && last.toDateString() !== d.toDateString()) {
        addBubble("hey you — tell me about today?", "mina", d);
      }
    }
    updateSubtitle();
  }

  function updateSubtitle() {
    if (typingNow) {
      $("subtitle").textContent = "she's typing...";
      return;
    }
    $("subtitle").textContent =
      book.profile.length > 0 ? "she remembers you" : "she wants to know you";
  }

  function buildSystem() {
    const mem = bookRaw || formatBookRaw(book);
    return window.MINA_BRAIN
      .replace("{DATE}", new Date().toLocaleDateString([], { weekday: "long", year: "numeric", month: "long", day: "numeric" }))
      .replace("{MEMORY}", mem || "(the book is empty — she knows nothing yet)");
  }

  function applyRememberTags(rawText) {
    const { cleanedText, entries } = Gemini.parseRemember(Gemini.stripReasoning(rawText));
    for (const entry of entries) {
      pushEntry(entry.category, entry.text);
    }
    return cleanedText;
  }

  /* ---------------- text chat flow ---------------- */

  async function send(msg) {
    if (typingNow) return;
    const apiKey = ensureApiKey();
    if (!apiKey) return;

    typingNow = true;
    history.push({ role: "user", content: msg });
    const userBubble = addBubble(msg, "me");
    inputEl.value = "";
    inputEl.style.height = "auto";
    sendBtn.disabled = true;
    updateSubtitle();

    showTyping();
    const t0 = Date.now();
    let replyText = "";

    try {
      const res = await Gemini.generateReply({
        apiKey,
        systemInstruction: buildSystem(),
        history: history.slice(-HISTORY_KEEP),
      });
      replyText = res && res.text ? res.text : "";
      if (!replyText) throw new Error("empty reply");
    } catch (e) {
      toast("Connection hiccup — tap send to retry (" + String((e && e.message) || e).slice(0, 65) + ")");
      replyText = "";
    }

    const wait = Math.max(0, MIN_TYPING_MS - (Date.now() - t0));
    await new Promise((r) => setTimeout(r, wait));
    hideTyping();
    typingNow = false;
    updateSubtitle();

    if (replyText) {
      const cleaned = applyRememberTags(replyText);
      history.push({ role: "assistant", content: cleaned });
      saveChat();
      const bubble = addBubble(cleaned, "mina");
      updateSubtitle();
      if (autoSpeak) {
        const spkBtn = bubble.querySelector(".speak-btn");
        speakText(cleaned, spkBtn);
      }
    } else {
      history = history.slice(0, -1);
      saveChat();
      if (userBubble && userBubble.parentNode) {
        userBubble.remove();
      }
      if (!inputEl.value.trim()) {
        inputEl.value = msg;
        resizeComposerInput();
      }
    }
    sendBtn.disabled = !inputEl.value.trim();
  }

  function syncComposerState() {
    resizeComposerInput();
    sendBtn.disabled = !inputEl.value.trim() || typingNow;
  }

  inputEl.addEventListener("input", syncComposerState);
  inputEl.addEventListener("change", syncComposerState);
  inputEl.addEventListener("compositionend", syncComposerState);
  inputEl.addEventListener("keyup", syncComposerState);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && inputEl.value.trim() && !typingNow) {
      e.preventDefault();
      send(inputEl.value.trim());
    }
  });
  sendBtn.addEventListener("click", () => {
    if (inputEl.value.trim() && !typingNow) send(inputEl.value.trim());
  });

  /* ---------------- 3D VRoid (.vrm / .glb) avatar manager ---------------- */

  function hasNativeVrmBridge() {
    return Boolean(
      window.MinaNative &&
        typeof window.MinaNative.pickVrmModel === "function" &&
        typeof window.MinaNative.getVrmInfo === "function"
    );
  }

  function formatVrmSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) {
      return (n / (1024 * 1024)).toFixed(1) + " MB";
    }
    if (n >= 1024) {
      return Math.round(n / 1024) + " KB";
    }
    return n + " B";
  }

  function getSavedFraming() {
    const raw = (localStorage.getItem(LS.vrmFraming) || "bust").toLowerCase();
    return FRAMING_LABELS[raw] ? raw : "bust";
  }

  function setSavedFraming(mode) {
    const safe = FRAMING_LABELS[mode] ? mode : "bust";
    localStorage.setItem(LS.vrmFraming, safe);
    const label = FRAMING_LABELS[safe];
    $("callFrameBtn").textContent = label;
    $("vrmPreviewFrameBtn").textContent = label;
    return safe;
  }

  function isValidGlbHeader(buffer) {
    if (!buffer || buffer.byteLength < 12) return false;
    const b = new Uint8Array(buffer, 0, 4);
    return String.fromCharCode(b[0], b[1], b[2], b[3]) === "glTF";
  }

  function updateVrmUi() {
    const framingLabel = FRAMING_LABELS[getSavedFraming()];
    $("callFrameBtn").textContent = framingLabel;
    $("vrmPreviewFrameBtn").textContent = framingLabel;

    if (vrmInfo.exists) {
      $("vrmStatusLabel").textContent =
        vrmInfo.name + (vrmInfo.size > 0 ? " (" + formatVrmSize(vrmInfo.size) + ")" : "");
      $("pickVrmBtn").textContent = "Change .vrm";
      $("previewVrmBtn").hidden = false;
      $("removeVrmBtn").hidden = false;
    } else {
      $("vrmStatusLabel").textContent = "Heart avatar (no .vrm loaded)";
      $("pickVrmBtn").textContent = "Load .vrm model";
      $("previewVrmBtn").hidden = true;
      $("removeVrmBtn").hidden = true;
    }

    callOverlay.classList.toggle("has-vrm", callHasActiveVrm);
    $("callAvatar").hidden = callHasActiveVrm;
    $("callFrameBtn").hidden = !callHasActiveVrm;
    if (!callHasActiveVrm && $("callVrmLoading").hidden) {
      $("vrmCanvas").hidden = true;
    }
    if (!callOverlay.hidden && liveSession) {
      setCallUiState(liveSession.state);
    }
  }

  async function detectSavedVrm() {
    if (hasNativeVrmBridge()) {
      try {
        const raw = window.MinaNative.getVrmInfo();
        const parsed = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
        if (parsed && parsed.exists) {
          vrmInfo = {
            exists: true,
            name: String(parsed.name || "model.vrm"),
            size: Number(parsed.size) || 0,
          };
          vrmRevision++;
        } else {
          vrmInfo = { exists: false, name: "", size: 0 };
        }
      } catch {
        vrmInfo = { exists: false, name: "", size: 0 };
      }
      updateVrmUi();
      return;
    }

    if (VrmStage && typeof VrmStage.idbLoad === "function") {
      try {
        const rec = await VrmStage.idbLoad(VRM_IDB_KEY);
        if (rec && rec.data && rec.data.byteLength >= 12) {
          vrmInfo = {
            exists: true,
            name: String(rec.name || "model.vrm"),
            size: Number(rec.size) || rec.data.byteLength,
          };
          vrmRevision++;
        } else {
          vrmInfo = { exists: false, name: "", size: 0 };
        }
      } catch {
        vrmInfo = { exists: false, name: "", size: 0 };
      }
    }
    updateVrmUi();
  }

  async function resolveVrmLoadUrl() {
    if (hasNativeVrmBridge()) {
      return {
        url: "/__local/avatar.vrm?v=" + vrmRevision + "_" + Date.now(),
        blobUrl: null,
      };
    }
    if (VrmStage && typeof VrmStage.idbLoad === "function") {
      const rec = await VrmStage.idbLoad(VRM_IDB_KEY);
      if (rec && rec.data) {
        const blobUrl = URL.createObjectURL(
          new Blob([rec.data], { type: "model/gltf-binary" })
        );
        return { url: blobUrl, blobUrl };
      }
    }
    return null;
  }

  function revokeBlobUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }

  function disposeCallVrmStage() {
    callVrmLoadToken++;
    if (callVrmStage) {
      try {
        callVrmStage.dispose();
      } catch {
        /* ignore */
      }
      callVrmStage = null;
    }
    revokeBlobUrl(callVrmBlobUrl);
    callVrmBlobUrl = null;
    callVrmLoadedRevision = -1;
    callHasActiveVrm = false;
    $("callVrmLoading").hidden = true;
    $("vrmCanvas").hidden = true;
    updateVrmUi();
  }

  async function ensureCallVrmLoaded() {
    if (!vrmInfo.exists) {
      callHasActiveVrm = false;
      $("callVrmLoading").hidden = true;
      updateVrmUi();
      return false;
    }
    if (!VrmStage || !window.VrmVendor) {
      return false;
    }
    if (typeof VrmStage.isWebGLSupported === "function" && !VrmStage.isWebGLSupported()) {
      toast("3D avatar requires WebGL support on this device");
      return false;
    }

    if (callVrmStage && callVrmLoadedRevision === vrmRevision) {
      callHasActiveVrm = true;
      $("vrmCanvas").hidden = false;
      updateVrmUi();
      callVrmStage.setFraming(getSavedFraming(), true);
      callVrmStage.setState(liveSession ? liveSession.state : "connecting");
      callVrmStage.start();
      callVrmStage.resize();
      return true;
    }

    const token = ++callVrmLoadToken;
    const rev = vrmRevision;
    closeVrmPreview();
    $("vrmCanvas").hidden = false;
    $("callVrmLoading").hidden = false;

    let newBlobUrl = null;
    try {
      const resolved = await resolveVrmLoadUrl();
      if (!resolved || !resolved.url) {
        throw new Error("Saved .vrm model not found");
      }
      newBlobUrl = resolved.blobUrl;

      if (token !== callVrmLoadToken || callOverlay.hidden) {
        revokeBlobUrl(newBlobUrl);
        return false;
      }

      if (!callVrmStage) {
        callVrmStage = new VrmStage.VrmAvatarStage({
          canvas: $("vrmCanvas"),
          theme: "light",
          onTap: () => {
            if (liveSession && liveSession.state === "speaking") {
              if (navigator.vibrate) navigator.vibrate(10);
              liveSession.interrupt();
            }
          },
        });
      }

      callVrmStage.resize();
      await callVrmStage.loadFromUrl(resolved.url);

      if (token !== callVrmLoadToken) {
        revokeBlobUrl(newBlobUrl);
        return false;
      }

      revokeBlobUrl(callVrmBlobUrl);
      callVrmBlobUrl = newBlobUrl;
      newBlobUrl = null;
      callVrmLoadedRevision = rev;
      callVrmStage.setFraming(getSavedFraming(), true);
      callVrmStage.setState(liveSession ? liveSession.state : "connecting");

      if (callOverlay.hidden) {
        callVrmStage.pause();
        return false;
      }

      callHasActiveVrm = true;
      updateVrmUi();
      callVrmStage.start();
      callVrmStage.resize();
      return true;
    } catch (err) {
      revokeBlobUrl(newBlobUrl);
      if (token === callVrmLoadToken) {
        callHasActiveVrm = false;
        $("callVrmLoading").hidden = true;
        updateVrmUi();
        toast("Could not render 3D model: " + String((err && err.message) || err).slice(0, 70));
      }
      return false;
    } finally {
      if (token === callVrmLoadToken) {
        $("callVrmLoading").hidden = true;
        if (!callHasActiveVrm) {
          $("vrmCanvas").hidden = true;
        }
      }
    }
  }

  function triggerPickVrm() {
    if (hasNativeVrmBridge()) {
      try {
        window.MinaNative.pickVrmModel();
        return;
      } catch (err) {
        toast("Could not open picker: " + String((err && err.message) || err).slice(0, 65));
        return;
      }
    }
    $("vrmFileInput").click();
  }

  window.__onNativeVrmPicked = async function (ok, name, size, errMsg) {
    if (!ok) {
      const msg = String(errMsg || "").trim();
      if (msg && msg.toLowerCase() !== "cancelled") {
        toast(msg.slice(0, 95));
      }
      return;
    }
    vrmInfo = {
      exists: true,
      name: String(name || "model.vrm"),
      size: Number(size) || 0,
    };
    vrmRevision++;
    callVrmLoadedRevision = -1;
    updateVrmUi();
    toast("3D avatar ready: " + vrmInfo.name);
    if (!callOverlay.hidden) {
      await ensureCallVrmLoaded();
    } else if (!vrmPreviewOverlay.hidden) {
      await loadPreviewVrm();
    }
  };

  async function handleBrowserVrmFileChange(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    if (!VrmStage || typeof VrmStage.idbSave !== "function") {
      toast("3D avatar storage unavailable in this browser");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      if (!isValidGlbHeader(buf)) {
        toast("Invalid file — please choose a binary .vrm or .glb model");
        return;
      }
      await VrmStage.idbSave(VRM_IDB_KEY, buf, file.name);
      vrmInfo = {
        exists: true,
        name: file.name || "model.vrm",
        size: buf.byteLength,
      };
      vrmRevision++;
      callVrmLoadedRevision = -1;
      updateVrmUi();
      toast("3D avatar ready: " + vrmInfo.name);
      if (!callOverlay.hidden) {
        await ensureCallVrmLoaded();
      } else if (!vrmPreviewOverlay.hidden) {
        await loadPreviewVrm();
      }
    } catch (err) {
      toast("Could not save .vrm model: " + String((err && err.message) || err).slice(0, 70));
    }
  }

  async function removeVrmModel() {
    try {
      if (window.MinaNative && typeof window.MinaNative.clearVrmModel === "function") {
        window.MinaNative.clearVrmModel();
      } else if (VrmStage && typeof VrmStage.idbClear === "function") {
        await VrmStage.idbClear(VRM_IDB_KEY);
      }
    } catch {
      /* ignore cleanup errors */
    }
    vrmInfo = { exists: false, name: "", size: 0 };
    vrmRevision++;
    closeVrmPreview();
    disposeCallVrmStage();
    updateVrmUi();
    toast("Removed 3D avatar — using heart avatar");
  }

  function stopPreviewVoiceTest() {
    previewVoiceTestToken++;
    if (previewSynthTimer) {
      clearInterval(previewSynthTimer);
      previewSynthTimer = null;
    }
    if (previewVoiceTesting) {
      previewVoiceTesting = false;
      Gemini.stopSpeech();
    }
    const btn = $("vrmPreviewTestVoiceBtn");
    btn.textContent = "Test voice";
    btn.classList.remove("active");
    if (previewVrmStage) {
      previewVrmStage.setAudioLevel(0);
      previewVrmStage.setState("idle");
    }
  }

  function runSyntheticLipSyncTest() {
    if (previewSynthTimer) {
      clearInterval(previewSynthTimer);
      previewSynthTimer = null;
    }
    const startMs = Date.now();
    const durationMs = 2800;
    previewSynthTimer = setInterval(() => {
      if (!previewVoiceTesting || vrmPreviewOverlay.hidden) {
        stopPreviewVoiceTest();
        return;
      }
      const elapsed = Date.now() - startMs;
      if (elapsed >= durationMs) {
        stopPreviewVoiceTest();
        return;
      }
      const t = elapsed / 1000;
      const phrase = Math.sin(t * 2.2) > -0.35 ? 1 : 0.1;
      const syllable = 0.5 + 0.5 * Math.sin(t * 14.5 + Math.sin(t * 4.1));
      const level = Math.max(0, Math.min(1, phrase * (0.2 + 0.65 * syllable)));
      if (previewVrmStage) {
        previewVrmStage.setAudioLevel(level);
      }
    }, 40);
  }

  async function togglePreviewVoiceTest() {
    if (previewVoiceTesting) {
      stopPreviewVoiceTest();
      return;
    }
    previewVoiceTesting = true;
    const token = ++previewVoiceTestToken;
    const btn = $("vrmPreviewTestVoiceBtn");
    btn.textContent = "Stop test";
    btn.classList.add("active");
    if (previewVrmStage) {
      previewVrmStage.setState("speaking");
    }

    const key = getApiKey();
    if (!key) {
      toast("Testing lip-sync motion (add an API key to hear voice)");
      runSyntheticLipSyncTest();
      return;
    }

    try {
      await Gemini.synthesizeSpeech({
        apiKey: key,
        text: "Hey, I'm Mina. How do my voice and expressions look?",
        voiceName: getVoice(),
      });
      if (previewVoiceTesting && token === previewVoiceTestToken) {
        stopPreviewVoiceTest();
      }
    } catch {
      if (previewVoiceTesting && token === previewVoiceTestToken && !vrmPreviewOverlay.hidden) {
        toast("Voice unavailable — showing sample lip-sync");
        runSyntheticLipSyncTest();
      }
    }
  }

  async function loadPreviewVrm() {
    const token = ++previewVrmLoadToken;
    $("vrmPreviewModelName").textContent =
      vrmInfo.name + (vrmInfo.size > 0 ? " · " + formatVrmSize(vrmInfo.size) : "");
    $("vrmPreviewLoading").hidden = false;

    let newBlobUrl = null;
    try {
      const resolved = await resolveVrmLoadUrl();
      if (!resolved || !resolved.url) {
        throw new Error("No saved .vrm model found");
      }
      newBlobUrl = resolved.blobUrl;

      if (token !== previewVrmLoadToken || vrmPreviewOverlay.hidden) {
        revokeBlobUrl(newBlobUrl);
        return;
      }

      if (!previewVrmStage) {
        previewVrmStage = new VrmStage.VrmAvatarStage({
          canvas: $("vrmPreviewCanvas"),
          theme: "light",
        });
      }

      previewVrmStage.resize();
      await previewVrmStage.loadFromUrl(resolved.url);

      if (token !== previewVrmLoadToken || vrmPreviewOverlay.hidden) {
        revokeBlobUrl(newBlobUrl);
        return;
      }

      revokeBlobUrl(previewVrmBlobUrl);
      previewVrmBlobUrl = newBlobUrl;
      newBlobUrl = null;

      previewVrmStage.setFraming(getSavedFraming(), true);
      previewVrmStage.setState("idle");
      previewVrmStage.start();
      previewVrmStage.resize();
    } catch (err) {
      revokeBlobUrl(newBlobUrl);
      if (token === previewVrmLoadToken) {
        toast("Preview error: " + String((err && err.message) || err).slice(0, 75));
        closeVrmPreview();
      }
    } finally {
      if (token === previewVrmLoadToken) {
        $("vrmPreviewLoading").hidden = true;
      }
    }
  }

  async function openVrmPreview() {
    if (!vrmInfo.exists) {
      toast("Load a .vrm or .glb model first");
      return;
    }
    if (!VrmStage || !window.VrmVendor) {
      toast("3D avatar engine unavailable");
      return;
    }
    if (typeof VrmStage.isWebGLSupported === "function" && !VrmStage.isWebGLSupported()) {
      toast("3D preview requires WebGL support on this device");
      return;
    }

    // Keep mobile WebGL memory lean by releasing idle call stage before opening preview
    if (!liveSession && callVrmStage) {
      disposeCallVrmStage();
    }

    setSavedFraming(getSavedFraming());
    vrmPreviewOverlay.hidden = false;

    if (!previewUnsubAudioLevel && typeof Gemini.onAudioLevel === "function") {
      previewUnsubAudioLevel = Gemini.onAudioLevel((lvl) => {
        if (previewVrmStage && !vrmPreviewOverlay.hidden) {
          previewVrmStage.setAudioLevel(lvl);
        }
      });
    }

    await loadPreviewVrm();
  }

  function closeVrmPreview() {
    previewVrmLoadToken++;
    stopPreviewVoiceTest();
    if (previewUnsubAudioLevel) {
      previewUnsubAudioLevel();
      previewUnsubAudioLevel = null;
    }
    if (previewVrmStage) {
      try {
        previewVrmStage.dispose();
      } catch {
        /* ignore */
      }
      previewVrmStage = null;
    }
    revokeBlobUrl(previewVrmBlobUrl);
    previewVrmBlobUrl = null;
    $("vrmPreviewLoading").hidden = true;
    vrmPreviewOverlay.hidden = true;
  }

  /* ---------------- live call flow ---------------- */

  const CALL_LABELS = {
    connecting: "Connecting...",
    listening: "Listening...",
    speaking: "Mina is speaking · tap to interrupt",
    speakingHeart: "Mina is speaking · tap heart to interrupt",
    muted: "Muted",
    idle: "Ended",
  };

  function setCallUiState(state) {
    callOverlay.dataset.state = state;
    const statusText =
      state === "speaking"
        ? callHasActiveVrm
          ? CALL_LABELS.speaking
          : CALL_LABELS.speakingHeart
        : CALL_LABELS[state] || state;
    $("callStatus").textContent = statusText;
    $("callAvatar").style.cursor = state === "speaking" ? "pointer" : "";
    const isMuted = state === "muted" || (liveSession && liveSession.muted);
    $("callMuteBtn").setAttribute("aria-pressed", isMuted ? "true" : "false");
    $("callMuteLabel").textContent = isMuted ? "Unmute" : "Mute";
    if (callVrmStage) {
      callVrmStage.setState(state);
      if (state === "muted" || state === "connecting" || state === "idle") {
        callVrmStage.setAudioLevel(0);
      }
    }
  }

  async function startCall() {
    if (liveSession) return;
    const apiKey = ensureApiKey();
    if (!apiKey) return;

    closeVrmPreview();
    closeDrawer();
    $("callUserCaption").textContent = "";
    $("callMinaCaption").textContent = "";
    callOverlay.hidden = false;
    setCallUiState("connecting");
    if (vrmInfo.exists) {
      ensureCallVrmLoaded();
    } else {
      updateVrmUi();
    }

    const liveSystem =
      buildSystem() +
      "\n\nVOICE CALL MODE: You are on a live voice call with the user right now. Keep replies natural, conversational, and concise (1-3 sentences). Never read emojis, markdown, or [remember:] tags aloud.";

    liveSession = new Gemini.MinaLiveSession({
      apiKey,
      voiceName: getVoice(),
      systemInstruction: liveSystem,
      onState: (state) => {
        if (!callOverlay.hidden) setCallUiState(state);
      },
      onAudioLevel: (level) => {
        if (callVrmStage && !callOverlay.hidden) {
          callVrmStage.setAudioLevel(level);
        }
      },
      onUserTranscript: (_chunk, full) => {
        $("callUserCaption").textContent = full ? "You: " + full : "";
      },
      onMinaTranscript: (_chunk, full) => {
        const { cleanedText } = Gemini.parseRemember(full);
        $("callMinaCaption").textContent = cleanedText;
      },
      onTurnComplete: ({ userText, minaText }) => {
        if (userText) {
          history.push({ role: "user", content: userText });
          addBubble(userText, "me");
        }
        if (minaText) {
          const cleaned = applyRememberTags(minaText);
          if (cleaned) {
            history.push({ role: "assistant", content: cleaned });
            addBubble(cleaned, "mina");
          }
        }
        saveChat();
        updateSubtitle();
      },
      onError: (err) => {
        toast("Call error: " + String(err && err.message || err).slice(0, 80));
        endCall();
      },
    });

    try {
      await liveSession.start();
    } catch (err) {
      toast("Could not start call: " + String(err && err.message || err).slice(0, 80));
      endCall();
    }
  }

  function endCall() {
    if (liveSession) {
      const s = liveSession;
      liveSession = null;
      s.stop();
    }
    if (callVrmStage) {
      callVrmStage.setAudioLevel(0);
      callVrmStage.setState("idle");
      callVrmStage.pause();
    }
    $("callVrmLoading").hidden = true;
    callOverlay.hidden = true;
    setCallUiState("idle");
  }

  $("callBtn").addEventListener("click", startCall);
  $("callEndBtn").addEventListener("click", endCall);
  $("callAvatar").addEventListener("click", () => {
    if (liveSession && liveSession.state === "speaking") {
      if (navigator.vibrate) navigator.vibrate(10);
      liveSession.interrupt();
    }
  });
  $("callMuteBtn").addEventListener("click", () => {
    if (!liveSession) return;
    liveSession.setMuted(!liveSession.muted);
    $("callMuteBtn").setAttribute("aria-pressed", liveSession.muted ? "true" : "false");
    $("callMuteLabel").textContent = liveSession.muted ? "Unmute" : "Mute";
  });

  /* ---------------- Android hardware back bridge ---------------- */

  window.appBack = function () {
    if (vrmPreviewOverlay && !vrmPreviewOverlay.hidden) {
      closeVrmPreview();
      return true;
    }
    if (!callOverlay.hidden) {
      endCall();
      return true;
    }
    if (drawer.classList.contains("open")) {
      closeDrawer();
      return true;
    }
    return false;
  };

  /* ---------------- boot ---------------- */

  (function boot() {
    syncViewportHeight();
    initSettings();
    detectSavedVrm();
    bookRaw = formatBookRaw(book);
    if (history.length) {
      chatEl.innerHTML = "";
      lastDate = "";
      history.slice(-40).forEach((m) => {
        addBubble(m.content, m.role === "user" ? "me" : "mina");
      });
      scrollChatToBottom();
    }
    greeting();
    if (!getApiKey()) {
      showKeyGate();
    }
    setTimeout(() => {
      checkForUpdates({ silent: true });
    }, 1000);
  })();
})();
