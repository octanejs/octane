---
'octane': patch
---

`octane({ crossOriginIsolation: true })` from `octane/compiler/vite` no longer stops `vite preview` from sending the app's `server.headers`. Preview adds the COOP and COEP headers to the headers it would send anyway: `preview.headers` when the app or a plugin sets them, otherwise `server.headers`.
