---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Start the `module worker` host when the app's base is on another origin, such as a CDN's (a Vite `base` URL, Rsbuild's `output.assetPrefix`, or Rspack's `output.publicPath`). A page can't start a worker from another origin's script, so every worker call failed with a `SecurityError`. Such a page now starts the worker from a `blob:` URL of its own that imports the host, which needs the other origin to send `Access-Control-Allow-Origin` and a Content Security Policy to allow `worker-src blob:`. The plugins add this only to builds whose base may be on another origin, so an app whose base is a path ships none of it, and a page on the host's own origin still starts the worker from its file.
