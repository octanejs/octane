---
'octane': patch
---

Keep eligible inline and named callback refs attached to the same DOM node
across unrelated renders in both Strong and compatibility modes. Changing a
captured value still detaches the old callback before attaching its replacement.
