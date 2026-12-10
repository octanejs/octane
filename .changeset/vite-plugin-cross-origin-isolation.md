---
'@octanejs/vite-plugin': patch
---

Pass `crossOriginIsolation` from `octane()` in `@octanejs/vite-plugin` to the compiler plugin, and declare it in the plugin's options type. The module worker guide and the build tools docs describe the option for this plugin, but it reached only `octane/compiler/vite`: with `octane({ crossOriginIsolation: true })` the dev and preview servers sent no `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy` header, and TypeScript rejected the option. Both servers now send `same-origin` and `require-corp`.

In dev, the responses the plugin's own routes and server functions send, error pages included, now carry Vite's `server.headers`, and with them these two. Before, a server-rendered page had none of them, so it was not cross-origin isolated even with the headers set. A route's own headers still replace any configured header of the same name, and a configured `Content-Length`, `Content-Encoding` or `Transfer-Encoding` is left off, since it describes no body the plugin writes.
