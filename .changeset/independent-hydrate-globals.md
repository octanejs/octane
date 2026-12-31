---
'octane': patch
---

Render a `<Hydrate independent>` whose content uses a global such as `String`, `Math`, `Intl`, `console` or `window`. Before, the server render threw "Signal request arguments and seeds require acyclic plain data" or "window is not defined". An ordinary `<Hydrate>` no longer breaks the page if a global that it mentions doesn't exist, for example in `typeof analytics === 'undefined'`.
