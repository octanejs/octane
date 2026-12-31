---
'octane': patch
---

Fix `prefetch()` in `octane/data` finishing without a value, so that a route that awaited it rendered its loading state. This happened when a write's reply carried the read it was loading, and when a `refresh()` failed while the store was still restoring a saved value. The prefetch now waits for that value, and loads again if the reply's value is refused.
