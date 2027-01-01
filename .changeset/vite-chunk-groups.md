---
'@octanejs/vite-plugin': patch
---

Build an app that sets Rolldown's `strictExecutionOrder: true`; the build stopped because of Rolldown's own helper module. If one of the app's chunk groups takes in Octane's runtime, the error now says how to keep it out.
