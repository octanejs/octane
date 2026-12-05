---
'octane': patch
---

Compile a keyed `.map()` whose row is an imported component, such as
`items.map((item) => <Row key={item.id} />)` with `import { Row } from './rows'`
or `import Row from './Row'`, to the native keyed list again. Since the
mapped-row key fix (#2459), these lists built an element descriptor for every
row on every render, so a parent update revisited and compared every memoized
row even when nothing changed. The row tag is still read before its key, and a
local binding that shadows an import keeps the descriptor path.
