---
'octane': patch
---

`installTestClock()` from `octane/testing` takes options:

- `globals: true`: the clock also owns the app's and its libraries' `setTimeout`, `setInterval`, `requestAnimationFrame`, their clear functions, `Date.now()` and `performance.now()`. One `advance` moves them in time order with Octane's own work, and `uninstall()` restores them.
- `shuffle: seed`: host tasks, timers and frames that fall due at the same time run in an order drawn from the seed. Each kind still runs in the order it was scheduled.
- `budgetUnits: n`: each host task admits `n` producer units, such as query pulls, stream deliveries and signal publications. `1` is the worst case: every unit waits for the next task.
