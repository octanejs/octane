---
'octane': patch
---

A `<style href precedence>` that is the only child of an element with a spread (`<section {...props}>`) or with `dangerouslySetInnerHTML` now loads its CSS in the browser as well. It was only there if the page came from the server.
