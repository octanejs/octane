---
'octane': patch
---

Remove the old page when the document around it fails after hydration. In a TanStack Start app with a `shellComponent`, a header in the document that failed in an update left the whole old page in place, with the error message below it. `reset()` then added the page a second time. Now only the message shows, and `reset()` brings back one page.

The same goes for other apps that hydrate with `HYDRATION_RANGE_BOUNDARY`, and for an error in a cleanup of the fallback: the same `@catch` shows it, not the next one further out.
