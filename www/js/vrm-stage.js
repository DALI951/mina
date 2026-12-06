/* Reusable offline 3D VRoid (.vrm / .glb) avatar stage with lip-sync & physics.
 * Depends on window.VrmVendor ({ THREE, GLTFLoader, VRMLoaderPlugin, VRMUtils }).
 */
(function (root, factory) {
  "use strict";
  const api = factory(root);
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.VrmStage = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function (root) {
  "use strict";

  const FRAMING_MODES = ["face", "bust", "full"];
  const VALID_STATES = new Set(["connecting", "listening", "speaking", "muted", "idle"]);

  const IDB_NAME = "vrm-avatar-cache";
  const IDB_STORE = "models";
  const IDB_VERSION = 1;

  const TAP_MAX_MOVE_PX = 10;
  const MAX_DT_SEC = 0.05;
  const TARGET_ARM_DROOP_RAD = 1.22; // ~70 deg below horizontal T-pose

  function clamp(v, min, max) {
    if (!Number.isFinite(v)) return min;
    return v < min ? min : v > max ? max : v;
  }

  function nowMs() {
    if (root && root.performance && typeof root.performance.now === "function") {
      return root.performance.now();
    }
    return Date.now();
  }

  /**
   * Pure deterministic helper mapping smoothed audio amplitude (0..1) and time
   * in seconds to organic VRM vowel expression weights.
   *
   * @param {number} level Audio level in [0, 1]
   * @param {number} [timeSec=0] Elapsed seconds for subtle vowel phase motion
   * @returns {{ aa: number, oh: number, ih: number, ou: number, ee: number }}
   */
  function computeLipSyncWeights(level, timeSec) {
    const lvl = clamp(Number(level), 0, 1);
    const deadzone = 0.015;
    if (lvl <= deadzone) {
      return { aa: 0, oh: 0, ih: 0, ou: 0, ee: 0 };
    }

    const t = Number.isFinite(timeSec) ? timeSec : 0;
    const norm = clamp((lvl - deadzone) / (1 - deadzone), 0, 1);
    const energy = Math.pow(norm, 0.82);

    const waveA = 0.5 + 0.5 * Math.sin(t * 7.2);
    const waveB = 0.5 + 0.5 * Math.sin(t * 11.4 + 1.3);
    const waveC = 0.5 + 0.5 * Math.sin(t * 5.3 + 2.7);

    let aa = clamp(energy * (0.58 + 0.32 * waveA), 0, 0.92);
    let oh = clamp(energy * 0.24 * (1 - waveA * 0.65) * (0.45 + 0.55 * waveC), 0, 0.38);
    let ih = clamp(energy * 0.18 * waveB * (0.4 + 0.6 * (1 - waveC)), 0, 0.3);
    let ou = clamp(energy * 0.1 * (1 - waveB) * waveC, 0, 0.2);
    let ee = clamp(energy * 0.08 * waveB * waveA, 0, 0.18);

    // Keep additive blendshape sum bounded so VRoid jaws never over-stretch
    const sum = aa + oh + ih + ou + ee;
    const maxSum = 1.08;
    if (sum > maxSum) {
      const scale = maxSum / sum;
      aa *= scale;
      oh *= scale;
      ih *= scale;
      ou *= scale;
      ee *= scale;
    }

    return { aa, oh, ih, ou, ee };
  }

  function isWebGLSupported() {
    try {
      if (!root || !root.document) return false;
      const c = root.document.createElement("canvas");
      return Boolean(
        root.WebGL2RenderingContext && c.getContext("webgl2") ||
        root.WebGLRenderingContext && (c.getContext("webgl") || c.getContext("experimental-webgl"))
      );
    } catch (_err) {
      return false;
    }
  }

  // ---- IndexedDB persistence helpers (desktop browser fallback) ----

  function openIdb() {
    return new Promise((resolve, reject) => {
      const idb = root && root.indexedDB;
      if (!idb) {
        reject(new Error("IndexedDB is not available in this browser."));
        return;
      }
      const req = idb.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB."));
    });
  }

  async function normalizeArrayBuffer(input) {
    if (input instanceof ArrayBuffer) {
      return input;
    }
    if (ArrayBuffer.isView(input)) {
      return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
    }
    if (input && typeof input.arrayBuffer === "function") {
      return await input.arrayBuffer();
    }
    throw new TypeError("Expected an ArrayBuffer, TypedArray, or Blob for idbSave.");
  }

  async function idbSave(key, arrayBuffer, name) {
    const safeKey = String(key || "default");
    const data = await normalizeArrayBuffer(arrayBuffer);
    const record = {
      key: safeKey,
      data,
      name: String(name || "model.vrm"),
      size: data.byteLength,
      updatedAt: Date.now(),
    };
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve({ key: record.key, name: record.name, size: record.size, updatedAt: record.updatedAt });
      };
      tx.onerror = () => {
        const err = tx.error || new Error("Failed to save VRM model to IndexedDB.");
        db.close();
        reject(err);
      };
      tx.onabort = () => {
        const err = tx.error || new Error("IndexedDB save aborted.");
        db.close();
        reject(err);
      };
    });
  }

  async function idbLoad(key) {
    if (!root || !root.indexedDB) return null;
    const safeKey = String(key || "default");
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(safeKey);
      req.onsuccess = () => {
        const rec = req.result || null;
        db.close();
        if (!rec || !rec.data) {
          resolve(null);
          return;
        }
        resolve({
          data: rec.data,
          name: rec.name || "model.vrm",
          size: Number.isFinite(rec.size) ? rec.size : rec.data.byteLength,
          updatedAt: rec.updatedAt || 0,
        });
      };
      req.onerror = () => {
        const err = req.error || new Error("Failed to load VRM model from IndexedDB.");
        db.close();
        reject(err);
      };
    });
  }

  async function idbClear(key) {
    if (!root || !root.indexedDB) return true;
    const safeKey = String(key || "default");
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(safeKey);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        const err = tx.error || new Error("Failed to clear VRM model from IndexedDB.");
        db.close();
        reject(err);
      };
    });
  }

  // ---- Generic Three.js geometry/material disposal fallback ----

  function fallbackDeepDispose(object3D) {
    if (!object3D || typeof object3D.traverse !== "function") return;
    object3D.traverse((node) => {
      if (node.geometry && typeof node.geometry.dispose === "function") {
        node.geometry.dispose();
      }
      const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
      for (const mat of mats) {
        if (!mat) continue;
        for (const key of Object.keys(mat)) {
          const val = mat[key];
          if (val && val.isTexture && typeof val.dispose === "function") {
            val.dispose();
          }
        }
        if (mat.uniforms) {
          for (const key of Object.keys(mat.uniforms)) {
            const u = mat.uniforms[key];
            const val = u && u.value;
            if (val && val.isTexture && typeof val.dispose === "function") {
              val.dispose();
            }
          }
        }
        if (typeof mat.dispose === "function") {
          mat.dispose();
        }
      }
    });
  }

  // ---- Reusable 3D VRoid Avatar Stage ----

  class VrmAvatarStage {
    /**
     * @param {object} options
     * @param {HTMLCanvasElement} options.canvas Target canvas element
     * @param {"dark"|"light"} [options.theme="dark"] Lighting preset
     * @param {() => void} [options.onTap] Tap callback when pointer moves < 10px
     * @param {(status: string, detail?: object) => void} [options.onStatus] Lifecycle status callback
     */
    constructor(options) {
      const opts = options || {};
      if (!opts.canvas) {
        throw new Error("VrmAvatarStage requires a canvas element.");
      }

      const vendor = root && root.VrmVendor;
      if (!vendor || !vendor.THREE || !vendor.GLTFLoader) {
        throw new Error("VrmVendor bundle must be loaded before creating VrmAvatarStage.");
      }

      this._vendor = vendor;
      this.THREE = vendor.THREE;
      this.canvas = opts.canvas;
      this._onTap = typeof opts.onTap === "function" ? opts.onTap : null;
      this._onStatus = typeof opts.onStatus === "function" ? opts.onStatus : null;
      this._theme = opts.theme === "light" ? "light" : "dark";

      this._disposed = false;
      this._running = false;
      this._rafId = 0;
      this._lastFrameMs = 0;
      this._elapsed = 0;
      this._loadToken = 0;
      this._contextLost = false;

      // Active model state
      this.vrm = null;
      this._modelRoot = null;
      this._isVrm = false;
      this._metaVersion = null;
      this._baseYaw = 0;
      // Normalized bone X-axis sign: +1 for VRM 1.0 (left arm along +X, faces +Z),
      // -1 for VRM 0.x (left arm along -X, faces -Z before VRMUtils.rotateVRM0).
      this._armSign = 1;
      this._leftArmDrop = TARGET_ARM_DROOP_RAD;
      this._rightArmDrop = TARGET_ARM_DROOP_RAD;
      this._bones = {};
      this._exprMap = {};
      this._happyBlocksMouth = false;
      this._happyBlocksBlink = false;

      // Avatar state & lip-sync envelope
      this._state = "idle";
      this._rawAudioLevel = 0;
      this._smoothAudioLevel = 0;
      this._happyWeight = 0.18;
      this._stateEnergy = 0;

      // Natural blinking timer
      this._blinkTimer = this._nextBlinkDelay();
      this._blinkPhase = -1;
      this._blinkDoubleQueued = false;

      // Framing & smooth camera state
      this._framing = "bust";
      this._metrics = {
        height: 1.56,
        minY: 0,
        maxY: 1.56,
        headY: 1.38,
        centerX: 0,
        centerZ: 0,
      };
      this._camTarget = new this.THREE.Vector3(0, 1.22, 0);
      this._camGoalTarget = new this.THREE.Vector3(0, 1.22, 0);
      this._camDist = 1.9;
      this._camGoalDist = 1.9;
      this._camLookAtVec = new this.THREE.Vector3();

      // Pointer orbit / pinch-zoom / tap state
      this._orbitYaw = 0;
      this._targetOrbitYaw = 0;
      this._orbitPitch = 0;
      this._targetOrbitPitch = 0;
      this._zoom = 1;
      this._targetZoom = 1;
      this._pointers = new Map();
      this._tapOrigin = null;
      this._pinchPrevDist = 0;
      this._wasPinch = false;

      // Build Three.js renderer, scene, camera, lights
      this._initScene();
      this._bindEvents();
      this.resize();
    }

    _initScene() {
      const { THREE } = this;

      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
        preserveDrawingBuffer: false,
      });
      this.renderer.setClearColor(0x000000, 0);
      const dpr = (root && root.devicePixelRatio) || 1;
      this.renderer.setPixelRatio(Math.min(dpr, 2));
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;

      this.scene = new THREE.Scene();

      const { width, height } = this._measureCanvas();
      const aspect = width > 0 && height > 0 ? width / height : 0.75;
      this.camera = new THREE.PerspectiveCamera(28, aspect, 0.05, 50);
      this.camera.position.set(0, 1.25, 2.0);
      this.camera.lookAt(0, 1.22, 0);

      // Three-point studio rig + ambient & hemisphere fill
      this._hemiLight = new THREE.HemisphereLight(0xdce6ff, 0x242036, 0.95);
      this._hemiLight.position.set(0, 3, 0);
      this.scene.add(this._hemiLight);

      this._ambientLight = new THREE.AmbientLight(0xd0d8f2, 0.32);
      this.scene.add(this._ambientLight);

      this._keyLight = new THREE.DirectionalLight(0xfff4eb, 1.35);
      this._keyLight.position.set(1.2, 2.2, 2.6);
      this.scene.add(this._keyLight);

      this._fillLight = new THREE.DirectionalLight(0xa8c2ff, 0.45);
      this._fillLight.position.set(-2.0, 1.4, 1.6);
      this.scene.add(this._fillLight);

      this._rimLight = new THREE.DirectionalLight(0xffb899, 0.95);
      this._rimLight.position.set(-1.0, 2.0, -2.4);
      this.scene.add(this._rimLight);

      this.setTheme(this._theme);
    }

    setTheme(theme) {
      this._theme = theme === "light" ? "light" : "dark";
      if (!this.renderer || this._disposed) return;

      if (this._theme === "light") {
        // Warm bright studio daylight matching ivory #FAF6F2 aesthetic
        this.renderer.toneMappingExposure = 1.06;
        this._hemiLight.color.setHex(0xfffbf6);
        this._hemiLight.groundColor.setHex(0xeadfd5);
        this._hemiLight.intensity = 1.22;

        this._ambientLight.color.setHex(0xfff6ee);
        this._ambientLight.intensity = 0.4;

        this._keyLight.color.setHex(0xfffaf2);
        this._keyLight.intensity = 1.32;
        this._keyLight.position.set(1.1, 2.3, 2.7);

        this._fillLight.color.setHex(0xffe6dc);
        this._fillLight.intensity = 0.55;
        this._fillLight.position.set(-2.1, 1.5, 1.8);

        this._rimLight.color.setHex(0xffcfc4);
        this._rimLight.intensity = 0.72;
        this._rimLight.position.set(-0.9, 2.1, -2.3);
      } else {
        // Soft cool-dark studio lighting with subtle warm rim light
        this.renderer.toneMappingExposure = 1.02;
        this._hemiLight.color.setHex(0xd8e4ff);
        this._hemiLight.groundColor.setHex(0x262238);
        this._hemiLight.intensity = 0.95;

        this._ambientLight.color.setHex(0xcbd5f5);
        this._ambientLight.intensity = 0.32;

        this._keyLight.color.setHex(0xfff4eb);
        this._keyLight.intensity = 1.35;
        this._keyLight.position.set(1.2, 2.2, 2.6);

        this._fillLight.color.setHex(0xa8c2ff);
        this._fillLight.intensity = 0.45;
        this._fillLight.position.set(-2.0, 1.4, 1.6);

        this._rimLight.color.setHex(0xffb899);
        this._rimLight.intensity = 0.95;
        this._rimLight.position.set(-1.0, 2.0, -2.4);
      }
    }

    _emitStatus(status, detail) {
      if (!this._onStatus) return;
      try {
        this._onStatus(status, detail || {});
      } catch (_err) {
        // Ignore listener errors so stage stays stable
      }
    }

    _measureCanvas() {
      const c = this.canvas;
      if (!c || c.hidden) {
        return { width: 0, height: 0 };
      }
      if (typeof c.getBoundingClientRect === "function") {
        const rect = c.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { width: Math.round(rect.width), height: Math.round(rect.height) };
        }
      }
      const w = c.clientWidth || 0;
      const h = c.clientHeight || 0;
      return { width: Math.round(w), height: Math.round(h) };
    }

    _isCanvasVisible() {
      if (this._disposed || this._contextLost) return false;
      if (root && root.document && root.document.hidden) return false;
      if (!this.canvas || this.canvas.hidden) return false;
      const { width, height } = this._measureCanvas();
      return width >= 2 && height >= 2;
    }

    resize() {
      if (this._disposed || !this.renderer || !this.camera) return;
      const { width, height } = this._measureCanvas();
      if (width < 2 || height < 2) {
        // Auto-suspend rAF while canvas is collapsed/hidden to save battery
        if (this._rafId) {
          this._cancelRaf();
        }
        return;
      }
      const dpr = (root && root.devicePixelRatio) || 1;
      this.renderer.setPixelRatio(Math.min(dpr, 2));
      this.renderer.setSize(width, height, false);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
      this._updateFramingGoal(false);

      if (this._running && !this._rafId && !(root && root.document && root.document.hidden)) {
        this._lastFrameMs = nowMs();
        this._scheduleRaf();
      }
    }

    _bindEvents() {
      const c = this.canvas;
      if (c.style) {
        c.style.touchAction = "none";
      }

      this._onPointerDown = (e) => {
        if (this._disposed) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;
        try {
          c.setPointerCapture(e.pointerId);
        } catch (_err) {
          // Ignore synthetic events without active pointer
        }
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this._pointers.size === 1) {
          this._tapOrigin = { x: e.clientX, y: e.clientY, maxDist: 0 };
          this._wasPinch = false;
        } else if (this._pointers.size === 2) {
          this._wasPinch = true;
          this._tapOrigin = null;
          this._pinchPrevDist = this._getPinchDistance();
        }
      };

      this._onPointerMove = (e) => {
        if (this._disposed || !this._pointers.has(e.pointerId)) return;
        const prev = this._pointers.get(e.pointerId);
        const dx = e.clientX - prev.x;
        const dy = e.clientY - prev.y;
        prev.x = e.clientX;
        prev.y = e.clientY;

        if (this._pointers.size === 1 && !this._wasPinch) {
          if (this._tapOrigin) {
            const dist = Math.hypot(e.clientX - this._tapOrigin.x, e.clientY - this._tapOrigin.y);
            if (dist > this._tapOrigin.maxDist) {
              this._tapOrigin.maxDist = dist;
            }
          }
          // Gentle horizontal yaw & subtle vertical pitch/height offset
          this._targetOrbitYaw = clamp(this._targetOrbitYaw + dx * 0.0065, -0.95, 0.95);
          this._targetOrbitPitch = clamp(this._targetOrbitPitch + dy * 0.0026, -0.22, 0.26);
        } else if (this._pointers.size >= 2) {
          const dist = this._getPinchDistance();
          if (this._pinchPrevDist > 1 && dist > 1) {
            const ratio = this._pinchPrevDist / dist;
            this._targetZoom = clamp(this._targetZoom * ratio, 0.55, 1.85);
          }
          this._pinchPrevDist = dist;
        }
      };

      this._onPointerUp = (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.delete(e.pointerId);
        try {
          if (c.hasPointerCapture && c.hasPointerCapture(e.pointerId)) {
            c.releasePointerCapture(e.pointerId);
          }
        } catch (_err) {
          // Ignore
        }

        if (this._pointers.size === 0) {
          const shouldTap =
            !this._wasPinch &&
            this._tapOrigin &&
            this._tapOrigin.maxDist < TAP_MAX_MOVE_PX;
          this._tapOrigin = null;
          this._wasPinch = false;
          this._pinchPrevDist = 0;
          if (shouldTap && this._onTap && !this._disposed) {
            try {
              this._onTap();
            } catch (_err) {
              // Keep stage resilient if caller tap handler throws
            }
          }
        } else if (this._pointers.size === 1) {
          this._pinchPrevDist = 0;
        }
      };

      this._onPointerCancel = (e) => {
        this._pointers.delete(e.pointerId);
        if (this._pointers.size === 0) {
          this._tapOrigin = null;
          this._wasPinch = false;
          this._pinchPrevDist = 0;
        }
      };

      this._onWheel = (e) => {
        if (this._disposed) return;
        e.preventDefault();
        const factor = 1 + clamp(e.deltaY, -240, 240) * 0.0011;
        this._targetZoom = clamp(this._targetZoom * factor, 0.55, 1.85);
      };

      this._onVisibilityChange = () => {
        if (this._disposed) return;
        if (root && root.document && root.document.hidden) {
          this._cancelRaf();
        } else if (this._running && this._isCanvasVisible()) {
          this._lastFrameMs = nowMs();
          this._scheduleRaf();
        }
      };

      this._onWindowResize = () => this.resize();

      this._onContextLost = (e) => {
        e.preventDefault();
        this._contextLost = true;
        this._cancelRaf();
        this._emitStatus("context-lost", {});
      };

      this._onContextRestored = () => {
        this._contextLost = false;
        this.resize();
        this._emitStatus("context-restored", {});
        if (this._running && this._isCanvasVisible()) {
          this._lastFrameMs = nowMs();
          this._scheduleRaf();
        }
      };

      c.addEventListener("pointerdown", this._onPointerDown);
      c.addEventListener("pointermove", this._onPointerMove);
      c.addEventListener("pointerup", this._onPointerUp);
      c.addEventListener("pointercancel", this._onPointerCancel);
      c.addEventListener("wheel", this._onWheel, { passive: false });
      c.addEventListener("webglcontextlost", this._onContextLost, false);
      c.addEventListener("webglcontextrestored", this._onContextRestored, false);

      if (root && root.document) {
        root.document.addEventListener("visibilitychange", this._onVisibilityChange);
      }
      if (root && typeof root.ResizeObserver === "function") {
        this._resizeObserver = new root.ResizeObserver(() => this.resize());
        this._resizeObserver.observe(c);
      } else if (root && typeof root.addEventListener === "function") {
        root.addEventListener("resize", this._onWindowResize);
      }
    }

    _getPinchDistance() {
      const it = this._pointers.values();
      const a = it.next().value;
      const b = it.next().value;
      if (!a || !b) return 0;
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    _disposeCurrentModel() {
      const { VRMUtils } = this._vendor;
      if (this._modelRoot) {
        this.scene.remove(this._modelRoot);
        try {
          if (VRMUtils && typeof VRMUtils.deepDispose === "function") {
            VRMUtils.deepDispose(this._modelRoot);
          } else {
            fallbackDeepDispose(this._modelRoot);
          }
        } catch (_err) {
          try {
            fallbackDeepDispose(this._modelRoot);
          } catch (_err2) {
            // Best-effort GPU cleanup
          }
        }
      }
      if (this.vrm && this.vrm.lookAt) {
        this.vrm.lookAt.target = null;
      }
      this.vrm = null;
      this._modelRoot = null;
      this._isVrm = false;
      this._metaVersion = null;
      this._baseYaw = 0;
      this._bones = {};
      this._exprMap = {};
      this._happyBlocksMouth = false;
      this._happyBlocksBlink = false;
    }

    unload() {
      this._loadToken += 1;
      this._disposeCurrentModel();
      if (this.renderer && this._isCanvasVisible()) {
        this.renderer.clear();
      }
    }

    /**
     * Load a `.vrm` (0.x or 1.0) or plain `.glb` model from a URL (HTTP, local
     * Android intercept `/__local/avatar.vrm`, or `blob:` URL).
     *
     * @param {string} url
     * @returns {Promise<{ isVrm: boolean, metaVersion: string|null, framing: string }|null>}
     */
    async loadFromUrl(url) {
      if (this._disposed) {
        throw new Error("Cannot load model into a disposed VrmAvatarStage.");
      }
      if (!url) {
        throw new Error("A model URL is required.");
      }

      const token = ++this._loadToken;
      // Release previous model up front to keep peak mobile VRAM low
      this._disposeCurrentModel();
      this._emitStatus("loading", { url });

      const { GLTFLoader, VRMLoaderPlugin, VRMUtils } = this._vendor;
      const loader = new GLTFLoader();
      if (typeof loader.setCrossOrigin === "function") {
        loader.setCrossOrigin("anonymous");
      }
      if (VRMLoaderPlugin) {
        loader.register((parser) => new VRMLoaderPlugin(parser));
      }

      let gltf;
      try {
        gltf = await loader.loadAsync(url);
      } catch (err) {
        if (token === this._loadToken && !this._disposed) {
          this._emitStatus("error", { message: err && err.message ? err.message : String(err) });
        }
        throw err;
      }

      // Discard result if superseded by another load or dispose()
      if (token !== this._loadToken || this._disposed) {
        try {
          if (gltf && gltf.scene) {
            if (VRMUtils && typeof VRMUtils.deepDispose === "function") {
              VRMUtils.deepDispose(gltf.scene);
            } else {
              fallbackDeepDispose(gltf.scene);
            }
          }
        } catch (_err) {
          // Ignore stale cleanup errors
        }
        return null;
      }

      const vrm = gltf && gltf.userData && gltf.userData.vrm ? gltf.userData.vrm : null;
      if (vrm) {
        // Optional safe geometry & skeleton optimizations
        try {
          if (VRMUtils && typeof VRMUtils.removeUnnecessaryVertices === "function") {
            VRMUtils.removeUnnecessaryVertices(gltf.scene);
          }
        } catch (_err) {
          // Non-fatal: keep original geometry
        }
        try {
          if (VRMUtils && typeof VRMUtils.combineSkeletons === "function") {
            VRMUtils.combineSkeletons(gltf.scene);
          }
        } catch (_err) {
          // Non-fatal: keep original skeletons
        }

        // VRM 0.x models face -Z at load; rotate 180 deg around Y to face camera (+Z)
        try {
          if (VRMUtils && typeof VRMUtils.rotateVRM0 === "function") {
            VRMUtils.rotateVRM0(vrm);
          }
        } catch (_err) {
          if (vrm.meta && vrm.meta.metaVersion === "0") {
            vrm.scene.rotation.y = Math.PI;
          }
        }

        this.vrm = vrm;
        this._modelRoot = vrm.scene;
        this._isVrm = true;
        this._metaVersion = vrm.meta && vrm.meta.metaVersion ? String(vrm.meta.metaVersion) : "1";
        this._baseYaw = vrm.scene.rotation.y || 0;

        this._disableFrustumCulling(vrm.scene);
        this._cacheBonesAndArmSign(vrm);
        this._resolveExpressions(vrm);

        // Immediately exit T-pose before measuring bounds & initializing physics
        this._applyRestArmPose(0);
        if (vrm.humanoid && typeof vrm.humanoid.update === "function") {
          vrm.humanoid.update();
        }
        vrm.scene.updateMatrixWorld(true);

        try {
          if (vrm.springBoneManager && typeof vrm.springBoneManager.reset === "function") {
            vrm.springBoneManager.reset();
          }
        } catch (_err) {
          // Ignore
        }
        try {
          if (vrm.lookAt) {
            vrm.lookAt.target = this.camera;
          }
        } catch (_err) {
          // Ignore
        }

        this.scene.add(vrm.scene);
        try {
          vrm.update(0);
        } catch (_err) {
          // Ignore initial zero-dt update issues
        }
      } else {
        // Plain .glb fallback (no VRM metadata)
        const sceneRoot = gltf.scene;
        this.vrm = null;
        this._modelRoot = sceneRoot;
        this._isVrm = false;
        this._metaVersion = null;
        this._baseYaw = 0;
        this._disableFrustumCulling(sceneRoot);
        this.scene.add(sceneRoot);
        sceneRoot.updateMatrixWorld(true);
      }

      // Reset user camera interaction offsets for the freshly loaded model
      this._orbitYaw = 0;
      this._targetOrbitYaw = 0;
      this._orbitPitch = 0;
      this._targetOrbitPitch = 0;
      this._zoom = 1;
      this._targetZoom = 1;

      this._computeModelMetrics();
      this._updateFramingGoal(true);
      this._applyCameraTransform();

      if (this._isCanvasVisible()) {
        this.renderer.render(this.scene, this.camera);
      }

      const info = {
        isVrm: this._isVrm,
        metaVersion: this._metaVersion,
        framing: this._framing,
      };
      this._emitStatus("ready", info);
      return info;
    }

    _disableFrustumCulling(rootObj) {
      if (!rootObj || typeof rootObj.traverse !== "function") return;
      rootObj.traverse((obj) => {
        if (obj.isMesh || obj.isSkinnedMesh) {
          obj.frustumCulled = false;
        }
      });
    }

    _cacheBonesAndArmSign(vrm) {
      this._bones = {};
      const humanoid = vrm && vrm.humanoid;
      if (!humanoid || typeof humanoid.getNormalizedBoneNode !== "function") {
        this._armSign = this._metaVersion === "0" ? -1 : 1;
        this._leftArmDrop = TARGET_ARM_DROOP_RAD;
        this._rightArmDrop = TARGET_ARM_DROOP_RAD;
        return;
      }

      const names = [
        "hips",
        "spine",
        "chest",
        "upperChest",
        "neck",
        "head",
        "leftShoulder",
        "leftUpperArm",
        "leftLowerArm",
        "rightShoulder",
        "rightUpperArm",
        "rightLowerArm",
      ];
      for (const name of names) {
        const node = humanoid.getNormalizedBoneNode(name);
        if (node) {
          this._bones[name] = node;
        }
      }

      // VRMHumanoidRig constructs normalized bones in load-time glTF axes:
      // - VRM 1.0 faces +Z -> leftLowerArm.position.x > 0 (armSign = +1):
      //     leftUpperArm.rotation.z < 0 lowers left arm; rightUpperArm.rotation.z > 0 lowers right arm.
      // - VRM 0.x faces -Z (before rotateVRM0 rotates vrm.scene by PI) -> leftLowerArm.position.x < 0 (armSign = -1):
      //     leftUpperArm.rotation.z > 0 lowers left arm; rightUpperArm.rotation.z < 0 lowers right arm.
      const nLL = this._bones.leftLowerArm;
      const nRL = this._bones.rightLowerArm;
      if (nLL && Math.abs(nLL.position.x) > 1e-4) {
        this._armSign = nLL.position.x > 0 ? 1 : -1;
      } else if (nRL && Math.abs(nRL.position.x) > 1e-4) {
        this._armSign = nRL.position.x < 0 ? 1 : -1;
      } else {
        this._armSign = this._metaVersion === "0" ? -1 : 1;
      }

      // Account for models already authored in a partial A-pose so arms never cross torso
      const calcDrop = (lowerBone) => {
        if (!lowerBone) return TARGET_ARM_DROOP_RAD;
        const horiz = Math.abs(lowerBone.position.x);
        if (horiz < 1e-4) return TARGET_ARM_DROOP_RAD;
        const existingDroop = Math.atan2(-lowerBone.position.y, horiz);
        return clamp(TARGET_ARM_DROOP_RAD - Math.max(0, existingDroop), 0.15, 1.32);
      };
      this._leftArmDrop = calcDrop(nLL);
      this._rightArmDrop = calcDrop(nRL);
    }

    _resolveExpressions(vrm) {
      this._exprMap = {};
      this._happyBlocksMouth = false;
      this._happyBlocksBlink = false;

      const em = vrm && vrm.expressionManager;
      if (!em || typeof em.getExpression !== "function") return;

      // Build case-insensitive lookup of registered expression names
      const available = new Map();
      const exprList = Array.isArray(em.expressions) ? em.expressions : [];
      for (const expr of exprList) {
        if (expr && expr.expressionName) {
          available.set(expr.expressionName.toLowerCase(), expr.expressionName);
        }
      }

      const pick = (candidates) => {
        for (const name of candidates) {
          if (em.getExpression(name)) return name;
          const ci = available.get(name.toLowerCase());
          if (ci) return ci;
        }
        return null;
      };

      this._exprMap.aa = pick(["aa", "a", "mouth_a"]);
      this._exprMap.oh = pick(["oh", "o", "mouth_o"]);
      this._exprMap.ih = pick(["ih", "i", "mouth_i"]);
      this._exprMap.ou = pick(["ou", "u", "mouth_u"]);
      this._exprMap.ee = pick(["ee", "e", "mouth_e"]);
      this._exprMap.blink = pick(["blink", "blink_both"]);
      this._exprMap.blinkLeft = pick(["blinkLeft", "blink_l"]);
      this._exprMap.blinkRight = pick(["blinkRight", "blink_r"]);
      this._exprMap.happy = pick(["happy", "joy", "relaxed", "fun"]);

      if (this._exprMap.happy) {
        const happyExpr = em.getExpression(this._exprMap.happy);
        if (happyExpr) {
          this._happyBlocksMouth = happyExpr.overrideMouth === "block";
          this._happyBlocksBlink = happyExpr.overrideBlink === "block";
        }
      }
    }

    _setExpr(key, weight) {
      const em = this.vrm && this.vrm.expressionManager;
      const name = this._exprMap[key];
      if (!em || !name) return;
      em.setValue(name, clamp(weight, 0, 1));
    }

    _applyRestArmPose(breathOffset, speakLift) {
      const b = this._bones;
      const s = this._armSign;
      const lift = (breathOffset || 0) * 0.012;
      const gesture = (speakLift || 0) * 0.04;

      // Slight shoulder relaxation down
      if (b.leftShoulder) {
        b.leftShoulder.rotation.set(0, 0, (-0.055 + lift) * s);
      }
      if (b.rightShoulder) {
        b.rightShoulder.rotation.set(0, 0, (0.055 - lift) * s);
      }

      // Lower upper arms out of T-pose with slight forward angle
      if (b.leftUpperArm) {
        b.leftUpperArm.rotation.set(0.03 * s, -0.06, -(this._leftArmDrop - lift * 0.8 - gesture) * s);
      }
      if (b.rightUpperArm) {
        b.rightUpperArm.rotation.set(0.03 * s, 0.06, (this._rightArmDrop - lift * 0.8 - gesture) * s);
      }

      // Gentle natural elbow bend slightly forward toward viewer (+Z world)
      if (b.leftLowerArm) {
        b.leftLowerArm.rotation.set(0, -0.18 - gesture * 1.4, -0.07 * s);
      }
      if (b.rightLowerArm) {
        b.rightLowerArm.rotation.set(0, 0.18 + gesture * 1.4, 0.07 * s);
      }
    }

    _computeModelMetrics() {
      const { THREE } = this;
      const box = new THREE.Box3();
      if (this._modelRoot) {
        this._modelRoot.updateMatrixWorld(true);
        box.setFromObject(this._modelRoot);
      }

      let minY = 0;
      let maxY = 1.56;
      let centerX = 0;
      let centerZ = 0;

      if (!box.isEmpty() && Number.isFinite(box.min.y) && Number.isFinite(box.max.y)) {
        const sizeY = box.max.y - box.min.y;
        if (sizeY > 0.05 && sizeY < 100) {
          minY = box.min.y;
          maxY = box.max.y;
          centerX = (box.min.x + box.max.x) * 0.5;
          centerZ = (box.min.z + box.max.z) * 0.5;
        }
      }

      let height = Math.max(0.25, maxY - minY);
      let headY = minY + height * 0.86;

      if (this._bones.head) {
        const headWorld = new THREE.Vector3();
        this._bones.head.getWorldPosition(headWorld);
        if (Number.isFinite(headWorld.y)) {
          headY = headWorld.y;
          centerX = headWorld.x;
          centerZ = headWorld.z;
          // Guard against oversized hair/accessories/props inflating Box3 height
          const estHeight = Math.max(0.25, (headY - minY) / 0.87);
          if (height > estHeight * 1.45 || height < estHeight * 0.7) {
            height = estHeight;
            maxY = minY + height;
          }
        }
      }

      this._metrics = { height, minY, maxY, headY, centerX, centerZ };
    }

    _updateFramingGoal(instant) {
      const m = this._metrics;
      const H = m.height;
      const fovRad = (this.camera.fov * Math.PI) / 180;
      const fovFactor = 2 * Math.tan(fovRad * 0.5);
      const aspect = this.camera.aspect || 0.75;
      // Add modest pullback on narrow portrait screens so shoulders/face have room
      const narrowPad = aspect < 0.55 ? clamp(0.55 / Math.max(aspect, 0.32), 1, 1.32) : 1;

      let spanY;
      let targetY;
      if (this._framing === "face") {
        spanY = 0.34 * H * (narrowPad > 1 ? 1 + (narrowPad - 1) * 0.5 : 1);
        targetY = m.headY + 0.02 * H;
      } else if (this._framing === "full") {
        spanY = 1.24 * H * (narrowPad > 1 ? 1 + (narrowPad - 1) * 0.25 : 1);
        targetY = m.minY + 0.47 * H;
      } else {
        // Default "bust": chest-up portrait with headroom for top bar & hair
        spanY = 0.62 * H * narrowPad;
        targetY = m.headY - 0.1 * H;
      }

      const dist = clamp(spanY / fovFactor, 0.25, 30);
      this._camGoalTarget.set(m.centerX, targetY, m.centerZ);
      this._camGoalDist = dist;

      if (instant) {
        this._camTarget.copy(this._camGoalTarget);
        this._camDist = this._camGoalDist;
      }
    }

    _applyCameraTransform() {
      const dist = this._camDist * this._zoom;
      const pitchOffsetY = this._orbitPitch * this._metrics.height * 0.55;
      const camX = this._camTarget.x;
      const camY = this._camTarget.y + pitchOffsetY * 0.85;
      const camZ = this._camTarget.z + dist;

      this.camera.position.set(camX, camY, camZ);
      this._camLookAtVec.set(this._camTarget.x, this._camTarget.y - pitchOffsetY * 0.25, this._camTarget.z);
      this.camera.lookAt(this._camLookAtVec);

      if (this._modelRoot) {
        this._modelRoot.rotation.y = this._baseYaw + this._orbitYaw;
      }
    }

    /**
     * Switch framing preset smoothly: "face", "bust" (default), or "full".
     * @param {"face"|"bust"|"full"} mode
     * @param {boolean} [instant=false]
     */
    setFraming(mode, instant) {
      const normalized = FRAMING_MODES.includes(mode) ? mode : "bust";
      this._framing = normalized;
      // Gently reset custom zoom & pitch when user switches framing preset
      this._targetZoom = 1;
      this._targetOrbitPitch = 0;
      this._updateFramingGoal(Boolean(instant));
      if (instant) {
        this._zoom = 1;
        this._orbitPitch = 0;
        this._applyCameraTransform();
      }
      return this._framing;
    }

    getFraming() {
      return this._framing;
    }

    /**
     * Cycle framing preset ("bust" -> "full" -> "face" -> "bust") and return the new mode.
     * @returns {"face"|"bust"|"full"}
     */
    cycleFraming() {
      const idx = FRAMING_MODES.indexOf(this._framing);
      const next = FRAMING_MODES[(idx + 1) % FRAMING_MODES.length];
      return this.setFraming(next, false);
    }

    /**
     * Reset user drag orbit & pinch zoom smoothly.
     */
    resetView() {
      this._targetOrbitYaw = 0;
      this._targetOrbitPitch = 0;
      this._targetZoom = 1;
    }

    /**
     * Feed real-time speech RMS audio level (0..1) for smooth lip-sync.
     * @param {number} level01
     */
    setAudioLevel(level01) {
      this._rawAudioLevel = clamp(Number(level01), 0, 1);
    }

    /**
     * Set avatar conversational state.
     * @param {"connecting"|"listening"|"speaking"|"muted"|"idle"} state
     */
    setState(state) {
      const next = VALID_STATES.has(state) ? state : "idle";
      this._state = next;
      if (next === "muted" || next === "connecting") {
        this._rawAudioLevel = 0;
      }
    }

    getState() {
      return this._state;
    }

    _nextBlinkDelay() {
      return 2.5 + Math.random() * 3.0;
    }

    _stepBlink(dt) {
      const blinkDuration = 0.15;
      if (this._blinkPhase >= 0) {
        this._blinkPhase += dt;
        if (this._blinkPhase >= blinkDuration) {
          this._blinkPhase = -1;
          if (this._blinkDoubleQueued) {
            this._blinkDoubleQueued = false;
            this._blinkTimer = 0.14;
          } else {
            this._blinkTimer = this._nextBlinkDelay();
          }
          return 0;
        }
        // Quick close (0..0.06s), brief hold (0.06..0.08s), smooth open (0.08..0.15s)
        const p = this._blinkPhase;
        if (p < 0.06) {
          const k = p / 0.06;
          return k * k * (3 - 2 * k);
        }
        if (p < 0.08) {
          return 1;
        }
        const k = 1 - (p - 0.08) / 0.07;
        return clamp(k * k * (3 - 2 * k), 0, 1);
      }

      this._blinkTimer -= dt;
      if (this._blinkTimer <= 0) {
        this._blinkPhase = 0;
        this._blinkDoubleQueued = Math.random() < 0.12;
      }
      return 0;
    }

    _stepAnimation(dt) {
      this._elapsed += dt;
      const t = this._elapsed;

      // Smooth camera & orbit damping
      const camAlpha = 1 - Math.exp(-7.5 * dt);
      this._camTarget.lerp(this._camGoalTarget, camAlpha);
      this._camDist += (this._camGoalDist - this._camDist) * camAlpha;
      this._orbitYaw += (this._targetOrbitYaw - this._orbitYaw) * camAlpha;
      this._orbitPitch += (this._targetOrbitPitch - this._orbitPitch) * camAlpha;
      this._zoom += (this._targetZoom - this._zoom) * camAlpha;
      this._applyCameraTransform();

      // Lip-sync attack/release envelope
      const rate = this._rawAudioLevel > this._smoothAudioLevel ? 24 : 11;
      const envAlpha = 1 - Math.exp(-rate * dt);
      this._smoothAudioLevel += (this._rawAudioLevel - this._smoothAudioLevel) * envAlpha;
      if (this._rawAudioLevel <= 0.005 && this._smoothAudioLevel < 0.01) {
        this._smoothAudioLevel = 0;
      }

      if (!this.vrm) {
        // Gentle idle float/breathing for plain non-VRM .glb models
        if (this._modelRoot) {
          this._modelRoot.position.y = Math.sin(t * 1.5) * 0.005 * this._metrics.height;
        }
        return;
      }

      const b = this._bones;
      const s = this._armSign;
      const isSpeaking = this._state === "speaking" || this._smoothAudioLevel > 0.06;
      const isListening = this._state === "listening";
      const isConnecting = this._state === "connecting";
      const isMuted = this._state === "muted";

      const targetEnergy = isSpeaking ? 1 : isListening ? 0.45 : isConnecting ? 0.3 : isMuted ? 0.1 : 0.22;
      this._stateEnergy += (targetEnergy - this._stateEnergy) * (1 - Math.exp(-4.0 * dt));

      // Gentle continuous breathing on spine / chest
      const breathRate = isSpeaking ? 1.85 : 1.52; // ~0.24-0.29 Hz
      const breathWave = Math.sin(t * breathRate);
      const breathAmp = isSpeaking ? 0.019 : isMuted ? 0.01 : 0.014;
      const bodySway = Math.sin(t * 0.62) * (0.012 + 0.008 * this._stateEnergy);

      if (b.spine) {
        b.spine.rotation.set(
          -breathWave * breathAmp * 0.55 * s,
          Math.sin(t * 0.41) * 0.012,
          bodySway * 0.6 * s
        );
      }
      if (b.chest) {
        b.chest.rotation.set(
          -breathWave * breathAmp * 0.85 * s,
          0,
          bodySway * 0.4 * s
        );
      }

      // Maintain relaxed natural arms + tiny sympathetic breathing & speech micro-lift
      this._applyRestArmPose(breathWave, this._smoothAudioLevel);

      // Expressive head & neck motion per conversational state
      let headPitch = 0;
      let headYaw = 0;
      let headRoll = 0;

      if (isSpeaking) {
        const speechPulse = this._smoothAudioLevel;
        headPitch =
          Math.sin(t * 2.15) * 0.032 +
          Math.sin(t * 4.4) * 0.028 * speechPulse -
          0.015 * speechPulse;
        headYaw = Math.sin(t * 1.05 + 0.4) * 0.058 + Math.sin(t * 2.3) * 0.022 * speechPulse;
        headRoll = Math.sin(t * 0.88 + 1.1) * 0.044 + Math.cos(t * 1.9) * 0.018 * speechPulse;
      } else if (isListening) {
        // Attentive slight tilt & soft periodic nod
        const nodCycle = Math.pow(Math.max(0, Math.sin(t * 0.55)), 6);
        headPitch = Math.sin(t * 1.25) * 0.02 + nodCycle * Math.sin(t * 3.8) * 0.045;
        headYaw = Math.sin(t * 0.58) * 0.042;
        headRoll = 0.032 + Math.sin(t * 0.47 + 0.8) * 0.024;
      } else if (isConnecting) {
        headPitch = Math.sin(t * 1.1) * 0.018;
        headYaw = Math.sin(t * 0.85) * 0.05;
        headRoll = Math.sin(t * 0.65) * 0.035;
      } else if (isMuted) {
        headPitch = 0.025 + Math.sin(t * 0.75) * 0.01;
        headYaw = Math.sin(t * 0.35) * 0.018;
        headRoll = Math.sin(t * 0.3) * 0.014;
      } else {
        // Warm calm idle
        headPitch = Math.sin(t * 0.92) * 0.016;
        headYaw = Math.sin(t * 0.48) * 0.032;
        headRoll = Math.sin(t * 0.39 + 0.5) * 0.022;
      }

      // Split rotation across neck (35%) and head (65%) for organic posture
      if (b.neck) {
        b.neck.rotation.set(headPitch * 0.35 * s, headYaw * 0.35, headRoll * 0.35 * s);
      }
      if (b.head) {
        const headFrac = b.neck ? 0.65 : 1.0;
        b.head.rotation.set(headPitch * headFrac * s, headYaw * headFrac, headRoll * headFrac * s);
      }

      // Subtle warm smile expression (0.18 idle, 0.30 speaking)
      const targetHappy = isSpeaking
        ? 0.3
        : isListening
          ? 0.22
          : isConnecting
            ? 0.14
            : isMuted
              ? 0.1
              : 0.18;
      this._happyWeight += (targetHappy - this._happyWeight) * (1 - Math.exp(-5.0 * dt));

      // Eye blink
      const rawBlink = this._stepBlink(dt);
      let appliedHappy = this._happyWeight;
      if (this._happyBlocksMouth && this._smoothAudioLevel > 0.02) {
        appliedHappy = 0;
      }
      if (this._happyBlocksBlink && rawBlink > 0.05) {
        appliedHappy = 0;
      }
      this._setExpr("happy", appliedHappy);

      // Soften blink slightly while smiling so eyelids stay natural
      const blinkWeight = rawBlink * (1 - appliedHappy * 0.25);
      if (this._exprMap.blink) {
        this._setExpr("blink", blinkWeight);
      } else {
        this._setExpr("blinkLeft", blinkWeight);
        this._setExpr("blinkRight", blinkWeight);
      }

      // Apply organic vowel lip-sync weights
      const mouth = computeLipSyncWeights(this._smoothAudioLevel, t);
      this._setExpr("aa", mouth.aa);
      this._setExpr("oh", mouth.oh);
      this._setExpr("ih", mouth.ih);
      this._setExpr("ou", mouth.ou);
      this._setExpr("ee", mouth.ee);

      // Advance humanoid normalized->raw sync, expressions, lookAt & SpringBone hair/cloth physics
      this.vrm.update(dt);
    }

    _scheduleRaf() {
      if (this._rafId || this._disposed || !root || typeof root.requestAnimationFrame !== "function") {
        return;
      }
      this._rafId = root.requestAnimationFrame(() => {
        this._rafId = 0;
        if (!this._running || this._disposed) return;
        if (!this._isCanvasVisible()) {
          // Stop scheduling while hidden; ResizeObserver / visibilitychange / start() resumes
          return;
        }
        const now = nowMs();
        const rawDt = this._lastFrameMs > 0 ? (now - this._lastFrameMs) / 1000 : 0.016;
        this._lastFrameMs = now;
        const dt = clamp(rawDt, 0, MAX_DT_SEC);

        this._stepAnimation(dt);
        this.renderer.render(this.scene, this.camera);
        this._scheduleRaf();
      });
    }

    _cancelRaf() {
      if (this._rafId && root && typeof root.cancelAnimationFrame === "function") {
        root.cancelAnimationFrame(this._rafId);
      }
      this._rafId = 0;
    }

    start() {
      if (this._disposed) return;
      this._running = true;
      this.resize();
      if (this._isCanvasVisible() && !this._rafId) {
        this._lastFrameMs = nowMs();
        this._scheduleRaf();
      }
    }

    pause() {
      this._running = false;
      this._cancelRaf();
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this._running = false;
      this._loadToken += 1;
      this._cancelRaf();

      const c = this.canvas;
      if (c) {
        c.removeEventListener("pointerdown", this._onPointerDown);
        c.removeEventListener("pointermove", this._onPointerMove);
        c.removeEventListener("pointerup", this._onPointerUp);
        c.removeEventListener("pointercancel", this._onPointerCancel);
        c.removeEventListener("wheel", this._onWheel);
        c.removeEventListener("webglcontextlost", this._onContextLost, false);
        c.removeEventListener("webglcontextrestored", this._onContextRestored, false);
      }
      if (root && root.document) {
        root.document.removeEventListener("visibilitychange", this._onVisibilityChange);
      }
      if (this._resizeObserver) {
        this._resizeObserver.disconnect();
        this._resizeObserver = null;
      } else if (root && typeof root.removeEventListener === "function") {
        root.removeEventListener("resize", this._onWindowResize);
      }

      this._pointers.clear();
      this._disposeCurrentModel();

      if (this.renderer) {
        try {
          this.renderer.dispose();
        } catch (_err) {
          // Ignore
        }
        this.renderer = null;
      }
      this.scene = null;
      this.camera = null;
      this._emitStatus("disposed", {});
    }
  }

  return {
    VrmAvatarStage,
    computeLipSyncWeights,
    idbSave,
    idbLoad,
    idbClear,
    FRAMING_MODES,
    isWebGLSupported,
  };
});
