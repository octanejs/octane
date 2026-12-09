---
'octane': minor
---

Hydrate `use()` of a `module worker` call with the server's result. Server rendering seeds the result as a structured clone, so a `Map`, `Date`, `BigInt`, typed array or shared reference reaches the page intact, and hydration uses it without calling the worker. A result that cannot be seeded, such as one holding an `Error`, fails server rendering with an error that names the worker function.
