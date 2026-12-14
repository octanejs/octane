---
'octane': patch
---

Optimize portal batch mounting and teardown (coalesced append-only portal frontiers, raised spare frontier pool, zero-closure deferred portal teardown, HTML descriptor class fast path, and fresh de-opt host child paths), lower unblocked context-only components to `componentSlotLite`, and trim context/branch/signal-owner hot paths.
