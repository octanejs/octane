---
'octane': patch
---

Fix a directive stored in a value reading a `var` too late on the server. When the
`var` was declared again later, declared further down, or set by a loop, the server
rendered its last value while the client rendered the one at the directive.
