---
'@octanejs/base-ui': minor
---

**Breaking:** `render` takes only a function. Passing an element, as in `render={<a href="/x" />}`, now throws an error that names the function form, and the `render` prop types no longer accept elements. Cloning an element needs `isValidElement` and `cloneElement`, which Strong mode rejects, and every component renders through the hook that did it.

To migrate, rewrite `render={<Button variant="outline" />}` as `render={(props) => <Button {...props} variant="outline" />}`. When the element sets event handlers, `className`, or `style`, merge them with `mergeProps(props, { ... })` from `@octanejs/base-ui/merge-props`, which is how the element form merged them. Pass an element's own `ref` to the Base UI component's `ref`, or merge it inside the rendered component with `useMergedRefs`. `MIGRATION.md` has examples.

The default element now renders through JSX, and the merged ref is built on the server too. The shared render hook and the components of every family that is now Strong-clean join the Strong declaration, which grows from 173 to 316 modules.
