---
'octane': patch
---

Remove a component that waited for data when the page no longer returns it. With `return open ? <Details /> : null` as the only child of `<Suspense>`, the details stayed in the page after `open` became false if their first render had waited, for example in `use()`. After the next opening they were there twice. The same happened when `Details` chose between elements, as in `return empty ? <p>Nothing</p> : <section><Data /></section>`, when the page returned text or another component instead, in `<Activity>`, in list rows and on hydrated pages. Such a component also keeps its place now when a transition is split up while it arrives together with new neighbors. It could land behind them before.
