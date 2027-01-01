---
'octane': patch
---

Leave comments next to a removed name out of the browser's source maps too. In a `*.data.ts` file, `import { /* note */ db, limit } from './db.ts'` lost `db`, which only a serving function used, but the map still had the note.
