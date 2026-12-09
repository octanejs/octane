---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Start a page's `module worker` host from the app's base path. An app served under a Vite `base` such as `/app/`, or an Rspack `output.publicPath`, used to request `/_octane/worker.js` from the site root, where nothing is served, so every worker call failed. The page now asks for the URL the build serves the host from, and the Vite dev server serves it under `base`.
