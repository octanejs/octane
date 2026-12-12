---
'octane': patch
---

Server rendering again reads a `module server` export's promise at once when the export returns a promise that has already settled, such as one it memoizes, or one already fulfilled React-style with `status` and `value`. Since the previous release, each call wrapped the promise in a new one that did not know it had settled, so every streamed request showed the `@pending` fallback and sent the value in a later chunk, and `renderToStaticMarkup` rendered the fallback, or failed with "A component suspended without a Suspense boundary" when there was none. A call to an export whose memoized promise has rejected no longer reports that rejection again as unhandled.
