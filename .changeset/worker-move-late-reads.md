---
'octane': patch
---

The "Move to module worker" action no longer changes what a handler reads or when it fails. It refuses a move where code that waits for the worker's result reads a ref's `current`, a module `let` that something assigns, the page, or the clock, since those would be read after the call resolves instead of when the event happened. It also no longer lets a handler that returns early leave the worker call unawaited, so a worker failure on that press is no longer unhandled; a bare `return` now awaits the call first, and any other way out (a `throw`, a `break`, a return with a value) keeps the code where it was and the move is refused with a message. The profiling docs now say that a moved `useMemo` or render region suspends on every change of its inputs.
