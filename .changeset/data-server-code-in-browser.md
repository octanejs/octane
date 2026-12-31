---
'octane': patch
---

Keep more server code out of the browser's copy of a `*.data.ts` file. Octane removes the functions that serve your contracts and what only they use, but missed these:

- `const { db } = connect()`, `const [db] = connect()`, and a declared function or class. If only a serving function used them, `connect()` still ran in the browser. This happened with any `tsconfig.json`, in Vite, Rspack and Rsbuild.
- With Vite and `verbatimModuleSyntax: true`, a server module that a type comes from: `import { db, type Row } from './db.ts'`, or `import { type Row } from './db.ts'` on its own. The browser still loaded `db.ts`. An `import type { Row }` was never affected.
- A contract declared with `data.read(…)` after `import * as data from 'octane/data'`. Its function wasn't removed at all.

The client build now also checks for functions that it can't remove:

- **In a `*.data.ts` file it stops**, for example for `export default read(…)` or a contract inside an object. The error says where, and how to write the contract.
- **In any other file it warns.** Octane removes these functions only in `*.data.ts` and `*.data.js` files. A contract with its function in `contracts.ts` or in a component is sent to the browser with everything it imports. Move it to a `*.data.ts` file.

All of this has been so since 0.21.0. To check your own app, look in the JavaScript files of your build for text from your server modules, such as a table name or a log message. If it's there, build and deploy again with this version, and replace every secret that's written directly into those modules, also one passed to a call such as `new Pool('postgres://…')`. Values that the server reads from the environment were not in the files, unless the build writes them into the code, for example with Vite's `define`.
