---
'octane': patch
---

Keep the server-rendered page when a component that returns JSX renders a keyed component, such as `<Profile key={user.id} />`. Hydration reported a mismatch and rendered the page again on the client.
