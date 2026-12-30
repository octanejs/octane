---
'octane': patch
---

Keep the server-rendered page when a component that returns JSX renders a keyed component, such as `<Profile key={user.id} />`. Hydration reported a mismatch and rendered the page again on the client.

Split `<Hydrate>` ownership in returned JSX now matches the client for fallback and spread boundaries and keyed block roots, and a plain returned `<main><Hydrate when={load()}>...</Hydrate></main>` keeps its server-rendered page through hydration.
