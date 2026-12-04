---
"octane": patch
---

Convert dead self-recursive runtime helpers to named function expressions, gate ref-only and effect-only Suspense/commit walks behind `REF_ATTACH_DRIVER` and `EFFECT_HOOKS`, lazily instantiate native-read deferred-ref tracking, and initialize optional signal drivers to `null` so `oxc` folds dead branches, saving ~2.1 KB gzip on `signal-counter` and ~1.8–2.0 KB gzip on `shell` / `shell_client`.
