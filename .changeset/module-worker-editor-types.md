---
'octane': minor
---

Editors and `octane-tsc` now type `module worker` blocks. The block lowers to checkable TypeScript, as `module server` blocks do. A function imported from `'worker'` is typed as the page calls it: async, with `WorkerCallOptions` in place of a final `WorkerCallContext`. The new `WorkerFunction` type from `octane/worker` names that signature. Imports of `x.tsrx?octane-worker` from other files are typed too: the Vite and Rspack plugins write `src/workerImports.gen.d.ts`, as they write `src/serverImports.gen.d.ts` for `?server` imports. Octane now depends on `@tsrx/core` ^0.13.3, which lowers several module block kinds in one file.
