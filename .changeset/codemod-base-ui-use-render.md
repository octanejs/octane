---
'@octanejs/codemod': patch
---

Rewrite an element passed as Base UI's `useRender` `render` option as the function `@octanejs/base-ui` now requires, the same way as a component's `render`. `useRender({ render: <p /> })` becomes `useRender({ render: (props) => <p {...props} /> })`, and an element with event handlers, `className`, `style`, or a spread merges them through `mergeProps(props, { … })`. A forwarded `useRender({ render })` value that can hold an element is reported.
