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

Fix two more crashes of the server ("v is not defined") with a directive that is used as a value:

- It contains a JavaScript `switch` that declares and changes a variable directly in a `case`: `const x = @if (open) { switch (kind) { case 1: let v = 0; v = 5; } … }`.
- It is a `@for` in a `@{ … }` inside a callback such as `.map((row) => …)`, and only its `@empty` uses `row`.

Strong mode now treats the variables of an arm as it does in `@if`. It accepts correct dependency lists there, such as `[n]`, which it used to reject. It can also report new errors: leave out the list for `OCTANE_STRONG_EXPLICIT_DEPENDENCIES`, remove or use the state for `OCTANE_STRONG_WRITE_ONLY_STATE`, and finish assigning the variable before the hook for `OCTANE_STRONG_UNTRACKED_EFFECT`.
