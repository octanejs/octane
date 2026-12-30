---
'octane': patch
---

Keep server hydration ownership aligned with client split `<Hydrate>` extraction in returned JSX, so fallback or spread boundaries keep keyed server children and keyed block roots keep one range. A plain returned `<main><Hydrate when={load()}>...</Hydrate></main>` keeps its server-rendered page through hydration.
