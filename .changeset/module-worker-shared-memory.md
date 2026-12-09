---
'octane': minor
---

A `module worker` call's `WorkerCallContext` gains `aborted`, which a loop that never awaits can poll, and `progress(value)`, which reports to the page's new `onProgress` option at most every 16 ms, always ending with the last report. In a cross-origin isolated page, `aborted` reads a flag the page shares with the call, so it turns true as soon as the page aborts. The Vite plugin's new `crossOriginIsolation` option serves the dev and preview servers with the COOP and COEP headers, and the dev server now sends `server.headers` with worker entries too.
