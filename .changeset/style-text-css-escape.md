---
'octane': patch
---

A single string passed as ordinary `<style>` content now keeps CSS nesting and spaced range comparisons readable on the client and server instead of turning `<`, `>` and `&` into HTML entities. Text that could begin markup is written with a CSS escape.
