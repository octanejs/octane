---
'octane': patch
---

Keep a value erased by `forget()` out of the shared cache when another tab took it from an offer.

With a shared data owner, a tab that opened from a server render offers its
seeded reads to the other tabs, and a tab holding an older value takes the
seed and saves it. When the seeded tab called `forget()` for that read, the
other tab could still save the seed it took from the earlier offer, so a new
tab or an offline store then restored the forgotten value without a request.
A tab that adopted a server render could do the same. Now no tab saves a value
loaded before an erase back to the cache. Each tab still shows what it holds.
