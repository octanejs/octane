---
'octane': patch
---

Read what a directive value needs where the value is written when rendering on the server, as the client does. A local assigned again after `const v = @if (…) { … }` no longer renders differently on the server and cause a hydration mismatch.
