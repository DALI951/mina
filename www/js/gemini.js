/* Mina Gemini client — fast text generation with model fallback + thinkingBudget: 0
   + 10s per-model timeout + native Android HTTP bridge, TTS playback,
   Gemini Live bidirectional WebSocket audio, and pure audio/text helpers.
   Exposed on window.MinaGemini in browsers and module.exports in Node. */

(function (root) {
  "use strict";

  const BASE_REST = "https://generativelanguage.googleapis.com/v1beta";
  const LIVE_WS_URL =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

  const FALLBACK_MODELS = [
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.8-flash",
  ];
  const TTS_MODELS = [
    "gemini-3.8-flash-tts",
    "gemini-3.8-flash-lite-tts",
    "gemini-3.1-flash-tts-preview",
    "gemini-2.5-flash-preview-tts",
  ];
  const TTS_MODEL = TTS_MODELS[0];
  const LIVE_MODEL = "models/gemini-3.8-live";
  const RETRY_STATUSES = new Set([400, 404, 408, 429, 500, 502, 503, 504]);
  const MODEL_TIMEOUT_MS = 10000;

  /* ---------------- Native Android HTTP Bridge ---------------- */

  const pendingNativeHttp = new Map();
  let nativeReqSeq = 0;

  root.__onMinaNativeHttp = function (reqId, status, responseText) {
    const entry = pendingNativeHttp.get(String(reqId));
    if (!entry) return;
    pendingNativeHttp.delete(String(reqId));

    const numStatus = Number(status) || 0;
    const textStr =
      typeof responseText === "string"
        ? responseText
        : responseText != null
        ? JSON.stringify(responseText)
        : "";

    if (numStatus <= 0) {
      const err = new Error(textStr || "Native HTTP transport error");
      err.status = 503;
      entry.reject(err);
      return;
    }

    entry.resolve({
      ok: numStatus >= 200 && numStatus < 300,
      status: numStatus,
      text: async () => textStr,
      json: async () => JSON.parse(textStr || "{}"),
    });
  };

  function hasNativeHttpBridge() {
    return Boolean(
      root.MinaNative && typeof root.MinaNative.httpPost === "function"
    );
  }

  function nativeHttpPostFetch(url, options = {}) {
    return new Promise((resolve, reject) => {
      const reqId = "mina_http_" + ++nativeReqSeq + "_" + Date.now();
      const signal = options && options.signal;

      if (signal && signal.aborted) {
        const err = new Error("Request aborted");
        err.code = "ETIMEDOUT";
        err.status = 408;
        reject(err);
        return;
      }

      let onAbort = null;
      if (signal && typeof signal.addEventListener === "function") {
        onAbort = () => {
          pendingNativeHttp.delete(reqId);
          const err = new Error("Request timed out");
          err.code = "ETIMEDOUT";
          err.status = 408;
          reject(err);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      pendingNativeHttp.set(reqId, {
        resolve: (res) => {
          if (signal && onAbort && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          resolve(res);
        },
        reject: (err) => {
          if (signal && onAbort && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          reject(err);
        },
      });

      try {
        const bodyStr =
          options && typeof options.body === "string"
            ? options.body
            : options && options.body != null
            ? JSON.stringify(options.body)
            : "{}";
        root.MinaNative.httpPost(reqId, String(url), bodyStr);
      } catch (err) {
        pendingNativeHttp.delete(reqId);
        if (root.fetch) {
          root.fetch(url, options).then(resolve, reject);
        } else {
          reject(err);
        }
      }
    });
  }

  function getEffectiveFetch(fetchFn) {
    if (typeof fetchFn === "function") return fetchFn;
    if (hasNativeHttpBridge()) {
      return async (url, options = {}) => {
        try {
          return await nativeHttpPostFetch(url, options);
        } catch (err) {
          if (err && err.code === "ETIMEDOUT") throw err;
          if (typeof root.fetch === "function") {
            return root.fetch(url, options);
          }
          throw err;
        }
      };
    }
    return root.fetch;
  }

  function fetchWithTimeout(doFetch, url, options, timeoutMs) {
    const ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : MODEL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const controller =
        typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = setTimeout(() => {
        if (controller) {
          try {
            controller.abort();
          } catch {
            /* ignore */
          }
        }
        const err = new Error(`Model request timed out after ${ms}ms`);
        err.code = "ETIMEDOUT";
        err.status = 408;
        reject(err);
      }, ms);

      const reqOpts = controller
        ? Object.assign({}, options, { signal: controller.signal })
        : options;

      Promise.resolve()
        .then(() => doFetch(url, reqOpts))
        .then(
          (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
    });
  }

  /* ---------------- pure helpers ---------------- */

  /** Strip model reasoning (<think>...</think> / <thinking>...</thinking>) from text. */
  function stripReasoning(raw) {
    const str = String(raw == null ? "" : raw);
    const closeRe = /<\/think(?:ing)?>/gi;
    let lastEnd = -1;
    let m;
    while ((m = closeRe.exec(str)) !== null) {
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd !== -1) {
      return str.slice(lastEnd).trim();
    }
    return str.replace(/^\s*<think(?:ing)?>\s*/i, "").trim();
  }

  /** Extract [remember: type — text] tags and return cleaned text + structured entries. */
  function parseRemember(raw) {
    const str = String(raw == null ? "" : raw);
    const re = /\[remember:\s*([a-z]+)\s*(?:[-\u2013\u2014]+)\s*([^\]]+)\]/gi;
    const entries = [];
    let m;
    while ((m = re.exec(str)) !== null) {
      const rawType = m[1].toLowerCase().trim();
      const text = m[2].trim();
      if (!text) continue;
      let category = "profile";
      if (rawType === "tuning") category = "tuning";
      else if (rawType === "moment" || rawType === "moments") category = "moments";
      entries.push({ type: rawType, category, text });
    }
    const cleanedText = str
      .replace(re, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { cleanedText, entries };
  }

  /** Strip reasoning, remember tags, markdown, links, and emojis so speech sounds natural. */
  function cleanForSpeech(raw) {
    const withoutThink = stripReasoning(raw);
    const { cleanedText } = parseRemember(withoutThink);
    return cleanedText
      .replace(/```[\s\S]*?```/g, " code block. ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s*/gm, "")
      .replace(/^\s{0,3}[-*+]\s+/gm, "")
      .replace(/[*_~>|]/g, "")
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu, "")
      .replace(/https?:\/\/\S+/g, " link ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    }
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    if (!clean) return new Uint8Array(0);
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(clean, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  /** Convert Float32Array samples [-1, 1] into little-endian PCM16 base64. */
  function float32ToPcm16Base64(f32) {
    if (!f32 || !f32.length) return "";
    const buf = new ArrayBuffer(f32.length * 2);
    const view = new DataView(buf);
    for (let i = 0; i < f32.length; i++) {
      let s = f32[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      const val = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      view.setInt16(i * 2, val, true);
    }
    return bytesToBase64(new Uint8Array(buf));
  }

  /** Convert little-endian PCM16 base64 into Float32Array [-1, 1]. */
  function pcm16Base64ToFloat32(b64) {
    const bytes = base64ToBytes(b64);
    const count = Math.floor(bytes.length / 2);
    const out = new Float32Array(count);
    const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
    for (let i = 0; i < count; i++) {
      const val = view.getInt16(i * 2, true);
      out[i] = val < 0 ? val / 32768 : val / 32767;
    }
    return out;
  }

  /** Linearly resample mono Float32Array from fromRate to toRate. */
  function resampleFloat32(input, fromRate, toRate) {
    if (!input || !input.length || !fromRate || !toRate || fromRate === toRate) {
      return input instanceof Float32Array ? input : new Float32Array(input || 0);
    }
    const ratio = fromRate / toRate;
    const outLen = Math.max(1, Math.round(input.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] || 0;
      const b = input[Math.min(idx + 1, input.length - 1)] || 0;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  /** Compute normalized root-mean-square amplitude [0, 1] for Float32 (or Int16) PCM samples. */
  function computePcm16Rms(f32) {
    if (!f32 || !f32.length) return 0;
    const isInt16 = typeof Int16Array !== "undefined" && f32 instanceof Int16Array;
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i < f32.length; i++) {
      const raw = f32[i];
      if (!Number.isFinite(raw)) continue;
      const s = isInt16 ? raw / 32768 : raw;
      sumSq += s * s;
      count++;
    }
    if (count === 0) return 0;
    const rms = Math.sqrt(sumSq / count);
    if (!Number.isFinite(rms) || rms <= 0) return 0;
    return rms > 1 ? 1 : rms;
  }

  const audioLevelListeners = new Set();

  function emitAudioLevel(level) {
    const num = Number(level);
    const clamped = Number.isFinite(num) ? (num < 0 ? 0 : num > 1 ? 1 : num) : 0;
    for (const fn of audioLevelListeners) {
      try {
        fn(clamped);
      } catch {
        /* ignore */
      }
    }
  }

  function onAudioLevel(listener) {
    if (typeof listener !== "function") return () => {};
    audioLevelListeners.add(listener);
    return () => {
      audioLevelListeners.delete(listener);
    };
  }

  root.__onMinaAudioLevel = function (level) {
    emitAudioLevel(level);
  };

  /* ---------------- Gemini REST: text generation ---------------- */

  function buildGeminiContents(history) {
    const contents = [];
    for (const msg of history || []) {
      const text = String((msg && msg.content) || "").trim();
      if (!text) continue;
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts[0].text += "\n" + text;
      } else {
        contents.push({ role, parts: [{ text }] });
      }
    }
    if (!contents.length) {
      contents.push({ role: "user", parts: [{ text: "hi" }] });
    } else if (contents[0].role === "model") {
      contents.unshift({ role: "user", parts: [{ text: "(conversation resumed)" }] });
    }
    return contents;
  }

  function extractCandidateText(data) {
    const cand = data && data.candidates && data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const text = parts
      .filter((p) => p && !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    return stripReasoning(text);
  }

  function buildGenerationBody(contents, systemInstruction, includeThinking) {
    const generationConfig = {
      temperature: 0.9,
      maxOutputTokens: 1500,
    };
    if (includeThinking) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const body = {
      contents,
      generationConfig,
    };
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: String(systemInstruction) }] };
    }
    return body;
  }

  /** Generate a reply from Gemini using fast non-thinking config, 10s per-model timeout, and fallback model chain. */
  async function generateReply({ apiKey, systemInstruction, history, fetchFn, models, timeoutMs }) {
    const doFetch = getEffectiveFetch(fetchFn);
    if (!doFetch) throw new Error("fetch unavailable");
    if (!apiKey) {
      const err = new Error("Missing Gemini API key");
      err.code = "NO_API_KEY";
      throw err;
    }

    const chain = Array.isArray(models) && models.length ? models : FALLBACK_MODELS;
    const contents = buildGeminiContents(history);
    const perModelTimeout =
      typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : MODEL_TIMEOUT_MS;

    let lastError = null;
    for (const model of chain) {
      const url = `${BASE_REST}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const isLite = /-lite\b/i.test(String(model));
      let includeThinking = !isLite;

      for (let attempt = 0; attempt < 2; attempt++) {
        const body = buildGenerationBody(contents, systemInstruction, includeThinking);
        let res;
        try {
          res = await fetchWithTimeout(
            doFetch,
            url,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
            perModelTimeout
          );
        } catch (netErr) {
          lastError = netErr;
          break;
        }

        if (res.ok) {
          const data = await res.json();
          const text = extractCandidateText(data);
          if (!text) {
            const err = new Error(`Empty response from ${model}`);
            err.status = 502;
            err.model = model;
            lastError = err;
            break;
          }
          return { text, model };
        }

        if (res.status === 400 && includeThinking && attempt === 0) {
          includeThinking = false;
          continue;
        }

        let detail = "";
        try {
          const errJson = await res.json();
          detail = (errJson && errJson.error && errJson.error.message) || JSON.stringify(errJson);
        } catch {
          if (typeof res.text === "function") {
            detail = await res.text().catch(() => "");
          }
        }

        const err = new Error(`Gemini ${model} (${res.status}): ${String(detail).slice(0, 160)}`);
        err.status = res.status;
        err.model = model;
        lastError = err;

        if (RETRY_STATUSES.has(res.status)) {
          break;
        }
        throw err;
      }
    }

    throw lastError || new Error("All Gemini models failed");
  }

  /* ---------------- Gemini REST: TTS playback ---------------- */

  let activeTts = null;
  let sharedAudioCtx = null;

  function getAudioContextClass() {
    return root.AudioContext || root.webkitAudioContext || null;
  }

  function getOrCreateSharedAudioContext() {
    const AudioCtx = getAudioContextClass();
    if (!AudioCtx) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      try {
        sharedAudioCtx = new AudioCtx({ sampleRate: 24000 });
      } catch {
        sharedAudioCtx = new AudioCtx();
      }
    }
    if (sharedAudioCtx.state === "suspended" && typeof sharedAudioCtx.resume === "function") {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  }

  function setupAudioUnlockListeners() {
    if (!root.document || typeof root.document.addEventListener !== "function") return;
    const unlock = () => {
      const ctx = getOrCreateSharedAudioContext();
      if (ctx && ctx.state === "suspended" && typeof ctx.resume === "function") {
        ctx.resume().catch(() => {});
      }
    };
    for (const evt of ["pointerdown", "touchstart", "keydown"]) {
      root.document.addEventListener(evt, unlock, { passive: true });
    }
  }
  setupAudioUnlockListeners();

  /** Parse RIFF WAV header or raw 16-bit PCM into { samples: Float32Array, sampleRate: number }. */
  function parseWavOrPcm16(bytes, b64, mimeType) {
    const mime = String(mimeType || "audio/wav");
    if (
      bytes &&
      bytes.length >= 44 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const headerRate = view.getUint32(24, true);
      const sampleRate = headerRate >= 8000 && headerRate <= 96000 ? headerRate : 24000;
      let dataOffset = 44;
      let pos = 12;
      while (pos + 8 <= bytes.length && pos < 256) {
        const chunkSize = view.getUint32(pos + 4, true);
        if (
          bytes[pos] === 0x64 &&
          bytes[pos + 1] === 0x61 &&
          bytes[pos + 2] === 0x74 &&
          bytes[pos + 3] === 0x61
        ) {
          dataOffset = pos + 8;
          break;
        }
        if (pos + 8 + chunkSize > bytes.length) break;
        pos += 8 + chunkSize;
      }
      const pcmBytes = bytes.subarray(Math.min(dataOffset, bytes.length));
      const samples = pcm16Base64ToFloat32(bytesToBase64(pcmBytes));
      return { samples, sampleRate };
    }
    if (/pcm|l16|wav/i.test(mime)) {
      const rateMatch = /rate=(\d+)/i.exec(mime);
      const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
      const samples = pcm16Base64ToFloat32(b64);
      return { samples, sampleRate };
    }
    return null;
  }

  function stopSpeech() {
    if (root.MinaNative && typeof root.MinaNative.stopAudio === "function") {
      try {
        root.MinaNative.stopAudio();
      } catch {
        /* ignore */
      }
    }
    emitAudioLevel(0);
    if (!activeTts) return;
    const current = activeTts;
    activeTts = null;
    if (current.levelTimer) {
      clearInterval(current.levelTimer);
    }
    try {
      current.source && current.source.stop();
    } catch {
      /* already stopped */
    }
    try {
      current.source && current.source.disconnect && current.source.disconnect();
    } catch {
      /* ignore */
    }
    if (typeof current.resolve === "function") {
      try {
        current.resolve();
      } catch {
        /* ignore */
      }
    }
  }

  async function playInlineAudio(inlineData) {
    stopSpeech();
    const mime = String((inlineData && inlineData.mimeType) || "audio/wav");
    const b64 = inlineData && inlineData.data;
    if (!b64) throw new Error("Empty audio payload");

    const bytes = base64ToBytes(b64);
    const parsed = parseWavOrPcm16(bytes, b64, mime);
    const durationMs = parsed
      ? Math.max(250, Math.ceil((parsed.samples.length / parsed.sampleRate) * 1000))
      : Math.max(400, Math.ceil((bytes.length / (24000 * 2)) * 1000));

    // 1. Native Android AudioTrack playback
    if (root.MinaNative && typeof root.MinaNative.playAudioBase64 === "function") {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          emitAudioLevel(0);
          if (activeTts && activeTts.resolve === finish) {
            activeTts = null;
          }
          resolve({ played: true, native: true, durationMs });
        };
        const timer = setTimeout(finish, durationMs + 1500);
        activeTts = { resolve: finish };
        root.__onMinaNativeAudioDone = finish;
        try {
          root.MinaNative.playAudioBase64(b64, mime);
        } catch {
          finish();
        }
      });
    }

    // 2. Shared unlocked Web Audio fallback
    const ctx = getOrCreateSharedAudioContext();
    if (!ctx) {
      return {
        played: false,
        samples: parsed ? parsed.samples.length : 0,
        sampleRate: parsed ? parsed.sampleRate : 24000,
        bytes: bytes.length,
      };
    }
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      await ctx.resume();
    }

    let audioBuffer;
    if (parsed) {
      audioBuffer = ctx.createBuffer(1, Math.max(1, parsed.samples.length), parsed.sampleRate);
      if (typeof audioBuffer.copyToChannel === "function") {
        audioBuffer.copyToChannel(parsed.samples, 0);
      } else if (typeof audioBuffer.getChannelData === "function") {
        audioBuffer.getChannelData(0).set(parsed.samples);
      }
    } else {
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      audioBuffer = await ctx.decodeAudioData(copy);
    }

    return new Promise((resolve) => {
      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);
      const startTime = typeof ctx.currentTime === "number" ? ctx.currentTime : 0;
      const channelSamples =
        parsed && parsed.samples
          ? parsed.samples
          : typeof audioBuffer.getChannelData === "function"
          ? audioBuffer.getChannelData(0)
          : null;
      const bufRate = audioBuffer.sampleRate || (parsed ? parsed.sampleRate : 24000);
      const winLen = Math.max(128, Math.round(bufRate * 0.04));
      let levelTimer = null;
      if (channelSamples && channelSamples.length && audioLevelListeners.size > 0) {
        const pushSlice = () => {
          const elapsed = Math.max(0, (ctx.currentTime || 0) - startTime);
          const startIdx = Math.floor(elapsed * bufRate);
          if (startIdx >= channelSamples.length) {
            emitAudioLevel(0);
            return;
          }
          const endIdx = Math.min(channelSamples.length, startIdx + winLen);
          const rms = computePcm16Rms(channelSamples.subarray(startIdx, endIdx));
          emitAudioLevel(Math.min(1, rms * 2.0));
        };
        pushSlice();
        levelTimer = setInterval(pushSlice, 40);
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (levelTimer) {
          clearInterval(levelTimer);
          levelTimer = null;
        }
        emitAudioLevel(0);
        if (activeTts && activeTts.source === source) {
          activeTts = null;
        }
        resolve({ played: true, native: false, durationMs });
      };
      activeTts = { ctx, source, levelTimer, resolve: finish };
      source.onended = finish;
      source.start(0);
    });
  }

  /** Synthesize speech with Gemini TTS model fallback chain and play via native AudioTrack or shared AudioContext. */
  async function synthesizeSpeech({ apiKey, text, voiceName, fetchFn, models }) {
    const spokenText = cleanForSpeech(text);
    if (!spokenText) return null;

    const doFetch = getEffectiveFetch(fetchFn);
    if (!doFetch) throw new Error("fetch unavailable");
    if (!apiKey) {
      const err = new Error("Missing Gemini API key");
      err.code = "NO_API_KEY";
      throw err;
    }

    const chain = Array.isArray(models) && models.length ? models : TTS_MODELS;
    const prompts = [spokenText, "Say warmly: " + spokenText];
    let lastError = null;

    for (const model of chain) {
      const url = `${BASE_REST}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

      for (let attempt = 0; attempt < prompts.length; attempt++) {
        const body = {
          contents: [{ role: "user", parts: [{ text: prompts[attempt] }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voiceName || "Aoede",
                },
              },
            },
          },
        };

        let res;
        try {
          res = await fetchWithTimeout(
            doFetch,
            url,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
            15000
          );
        } catch (netErr) {
          lastError = netErr;
          break;
        }

        if (!res.ok) {
          let detail = "";
          try {
            const errJson = await res.json();
            detail = (errJson && errJson.error && errJson.error.message) || JSON.stringify(errJson);
          } catch {
            if (typeof res.text === "function") {
              detail = await res.text().catch(() => "");
            }
          }
          const err = new Error(`TTS ${model} (${res.status}): ${String(detail).slice(0, 160)}`);
          err.status = res.status;
          err.model = model;
          lastError = err;
          if (RETRY_STATUSES.has(res.status)) {
            break;
          }
          throw err;
        }

        const data = await res.json();
        const cand = data && data.candidates && data.candidates[0];
        const parts = (cand && cand.content && cand.content.parts) || [];
        const audioPart = parts.find((p) => p && p.inlineData && p.inlineData.data);
        if (audioPart) {
          const byteLen = base64ToBytes(audioPart.inlineData.data).length;
          await playInlineAudio(audioPart.inlineData);
          return {
            ok: true,
            model,
            mimeType: audioPart.inlineData.mimeType || "audio/wav",
            bytes: byteLen,
            data: audioPart.inlineData.data,
          };
        }

        const finishReason = (cand && cand.finishReason) || "OTHER";
        lastError = new Error(`TTS ${model} returned no audio (finishReason: ${finishReason})`);
      }
    }

    throw lastError || new Error("TTS response contained no audio");
  }

  /* ---------------- Gemini Live WebSocket Session ---------------- */

  class MinaLiveSession {
    constructor(opts = {}) {
      this.apiKey = opts.apiKey || "";
      this.voiceName = opts.voiceName || "Aoede";
      this.systemInstruction = opts.systemInstruction || "";
      this.onState = opts.onState || (() => {});
      this.onUserTranscript = opts.onUserTranscript || (() => {});
      this.onMinaTranscript = opts.onMinaTranscript || (() => {});
      this.onTurnComplete = opts.onTurnComplete || (() => {});
      this.onAudioChunk = opts.onAudioChunk || (() => {});
      this.onAudioLevel = typeof opts.onAudioLevel === "function" ? opts.onAudioLevel : (() => {});
      this.onError = opts.onError || (() => {});
      this._unsubAudioLevel = null;
      this._webLevelTimers = new Set();

      this.ws = null;
      this.micStream = null;
      this.micCtx = null;
      this.micSource = null;
      this.micProc = null;
      this.micGain = null;
      this.usingNativeMic = false;
      this.playCtx = null;
      this.nextPlayTime = 0;
      this.activeSources = new Set();
      this.nativeSpeakTimer = null;
      this.nativePlayEndTime = 0;
      this.audioChunkCount = 0;
      this.allowSpeakerBargeIn = Boolean(opts.allowSpeakerBargeIn);
      this.modelGeneratingAudio = false;
      this.echoTailUntilMs = 0;
      this.ignoringModelTurn = false;
      this._silentPcmCache = new Map();

      this.muted = false;
      this.stopped = false;
      this.setupDone = false;
      this.state = "idle";
      this.userTurnBuf = "";
      this.minaTurnBuf = "";
    }

    _setState(next) {
      if (this.state === next) return;
      this.state = next;
      try { this.onState(next); } catch { /* ignore */ }
    }

    async start() {
      if (!this.apiKey) throw new Error("Missing Gemini API key");
      const WS = root.WebSocket;
      if (!WS) throw new Error("WebSocket unavailable");

      stopSpeech();
      this.stopped = false;
      this.setupDone = false;
      this.userTurnBuf = "";
      this.minaTurnBuf = "";
      this.audioChunkCount = 0;
      this.modelGeneratingAudio = false;
      this.echoTailUntilMs = 0;
      this.ignoringModelTurn = false;
      if (root.MinaNative && typeof root.MinaNative.setEchoGateEnabled === "function") {
        try {
          root.MinaNative.setEchoGateEnabled(!this.allowSpeakerBargeIn);
        } catch {
          /* ignore */
        }
      }
      this._setState("connecting");
      if (!this._unsubAudioLevel) {
        this._unsubAudioLevel = onAudioLevel((lvl) => {
          if (!this.stopped) {
            try { this.onAudioLevel(lvl); } catch { /* ignore */ }
          }
        });
      }

      await this._ensurePlayCtx();
      this._connectSocket();
    }

    _clearWebLevelTimers() {
      for (const tid of this._webLevelTimers) {
        clearTimeout(tid);
      }
      this._webLevelTimers.clear();
    }

    _pushAudioLevel(level) {
      const num = Number(level);
      const clamped = Number.isFinite(num) ? (num < 0 ? 0 : num > 1 ? 1 : num) : 0;
      if (this._unsubAudioLevel) {
        emitAudioLevel(clamped);
      } else {
        try { this.onAudioLevel(clamped); } catch { /* ignore */ }
      }
    }

    async _ensurePlayCtx() {
      if (root.MinaNative && typeof root.MinaNative.playPcmChunk === "function") {
        return;
      }
      if (this.playCtx) {
        if (this.playCtx.state === "suspended" && this.playCtx.resume) {
          await this.playCtx.resume();
        }
        return;
      }
      const AudioCtx = getAudioContextClass();
      if (!AudioCtx) {
        return;
      }
      try {
        this.playCtx = new AudioCtx({ sampleRate: 24000 });
      } catch {
        this.playCtx = new AudioCtx();
      }
      if (this.playCtx.state === "suspended" && this.playCtx.resume) {
        await this.playCtx.resume();
      }
      this.nextPlayTime = 0;
    }

    _connectSocket() {
      const WS = root.WebSocket;
      const url = `${LIVE_WS_URL}?key=${encodeURIComponent(this.apiKey)}`;
      const ws = new WS(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.stopped || this.ws !== ws) return;
        const setup = {
          setup: {
            model: LIVE_MODEL,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: this.voiceName,
                  },
                },
              },
            },
            systemInstruction: {
              parts: [{ text: this.systemInstruction }],
            },
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
                endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
                prefixPaddingMs: 40,
                silenceDurationMs: 650,
              },
              activityHandling:
                this.allowSpeakerBargeIn === true
                  ? "START_OF_ACTIVITY_INTERRUPTS"
                  : "NO_INTERRUPTION",
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        };
        ws.send(JSON.stringify(setup));
      };

      ws.onmessage = async (ev) => {
        if (this.stopped || this.ws !== ws) return;
        try {
          let raw = ev.data;
          if (typeof Blob !== "undefined" && raw instanceof Blob) {
            raw = await raw.text();
          } else if (raw instanceof ArrayBuffer) {
            raw = new TextDecoder().decode(raw);
          } else if (typeof Buffer !== "undefined" && Buffer.isBuffer(raw)) {
            raw = raw.toString("utf8");
          }
          const msg = JSON.parse(raw);
          await this._handleServerMessage(msg);
        } catch (err) {
          this.onError(err);
        }
      };

      ws.onerror = () => {
        if (this.stopped || this.ws !== ws) return;
        this.onError(new Error("Live call connection error"));
      };

      ws.onclose = (ev) => {
        if (this.stopped || this.ws !== ws) return;
        if (!this.setupDone) {
          this.onError(new Error(ev.reason || `Live call closed (${ev.code})`));
        }
        this.stop();
      };
    }

    /** Enable or disable speakerphone barge-in and sync native Android echo gate. */
    setAllowSpeakerBargeIn(bool) {
      this.allowSpeakerBargeIn = Boolean(bool);
      if (root.MinaNative && typeof root.MinaNative.setEchoGateEnabled === "function") {
        try {
          root.MinaNative.setEchoGateEnabled(!this.allowSpeakerBargeIn);
        } catch {
          /* ignore */
        }
      }
    }

    /** Return true when speakerphone echo gate should replace mic frames with clean zero PCM. */
    isEchoGated() {
      if (this.allowSpeakerBargeIn === true) return false;
      let nativeBusy = false;
      try {
        nativeBusy = Boolean(
          root.MinaNative &&
            typeof root.MinaNative.isSpeakerBusy === "function" &&
            root.MinaNative.isSpeakerBusy()
        );
      } catch {
        nativeBusy = false;
      }
      return (
        this.state === "speaking" ||
        Boolean(this.modelGeneratingAudio) ||
        Date.now() < this.echoTailUntilMs ||
        nativeBusy
      );
    }

    /** Send 16kHz mono PCM16 base64 mic chunk using Gemini 3.8 Live realtimeInput.audio protocol. */
    sendMicPcmBase64(b64, opts) {
      if (!b64) return false;
      if (!this.setupDone || this.stopped || this.muted) return false;
      if (!this.ws || this.ws.readyState !== 1) return false;
      let payloadB64 = b64;
      if (!(opts && opts.bypassEchoGate === true) && this.isEchoGated()) {
        const sampleCount = Math.max(160, Math.floor(base64ToBytes(b64).length / 2));
        payloadB64 = this._silentPcmCache.get(sampleCount);
        if (!payloadB64) {
          payloadB64 = bytesToBase64(new Uint8Array(sampleCount * 2));
          if (this._silentPcmCache.size > 16) {
            this._silentPcmCache.clear();
          }
          this._silentPcmCache.set(sampleCount, payloadB64);
        }
      }
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: payloadB64,
            },
          },
        })
      );
      return true;
    }

    async _handleServerMessage(msg) {
      if (msg.setupComplete && !this.setupDone) {
        this.setupDone = true;
        await this._startMic();
        if (!this.stopped && this.ws && this.ws.readyState === 1) {
          this.modelGeneratingAudio = true;
          this.echoTailUntilMs = Math.max(this.echoTailUntilMs, Date.now() + 3000);
          this._setState("speaking");
          this.ws.send(
            JSON.stringify({
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: "The user just connected a live voice call with you. Greet them warmly in one short sentence.",
                      },
                    ],
                  },
                ],
                turnComplete: true,
              },
            })
          );
        } else {
          this._setState(this.muted ? "muted" : "listening");
        }
        return;
      }

      const sc = msg.serverContent;
      if (!sc) return;

      if (sc.interrupted === true) {
        this.ignoringModelTurn = false;
        this.modelGeneratingAudio = false;
        this.echoTailUntilMs = Math.max(this.echoTailUntilMs, Date.now() + 450);
        this._interruptPlayback();
      }

      if (sc.inputTranscription && typeof sc.inputTranscription.text === "string") {
        this.ignoringModelTurn = false;
        const chunk = sc.inputTranscription.text;
        this.userTurnBuf += chunk;
        this.onUserTranscript(chunk, this.userTurnBuf.trim());
      }

      if (!this.ignoringModelTurn && sc.outputTranscription && typeof sc.outputTranscription.text === "string") {
        const chunk = sc.outputTranscription.text;
        this.minaTurnBuf += chunk;
        this.onMinaTranscript(chunk, stripReasoning(this.minaTurnBuf));
      }

      if (!this.ignoringModelTurn && sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
        for (const part of sc.modelTurn.parts) {
          if (part && part.inlineData && part.inlineData.data) {
            this.modelGeneratingAudio = true;
            this.audioChunkCount++;
            try { this.onAudioChunk(part.inlineData); } catch { /* ignore */ }
            this._scheduleAudioChunk(part.inlineData);
          }
        }
      }

      if (sc.turnComplete) {
        this.ignoringModelTurn = false;
        this.modelGeneratingAudio = false;
        const userText = this.userTurnBuf.trim();
        const minaText = stripReasoning(this.minaTurnBuf);
        this.userTurnBuf = "";
        this.minaTurnBuf = "";
        if (userText || minaText) {
          this.onTurnComplete({ userText, minaText });
        }
        if (this.activeSources.size === 0 && !this.nativeSpeakTimer && !this.stopped) {
          this._setState(this.muted ? "muted" : "listening");
        }
      }
    }

    async _startMic() {
      if (this.micStream || this.usingNativeMic || this.stopped) return;

      // 1. Prefer native Android AudioRecord mic capture
      if (root.MinaNative && typeof root.MinaNative.startMic === "function") {
        root.__onMinaNativeMic = (b64) => {
          this.sendMicPcmBase64(b64);
        };
        try {
          const started = root.MinaNative.startMic();
          if (started !== false) {
            this.usingNativeMic = true;
            return;
          }
        } catch {
          /* fall back to browser getUserMedia */
        }
      }

      // 2. Fallback to browser getUserMedia
      if (!root.navigator || !root.navigator.mediaDevices || !root.navigator.mediaDevices.getUserMedia) {
        return;
      }

      const stream = await root.navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (this.stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      this.micStream = stream;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !this.muted;
      }

      const AudioCtx = getAudioContextClass();
      if (!AudioCtx) return;
      let micCtx;
      try {
        micCtx = new AudioCtx({ sampleRate: 16000 });
      } catch {
        micCtx = new AudioCtx();
      }
      if (micCtx.state === "suspended" && micCtx.resume) {
        await micCtx.resume();
      }
      this.micCtx = micCtx;

      const source = micCtx.createMediaStreamSource(stream);
      const proc = micCtx.createScriptProcessor(2048, 1, 1);
      const zeroGain = micCtx.createGain();
      zeroGain.gain.value = 0;

      proc.onaudioprocess = (ev) => {
        if (this.stopped || this.muted || !this.setupDone) return;
        const raw = ev.inputBuffer.getChannelData(0);
        const resampled = resampleFloat32(raw, micCtx.sampleRate, 16000);
        const b64 = float32ToPcm16Base64(resampled);
        if (!b64) return;
        this.sendMicPcmBase64(b64);
      };

      source.connect(proc);
      proc.connect(zeroGain);
      zeroGain.connect(micCtx.destination);
      this.micSource = source;
      this.micProc = proc;
      this.micGain = zeroGain;
    }

    _scheduleAudioChunk(inlineData) {
      if (this.stopped) return;
      const mime = String(inlineData.mimeType || "audio/pcm;rate=24000");
      const rateMatch = /rate=(\d+)/i.exec(mime);
      const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;

      // 1. Native Android streaming AudioTrack playback
      if (root.MinaNative && typeof root.MinaNative.playPcmChunk === "function") {
        const pcmBytes = base64ToBytes(inlineData.data).length;
        if (!pcmBytes) return;
        try {
          root.MinaNative.playPcmChunk(inlineData.data, sampleRate);
        } catch {
          /* ignore */
        }
        const chunkDurationMs = Math.max(40, Math.ceil((pcmBytes / (sampleRate * 2)) * 1000));
        const nowMs = Date.now();
        if (!this.nativePlayEndTime || this.nativePlayEndTime < nowMs) {
          this.nativePlayEndTime = nowMs + chunkDurationMs;
        } else {
          this.nativePlayEndTime += chunkDurationMs;
        }
        this.echoTailUntilMs = Math.max(this.echoTailUntilMs, this.nativePlayEndTime + 1100);
        const remainingMs = Math.max(60, this.nativePlayEndTime - nowMs + 80);
        if (this.nativeSpeakTimer) {
          clearTimeout(this.nativeSpeakTimer);
        }
        this._setState("speaking");
        const pollNativeDrain = () => {
          this.nativeSpeakTimer = null;
          if (this.stopped || !this.setupDone) {
            this.nativePlayEndTime = 0;
            return;
          }
          let speakerBusy = false;
          try {
            speakerBusy = Boolean(
              root.MinaNative &&
                typeof root.MinaNative.isSpeakerBusy === "function" &&
                root.MinaNative.isSpeakerBusy()
            );
          } catch {
            speakerBusy = false;
          }
          if (speakerBusy || this.modelGeneratingAudio || Date.now() < this.echoTailUntilMs) {
            if (!speakerBusy && !this.modelGeneratingAudio) {
              this._pushAudioLevel(0);
            }
            this.nativeSpeakTimer = setTimeout(pollNativeDrain, 150);
            return;
          }
          this.nativePlayEndTime = 0;
          this._pushAudioLevel(0);
          this._setState(this.muted ? "muted" : "listening");
        };
        this.nativeSpeakTimer = setTimeout(pollNativeDrain, remainingMs);
        return;
      }

      // 2. Web Audio playback fallback
      if (!this.playCtx) {
        this._setState("speaking");
        return;
      }
      const f32 = pcm16Base64ToFloat32(inlineData.data);
      if (!f32.length) return;

      const buf = this.playCtx.createBuffer(1, f32.length, sampleRate);
      if (typeof buf.copyToChannel === "function") {
        buf.copyToChannel(f32, 0);
      } else if (typeof buf.getChannelData === "function") {
        buf.getChannelData(0).set(f32);
      }

      const src = this.playCtx.createBufferSource();
      src.buffer = buf;
      src.connect(this.playCtx.destination);

      const now = this.playCtx.currentTime;
      if (this.nextPlayTime < now) {
        this.nextPlayTime = now + 0.02;
      }
      const startAt = this.nextPlayTime;
      src.start(startAt);
      this.nextPlayTime += buf.duration;

      const stepSamples = Math.max(128, Math.round(sampleRate * 0.04));
      const baseDelayMs = Math.max(0, (startAt - now) * 1000);
      for (let pos = 0; pos < f32.length; pos += stepSamples) {
        const end = Math.min(f32.length, pos + stepSamples);
        const rms = computePcm16Rms(f32.subarray(pos, end));
        const scaled = Math.min(1, rms * 2.0);
        const delayMs = baseDelayMs + (pos / sampleRate) * 1000;
        if (delayMs <= 4) {
          this._pushAudioLevel(scaled);
        } else {
          const tid = setTimeout(() => {
            this._webLevelTimers.delete(tid);
            if (!this.stopped && this.activeSources.has(src)) {
              this._pushAudioLevel(scaled);
            }
          }, Math.round(delayMs));
          this._webLevelTimers.add(tid);
        }
      }

      this.echoTailUntilMs = Math.max(
        this.echoTailUntilMs,
        Date.now() + Math.max(0, this.nextPlayTime - this.playCtx.currentTime) * 1000 + 1100
      );

      this.activeSources.add(src);
      this._setState("speaking");

      src.onended = () => {
        this.activeSources.delete(src);
        if (this.activeSources.size === 0 && !this.stopped && this.setupDone) {
          this._clearWebLevelTimers();
          this._pushAudioLevel(0);
          this.echoTailUntilMs = Math.max(this.echoTailUntilMs, Date.now() + 1100);
          if (!this.modelGeneratingAudio) {
            this._setState(this.muted ? "muted" : "listening");
          }
        }
      };
    }

    /** Manually interrupt Mina's speech so the user can speak immediately on speakerphone. */
    interrupt() {
      this._interruptPlayback();
      this.ignoringModelTurn = true;
      this.modelGeneratingAudio = false;
      this.echoTailUntilMs =
        root.MinaNative && typeof root.MinaNative.stopAudio === "function"
          ? Date.now() + 300
          : 0;
      this.minaTurnBuf = "";
      if (!this.stopped) {
        this._setState(this.muted ? "muted" : "listening");
      }
    }

    _interruptPlayback() {
      if (this.nativeSpeakTimer) {
        clearTimeout(this.nativeSpeakTimer);
        this.nativeSpeakTimer = null;
      }
      this._clearWebLevelTimers();
      this.nativePlayEndTime = 0;
      if (root.MinaNative && typeof root.MinaNative.stopAudio === "function") {
        try {
          root.MinaNative.stopAudio();
        } catch {
          /* ignore */
        }
      }
      for (const src of this.activeSources) {
        try { src.stop(); } catch { /* ignore */ }
        try { src.disconnect(); } catch { /* ignore */ }
      }
      this.activeSources.clear();
      this.nextPlayTime = 0;
      this._pushAudioLevel(0);
      if (!this.stopped && this.setupDone) {
        this._setState(this.muted ? "muted" : "listening");
      }
    }

    /** Update Mina's voice; if live, reconnects socket cleanly so the new voice takes effect. */
    setVoice(name) {
      if (!name || name === this.voiceName) return;
      this.voiceName = name;
      if (!this.stopped && this.ws) {
        const oldWs = this.ws;
        this.ws = null;
        this.setupDone = false;
        this.modelGeneratingAudio = false;
        this.echoTailUntilMs = 0;
        this.ignoringModelTurn = false;
        this._interruptPlayback();
        try { oldWs.close(); } catch { /* ignore */ }
        this._setState("connecting");
        this._connectSocket();
      }
    }

    /** Mute or unmute microphone streaming. */
    setMuted(bool) {
      this.muted = Boolean(bool);
      if (this.micStream) {
        for (const track of this.micStream.getAudioTracks()) {
          track.enabled = !this.muted;
        }
      }
      if (!this.stopped && this.setupDone && this.activeSources.size === 0 && !this.nativeSpeakTimer && !this.modelGeneratingAudio) {
        this._setState(this.muted ? "muted" : "listening");
      }
    }

    /** Tear down WebSocket, mic capture, and audio playback. */
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      this.setupDone = false;
      this.modelGeneratingAudio = false;
      this.echoTailUntilMs = 0;
      this.ignoringModelTurn = false;
      this._interruptPlayback();

      if (this.ws) {
        const ws = this.ws;
        this.ws = null;
        try { ws.close(); } catch { /* ignore */ }
      }
      if (this.usingNativeMic || (root.MinaNative && typeof root.MinaNative.stopMic === "function")) {
        this.usingNativeMic = false;
        if (root.__onMinaNativeMic) {
          root.__onMinaNativeMic = null;
        }
        try {
          root.MinaNative && typeof root.MinaNative.stopMic === "function" && root.MinaNative.stopMic();
        } catch {
          /* ignore */
        }
      }
      if (this.micProc) {
        try { this.micProc.disconnect(); } catch { /* ignore */ }
        this.micProc.onaudioprocess = null;
        this.micProc = null;
      }
      if (this.micSource) {
        try { this.micSource.disconnect(); } catch { /* ignore */ }
        this.micSource = null;
      }
      if (this.micGain) {
        try { this.micGain.disconnect(); } catch { /* ignore */ }
        this.micGain = null;
      }
      if (this.micStream) {
        this.micStream.getTracks().forEach((t) => t.stop());
        this.micStream = null;
      }
      if (this.micCtx) {
        try { this.micCtx.close(); } catch { /* ignore */ }
        this.micCtx = null;
      }
      if (this.playCtx) {
        try { this.playCtx.close(); } catch { /* ignore */ }
        this.playCtx = null;
      }
      if (this._unsubAudioLevel) {
        this._unsubAudioLevel();
        this._unsubAudioLevel = null;
      }
      emitAudioLevel(0);
      try { this.onAudioLevel(0); } catch { /* ignore */ }
      this._setState("idle");
    }
  }

  const api = {
    FALLBACK_MODELS,
    TTS_MODELS,
    TTS_MODEL,
    LIVE_MODEL,
    MODEL_TIMEOUT_MS,
    stripReasoning,
    parseRemember,
    cleanForSpeech,
    float32ToPcm16Base64,
    pcm16Base64ToFloat32,
    resampleFloat32,
    computePcm16Rms,
    onAudioLevel,
    parseWavOrPcm16,
    playInlineAudio,
    generateReply,
    synthesizeSpeech,
    stopSpeech,
    nativeHttpPostFetch,
    MinaLiveSession,
  };

  root.MinaGemini = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
