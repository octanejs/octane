---
'octane': patch
---

Keep the server HTML of a list whose rows compute something inside a `<Hydrate>`, for example `{rows.map((row) => <li key={row.id}><Hydrate when={visible()}><p>{format(row)}</p></Hydrate></li>)}`. The browser threw that HTML away and rendered the list again.
