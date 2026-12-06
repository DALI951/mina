# Mina

Mina is a standalone Android voice & chat companion app powered by Google Gemini. She starts with a completely blank memory book and learns about you from scratch, storing everything locally on your device.

## Features

- **Bring Your Own Gemini API Key**: No embedded keys or backend servers. On first launch, paste your own Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) — stored only on your device in `localStorage`.
- **Fast Text Chat & Local Memory Book**: Uses `gemini-3.5-flash` (with automatic model fallback) and saves facts, preferences, and memories locally in **Her Book** (`About you`, `How to treat you`, `Memories`) with JSON export/import.
- **Natural Voice TTS**: Auto-speak replies (on by default) using Gemini TTS with a 4-model fallback chain and 7 selectable voices, played through native Android `AudioTrack`.
- **Live Voice Calls**: Real-time bidirectional voice calls over Gemini Live (`models/gemini-3.8-live`) with native Android `AudioRecord` / `AudioTrack`, hardware DAC echo gating, and tap-to-interrupt.
- **Custom 3D VRoid Avatar (`.vrm` / `.glb`)**: Load your own VRM 0.x, VRM 1.0, or GLB avatar in **Her Book → Voice & App** or right inside a voice call — rendered offline with warm studio lighting, real-time lip-sync, eye blink, SpringBone hair physics, `Face` / `Bust` / `Full` framing controls, touch rotate/pinch-zoom, and a standalone 3D preview with voice lip-sync testing.
- **In-App Updates**: Checks GitHub Releases for newer APK versions and installs updates right from the app.

## Development

```bash
# Run unit & integrity tests
npm test

# Regenerate Android mipmap launcher icons
npm run icons
```

## Building the APK

Pushes to `main` or `v*` tags automatically run `npm test`, build the signed Android APK via GitHub Actions, and publish `mina-v1.1.0.apk` and `mina-latest.apk` to GitHub Releases.
