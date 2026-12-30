---
'octane': minor
---

Add the `refreshOnConnect` option to `feed()`. With `refreshOnConnect: true`, a
first connection without a cursor to resume from reloads the reads in `covers`
once the source is listening. A change made after a read loaded and before the
feed was listening is then no longer missed, also in a tab that joins a feed
another tab already has open.
