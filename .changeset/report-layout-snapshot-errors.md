---
'octane': patch
---

Report unhandled layout snapshot depth errors to the browser after removing the failed tree. `flushSync` returns normally, and error boundaries and root callbacks retain precedence.
