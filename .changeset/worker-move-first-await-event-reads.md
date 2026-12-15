---
'octane': patch
---

The "Move to module worker" action now reads the event before the worker call when the handler's first `await` statement reads it, as in `await save(sum, event.currentTarget.value)`. That read used to stay after the call, where `currentTarget` is null, so a Strong module no longer compiled after the move. A statement that suspends before it reads the event, such as one with an `await` inside what it awaits, keeps the read where it was.
