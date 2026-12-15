---
'octane': patch
---

The "Move to module worker" action no longer changes what a handler reads or which `try` sees it fail. It refuses a move where code that waits for the worker's result reads a ref's `current`, a module `let` that something assigns, or the scroll position or viewport size, since those would be read after the call resolves instead of when the event happened. A bare `return` among the statements that run before the call is awaited now awaits the call first, so a `try` around the handler's code still catches a worker failure; any other way out (a `throw`, a `break`, a return with a value) keeps the code where it was and the move is refused with a message. The profiling docs now say that a moved `useMemo` or render region suspends on every change of its inputs.
