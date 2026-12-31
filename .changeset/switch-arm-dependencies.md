---
'octane': minor
---

Fix hooks in a `@switch` arm that kept using the first value of a variable from the same arm:

```tsrx
@case 'counter': {
	const [n, setN] = useState(0);
	const double = useMemo(() => n * 2); // stayed 0
	<button onClick={() => setN(n + 1)}>{double as string}</button>
}
```

`useEffect`, `useMemo`, `useCallback` and the other hooks without a dependency list left such variables out of the list that Octane generates. These effects now run again when a value they read changes, as they already do in `@if`.

Also fix server HTML that differed from the browser if a `@switch` is used as a value and an arm assigns its variable again after using it: `let m = 0; const label = @if (m === 0) { <b>{m as string}</b> }; m = 1;`. The server wrote 1 and the browser 0, so hydration discarded the server's content.

Strong mode now also checks the variables of an arm: complete the list for `OCTANE_STRONG_EXPLICIT_DEPENDENCIES`, or leave it out, and remove or use the state for `OCTANE_STRONG_WRITE_ONLY_STATE`.
