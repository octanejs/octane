---
'octane': patch
---

Defer signal `graphBridge` construction behind `pendingHostRegistered`, guard non-`valueOnly` stored-state helpers in `signals/graph.ts` on `STORED_STATE_USED`, remove `restorePending` from the always-live `keyed` object, and skip native-read witness capture/validation/replay on read-free lowered pure signal declarations (`__octanePure` with read-free arguments).
