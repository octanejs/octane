---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Start the `octane/data` worker from the app's base path. An app served under a Vite `base` such as `/app/`, or an Rspack `output.publicPath`, used to construct its SharedWorker at `/_octane/data-worker.js` on the site root, where nothing is served, so every tab fell back to a local store. The generated `octane/data/manifest` now tells `sharedOwner` the URL the build serves the worker from, and the Vite dev server serves it under `base`. Apps served from the site root keep the same URL.
