---
'octane': patch
---

Hydrate two more kinds of `module worker` and `module server` calls with the value the server rendered.

- A promise derived from a call with `then`, `catch` or `finally`, as in `use(load(id).then(pick))`, now seeds its value as devalue text, as the call's own promise already did. Before, it seeded JSON, so a `Map` reached the page as `{}`, a `Date` as a string, and a `BigInt` crashed server rendering. A derived value devalue cannot encode, such as a class instance, still seeds as JSON. A promise built from a call by `Promise.all` or an async function still seeds as JSON.
- Behavior change: a `module server` export that takes a `ServerCallContext` returns only plain data to the browser, so server rendering now fails with an error that names the function when `use()` reads a result the browser call could not receive, such as a `Map` or a `BigInt`, or a stream, which hydration cannot read back. Before, a `Map` rendered on the server and hydrated as `{}`, and a `BigInt` crashed server rendering with `Do not know how to serialize a BigInt`.
