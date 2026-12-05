---
'octane': patch
---

Move `enableOrderedInputProps` out of `enableHostDescriptors` so non-`<input>` JSX and descriptor bundles drop ordered input writers (`forms.ts`), and classify direct `createElement`/`cloneElement` calls imported from `'octane'` across `.ts`, `.js`, `.tsx`, and `.tsrx` modules so they install only the descriptor capabilities their static types and props can select.
