---
'octane': patch
---

Do not replay a replica's persistence request if sending it failed. A rejected
`forget()` could otherwise erase newer saved data when the owner was lost.
