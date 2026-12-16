---
'octane': patch
---

Erase an account's saved reads on sign-out even when the data worker never opened its cache.

The data worker erased the account's cache only if it had already opened it. A fresh worker that had served only reads it never saves, such as a `persist: false` seed, opened the cache only when the signing-out tab asked it to clear it. Erasing then had to load the cache first, which took longer than recording the sign-out, so that tab's `retire()` resolved while the saved reads were still in IndexedDB. A page that closed or navigated away at that point could stop the worker before the erase finished. The cache also stayed on disk when the sign-out came from a tab without `persist`, or when another account signed in.

The worker now erases the account's cache on sign-out, and when another account signs in, whether or not it opened the cache. The tab that signs out is told last, once the erase has finished, so its `retire()` resolves only after the saved reads are gone. A tab that signs in while its account's cache is still being erased is served at once, and its cache reads and saves wait for the erase. Other accounts do not wait. Disposing a tab without signing out still keeps the cache for the account's other tabs. An explicit fence is unchanged, since activation already clears the grant it replaces.
