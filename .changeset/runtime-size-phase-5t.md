---
'octane': patch
---

Trim additional optional core and signal runtime machinery from minimal client bundles (Phase 5T): gate `bumpContextEpoch` on context usage, `isHostContextRequest` on `HOST_CONTEXT_REQUEST_USED`, `dom-binding-handoff` event registries on early binding handoff, `scopeSignalOwner` traversal checks on `FOR_SLOTS_USED`/`STRUCTURAL_SIGNAL_INSTANCE_KEY_USED`/`CHILDREN_SIGNAL_OWNERS_USED`, and optional signal features (`watched` observer promotion, scope effects teardown, owner lifecycle freeze tracking, `createScope` tracing, `NATIVE_DOM_VALUE`, `NATIVE_TRANSITION_CONSUMER`, `presentDuringFlush`, and unused `NativeReadDriver` capture helpers) behind zero-import capability flags.
