---
'@octanejs/app-core': patch
'@octanejs/vite-plugin': patch
---

Depend on `@ripple-ts/adapter` 0.5.9 instead of 0.4.0.

Octane imports only `is_rpc_request` and `build_rpc_lookup` from
`@ripple-ts/adapter/rpc`. Both functions, their type declarations and the RPC
path prefix are identical in 0.4.0 and 0.5.9, so server-function routing is
unchanged. The bump keeps the adapter on the same release line as the Ripple
runtime and Vite plugin that the benchmark fixtures now use.
