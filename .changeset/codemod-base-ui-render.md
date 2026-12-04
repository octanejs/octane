---
'@octanejs/codemod': patch
---

Rewrite an element passed to a Base UI component's `render` as the function `@octanejs/base-ui` now requires. `render={<Button variant="outline" />}` becomes `render={(props) => <Button {...props} variant="outline" />}`, and an element with event handlers, `className`, `style`, or a spread merges them with `mergeProps(props, { … })` from `@octanejs/base-ui/merge-props`, as the element form did. Each JSX branch of a conditional is rewritten too. An element with its own `ref`, and a `render` value passed through a variable, are reported instead of rewritten.
