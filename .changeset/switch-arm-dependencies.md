---
'octane': minor
---

Fix hooks in a `@switch` arm that kept using the first value of a variable from the same arm. `useEffect`, `useMemo`, `useCallback` and the other hooks without a dependency list left such variables out of the list that Octane generates. These effects now run again when a value they read changes, as they already do in `@if`.

Strong mode now also checks these variables: complete the list for `OCTANE_STRONG_EXPLICIT_DEPENDENCIES`, or leave it out, and remove or use the state for `OCTANE_STRONG_WRITE_ONLY_STATE`.
