---
'octane': minor
---

Tell apart the `octane/data` writes a server may have from those it never got.
A shared tab whose port cannot send a write, such as one whose input cannot be
cloned, now rolls its edit back and rejects with a `DataError` whose `code` is
`'unsent'`; it used to reject with `DataUncertainError` and keep the edit on
screen. A write still pending when its store is retired or disposed still
rejects with `DataRetiredError`, which now has an `operationId` when the server
may have the write, so the app can look up its receipt before sending it again.
