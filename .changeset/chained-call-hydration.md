---
'octane': patch
---

Preserve the result of a `module worker` or non-contextual `module server` call through promise chains before `use()`. Hydration now reads the transformed value without repeating the call, even when it contains a `Map`, `Date`, `BigInt` or shared reference.
