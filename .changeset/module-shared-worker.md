---
'octane': minor
'@octanejs/rspack-plugin': minor
'@octanejs/lynx': patch
---

Add `module sharedWorker { … }` blocks to `.tsrx`. Their exports run in one
SharedWorker that every same-origin tab of the app shares, and the page calls
them as typed async functions, as it does a `module worker`'s, from
`'sharedWorker'` or `./file.tsrx?octane-shared-worker`. Each tab's calls,
aborts, progress, callbacks and streams stay its own. A closed tab's calls
abort in the worker. A call that a stopped worker never answered rejects and
is never sent again, and the next call starts a new worker.
`sharedWorkerScope(key)` from `octane/worker` gives the tabs that set one key
a worker of their own. A browser without `SharedWorker` runs the block as each
tab's own worker. On the server its calls reject. A shared block can't export
`pooled` functions. The Vite and Rspack plugins build every shared block into
`_octane/shared-worker-<hash>.js`, serve it at `_octane/shared-worker.js` on
the dev server, restart it on hot updates, and type cross-file imports in
`src/sharedWorkerImports.gen.d.ts`. Lynx rejects the block, as it does the
other module blocks.

`octane/compiler/bundler` no longer exports `WORKER_HOST_SOURCE`, which only
the Vite plugin used.
