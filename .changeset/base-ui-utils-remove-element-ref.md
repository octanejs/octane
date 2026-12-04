---
'@octanejs/base-ui-utils': minor
---

**Breaking:** the `./getReactElementRef` entry is removed. Its only caller was the element form of Base UI's `render`, which now takes only a function, and reading a ref off an element needs `isValidElement`, which Strong mode rejects. Pass the ref as a prop instead. Code that still inspects an element reads `element.props.ref`, where Octane keeps an element's ref. Base UI's `MIGRATION.md` has an example.

Every module the package ships except the development-only `StoreInspector` is now in its Strong declaration.
