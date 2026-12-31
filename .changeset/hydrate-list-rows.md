---
'octane': patch
---

Keep the server HTML of a list whose rows compute something inside a `<Hydrate>`, for example `{rows.map((row) => <li key={row.id}><Hydrate when={onVisible}><p>{format(row)}</p></Hydrate></li>)}` with `const onVisible = visible()` outside of the component. The browser threw that HTML away and rendered the list again. With `<Hydrate split={false} when={never()}>` in the rows, their content disappeared from the page.
