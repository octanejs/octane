---
'octane': patch
---

Fix a production-only `body is not a function` crash when a component can return early before rendering a provider for a Context that is private to its module. This broke the cartesian and polar charts in `@octanejs/recharts` and the portaled menu in `@octanejs/select`.
