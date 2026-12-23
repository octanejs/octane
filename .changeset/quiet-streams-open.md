---
'octane': minor
---

Set `refreshOnConnect: true` on a feed to refresh covered reads when a subscription starts without a cursor. Yield an opening frame after the source is listening so changes made during setup are not missed.
