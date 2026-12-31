---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Leave the text of `module server` blocks, and of the functions that serve a `*.data.ts` module, out of the source maps for the browser. The compiled code doesn't contain them, but a build with source maps (`build.sourcemap` in Vite, `output.sourceMap.js` in Rsbuild) wrote the whole authored file into the maps, also with `inline` and `hidden`. The rest of each file and every line and column in it stay as they were, and so do the server's own maps. The default of a production build is no source maps.

If you published such maps, or gave them to an error tracking service, build again and replace them. Then replace every secret that was written directly into such a block or function. Values read from the environment were never in them.
