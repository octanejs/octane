---
'octane': patch
---

Decouple `Activity` from focus preservation, portal range scanning, and eager tracking hooks when refs, insertion effects, or portals are unused; gate `drainCommitRefs` and `refAttachQueue` reads in `runtime/engine.ts` on active ref drivers (`REF_ATTACH_DRIVER` / `drainRefDetaches`); and gate `isAggregatedFormControlProp` in `skipSpreadKey` on `FORM_CONTROL_ATTR`.
