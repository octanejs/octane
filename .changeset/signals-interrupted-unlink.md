---
'octane': patch
---

Stop a signal from keeping a subscriber after a render that runs out of native stack. When a render fails with `RangeError: Maximum call stack size exceeded`, Octane releases the signals its components read. If the stack ran out partway through one of those releases, the reader forgot the signal before the signal forgot the reader. Releasing it again then found nothing to stop, so the signal kept a subscriber that no component owned. Each dependency now drops the link from both nodes before it calls anything, so an interrupted release is either retried in full or already complete.
