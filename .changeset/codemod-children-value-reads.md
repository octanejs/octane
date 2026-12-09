---
'@octanejs/codemod': patch
---

Mark a component `descriptorChildren` when it reads the value of its `children`: its type (`typeof children === 'string'`), whether it is set (`children || fallback`, `children ?? fallback`, `if (!children)`), its members (`children.length`), or its text, also through a renamed binding such as `{ children: title }`. Octane passes nested JSX as a render body, which is always set and is not a string, so a migrated `<Label>{title}</Label>` lost its string and `<Box>{show && <i />}</Box>` lost Box's fallback. Marked, the callers pass what React passes.
