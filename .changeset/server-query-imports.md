---
'octane': minor
'@octanejs/rspack-plugin': minor
'@octanejs/vite-plugin': patch
---

Import a file's `module server` functions from another module with a `?server`
query, as in `import { getThread } from './thread.tsrx?server'`. The import
holds every export of the block and none of the component, so a route's loader
module can call them before the component's chunk loads. The browser gets the
same RPC stubs, under the same ids, as the file's own `import … from 'server'`.
On the server the import re-exports the plain module's functions, so the block
still evaluates once.

The neutral compiler reports these modules as a new `server-stubs` transform
kind, which Rspack's `getOctaneRspackBuildInfo` accepts. The Vite dev server now
loads a server function's module on its first call. Before this, a function
whose module only a lazily loaded browser chunk had reached answered 404 until a
server render evaluated that module.

TypeScript cannot resolve a query, so the Vite and Rspack plugins write
`src/serverImports.gen.d.ts`, which types each `?server` import under `src` with
the block's functions as the file's own `import … from 'server'` sees them.
Commit it. It declares one ambient module per imported file name, so two
imported files that share a name are left untyped, and the build warns. The
editor view of a file with a `module server` block now also exports the type
`_$_server_$_`, through which the declaration reads those functions.
