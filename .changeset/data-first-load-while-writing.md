---
'octane': patch
---

Show a newly opened list while this tab, or another tab on the same data worker, keeps writing. Each confirmed write made the first load start over, so the list could stay on its loading state until the writes stopped. A view no longer starts over for a write to a type it doesn't show. Other first loads start over at most 20 times or for 2 seconds, then show the reply with the edits since, marked stale, and load again.
