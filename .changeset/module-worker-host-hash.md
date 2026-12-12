---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Name a build's `module worker` file by its content, so it can be cached as immutable. Vite and Rspack builds now emit it as `_octane/worker-<hash>.js` under the app's base path, and the page starts the worker from that name. The hash covers every block the file holds, so a change to a block's code, or to a module only the worker imports, renames the file and the page that names it. The Vite dev server, and an Rspack build with hot updates such as its dev server's, still serve it at `_octane/worker.js`. Serve the built file as immutable, but not all of `_octane/`: the `octane/data` worker keeps its name at `_octane/data-worker.js`.
