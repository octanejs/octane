---
'octane': minor
---

Use `useDebouncedValue(query, 250)` to render the first value immediately and then
wait for 250 ms of quiet before publishing the latest value. It works in Strong
mode without an effect, a callback, or manual timer cleanup.
