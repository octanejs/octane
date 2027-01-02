---
'octane': patch
---

Warn in development when a `<title>`, `<meta>` or `<link>` that is a JSX value, such as `{url && <link rel="canonical" href={url} />}`, stays in the page. React moves it to the `<head>`. Put it in an `@if` or in a component of its own instead.
