---
'octane': minor
---

Use `const [ref, size] = useElementSize('border-box')` from `octane/dom` to follow
an element's logical size in Strong mode without a layout effect. Attach the ref
to one element. The size is `null` until the first observation.
