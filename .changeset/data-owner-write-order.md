---
'octane': patch
---

If a second write arrives while the owner is announcing the first, the owner now announces both writes to observing tabs in the same order. The owner skips unsent writes if the account changes during delivery.
