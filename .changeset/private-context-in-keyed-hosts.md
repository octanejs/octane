---
'octane': patch
---

A context provider in an element with a `key` no longer crashes a production build with "body is not a function". It happened when the context was created and used in one `.tsrx` file and the provider stood in an `@{ … }` template, as in `<section key={id}><Theme value={theme}>…</Theme></section>`. The same goes for a provider in a `<Fragment>` with a `key`, in `<html>`, `<body>` or `<noscript>`, and in HTML that the browser would rearrange, such as a `<div>` in a `<p>`.
