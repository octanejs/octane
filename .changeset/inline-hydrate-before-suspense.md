---
'octane': patch
---

Keep the page when an app without Suspense renders a `<Hydrate split={false}>` first and a split `<Hydrate>`, one with a `fallback`, or a late `lazy()` after it. In production builds with 0.31.0 to 0.45.0, the next update removed the page with "Cannot set properties of undefined (setting 'hostEvents')".
