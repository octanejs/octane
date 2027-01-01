---
'octane': patch
---

Stream the late parts of a component that returns a fragment. If the fragment held a `<title>` or another head tag, an `@if` or another directive, a `<Suspense>` in it stayed at its fallback, and `onError` reported that the boundary "no longer has resumable work". `prerender` could fail on such a page with "exceeded 50 suspense passes".
