---
'octane': patch
---

Build pages with a `<title>` in an expression inside a component: `<Layout>{title && <title>{title}</title>}</Layout>`, and the same with a ternary or in an array. These failed to compile, and a title in `.map((title) => <title>{title}</title>)` was missing from the page. A `<title>`, `<meta>` or `<link>` with a `key` in an element compiles now too.
