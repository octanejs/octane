---
'octane': patch
---

Keep the `<title>` of an SVG in the SVG when it comes from a list or a directive: `<svg>{points.map((point) => <title key={point.id}>{point.label}</title>)}</svg>`, and the same with `@for`, `@if`, `@switch`, `@try` or `<Activity>` in returned JSX. The browser moved the title to the page's `<head>`, where it could change the title of the tab. After server rendering it was in both places. A `<link>` in an SVG did the same.
