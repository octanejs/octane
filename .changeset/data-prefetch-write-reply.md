---
'octane': patch
---

Fix `prefetch()` in `octane/data` finishing without a value when a write's reply carried the read it was loading. A route that awaited it could render its loading state and request the read again. The prefetch now waits until that value is validated, and loads again if it is refused.
