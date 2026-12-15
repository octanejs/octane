---
'octane': minor
---

Type the bodies of `module worker` and `module sharedWorker` blocks against their
worker's global scope in editors and `octane-tsc`, while the page's code in the
same file keeps the DOM. `self` is a `DedicatedWorkerGlobalScope` or a
`SharedWorkerGlobalScope`, so a shared block's `self.name` and `self.onconnect`
typecheck and its `self.postMessage` does not, and a page global the worker lacks,
such as `document` or `window`, is a type error. `octane/worker` exports the
`WorkerGlobalScope`, `DedicatedWorkerGlobalScope` and `SharedWorkerGlobalScope`
types.
