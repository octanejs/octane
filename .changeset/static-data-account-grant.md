---
'octane': patch
---

Import `accountGrant` from `octane/data` to read `call[accountGrant]` in an
inline handler without importing the server runtime. The existing
`octane/data/server` export still provides the same symbol.
