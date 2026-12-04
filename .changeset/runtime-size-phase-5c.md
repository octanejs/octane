---
'octane': patch
---

Decouple plain root options (error callbacks and `identifierPrefix`) from signal-owner/lease root options, double-key slot-only `HydrationCapability` methods behind `HYDRATION_SLOTS`, and gate unused slot-kind branches in teardown and subtree walks so signal-free apps and simple hydrating roots drop unused runtime code.
