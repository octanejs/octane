---
'octane': patch
---

Hydrate `use()` of a `module server` call with the server's result as the browser would read it. Server rendering seeded the result as JSON, so a `Map` reached the page as `{}`, a `Date` as a string and hydration rendered the wrong data, while a `BigInt` crashed server rendering. It now seeds the result as devalue text, the format server function results already use, and hydration uses it without calling the server. A result devalue cannot encode, such as a class instance, fails server rendering with an error that names the server function, as a call from the browser would fail.
