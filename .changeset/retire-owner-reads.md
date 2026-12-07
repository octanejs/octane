---
'octane': patch
---

Stop pending reads and write receipt lookups when the data owner retires an
account, even if the last tab went silent. A late reply from that account
cannot replace or erase the new account's cached answer.
