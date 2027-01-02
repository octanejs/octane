---
'octane': patch
---

Show the saved value when a request fails that replaced a restore. If something invalidated a read
while its saved value was still coming from storage, for example a feed that connected, the read
fetched at once and no longer looked at storage. Without a network, the app then showed an error
although it had a saved value. That value now shows, as stale.
