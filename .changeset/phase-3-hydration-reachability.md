---
'octane': patch
---

Specialize default-options `hydrateRoot` calls, split early-binding presentation handoff into an opt-in driver, extract feature-specific hydration helpers into double-keyed sub-drivers with lazy seed JSON parsing, and guard passthrough-try and bailed-effect reconnection paths so hydrating and client bundles drop unused hydration machinery.
