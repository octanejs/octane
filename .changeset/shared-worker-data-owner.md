---
'octane': minor
'@octanejs/vite-plugin': minor
'@octanejs/rspack-plugin': minor
---

Serve `module sharedWorker` calls from the `octane/data` worker with the bundler option `sharedWorkerHost: 'dataWorker'`, which needs `dataWorker` or `dataClient`. A tab whose `sharedWorkerScope(key)` names its store's account then runs its calls and its store in one SharedWorker, on separate ports. The data worker serves only the blocks it was built with, so a tab of another build, such as a later deploy or a dev edit, runs its calls in its build's own `_octane/shared-worker-<hash>.js`, and no call runs twice or against another build's code.
