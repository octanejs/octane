---
'octane': patch
---

Skip a queued render whose block is deleted while its root render begins.

Entering a root's render frame can land a ViewTransition commit that was held
while the transition prepared (`beginRootRender` interrupts it). That commit,
or the layout cascade it runs, can unmount the block the drain is about to
render. The drain checked `block.disposed` only before entering the frame, so
it rendered the retired block anyway; a `useSignal$` in it then threw
`ScopeDisposedError` because its hook cleanup had already disposed the scope.
The drain now checks again after the frame opens and skips the block.
