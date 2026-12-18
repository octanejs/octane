---
'octane': minor
---

Check `store.retirementSignal.reason?.cause` for `'owner-lost'` when a
replica closes after a failed heartbeat. This lets an app distinguish a
lost connection from an explicit refusal or sign-out.
