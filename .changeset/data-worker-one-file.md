---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Build the `octane/data` worker into one file. A Vite build emitted `_octane/data-worker.js` as a chunk that imported the modules it shares with the page from their own chunks, so the worker started with a chain of fetches. The Vite plugin now bundles the data worker's chunks into its one file, as it does the `module worker` host's, keeping relative asset URLs resolving where the build put them. The Rspack plugin built the data worker as an entry of the page's compilation, so `splitChunks: { chunks: 'all' }` or `runtimeChunk` split out chunks the worker never loaded, and it never started; it now builds the data worker in a child compilation, as it does the `module worker` host. A worker's child compilation now uses the page's `textTypes` project, so a production build with `textTypes` no longer fails when a worker imports a project `.tsrx` or `.tsx` module. The file keeps its name across deploys, so every tab still shares one SharedWorker.
