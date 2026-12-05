# Migrating to the Base UI 1.8 binding

This binding targets `@base-ui/react` 1.8.0 and `@base-ui/utils` 0.4.0 through the companion `@octanejs/base-ui-utils` package. Upstream 1.8 parity does not by itself preserve the previously published Octane binding surface.

## Required Octane version

`@octanejs/base-ui`, `@octanejs/base-ui-utils`, `@octanejs/shadcn`, and `@octanejs/testing-library` peer on the current Octane minor line, like the other `@octanejs/*` packages; each package's `peerDependencies` names the range. Upgrade Octane in the same release as these bindings.

## Newly added APIs

- Select, Combobox, Autocomplete, Drawer, Navigation Menu, OTP Field, Scroll Area, Toolbar
- Temporal adapters (`date-fns` and `luxon` remain optional peers)
- `@octanejs/base-ui-utils` public utility entries, including the public store entry
- Octane `isInActScope` for testing helpers

## Replaced implementations

- Existing primitives are now upstream-shaped authored source with compiler-assigned hook slots, not the previous flat/manual-slot port
- The package export map is an explicit entry list instead of a wildcard
- Publication is authored Octane source only; the consuming application compiles it

## Removed APIs and entry points

- Precompiled CommonJS export conditions
- The previous `./*` wildcard export map. Import only documented public subpaths
- Previously exposed private Utils implementation paths. Import store utilities, including `StoreInspector`, from the public store entry

## `render` takes only a function

`render` no longer accepts an element. An element throws an error that names the function form. Rewrite each one as a function that spreads the props it receives:

```tsx
// Before
<Menu.Trigger render={<Button variant="outline" />} />

// After
<Menu.Trigger render={(props) => <Button {...props} variant="outline" />} />
```

When the element set event handlers, `className`, or `style`, merge them with `mergeProps` from `@octanejs/base-ui/merge-props`. The element form merged them this way, so handlers still chain and classes and styles still combine:

```tsx
<Select.Icon
	render={(props) => <ChevronDownIcon {...mergeProps(props, { className: 'size-4' })} />}
/>
```

An element's own `ref` was merged with Base UI's. Pass it to the Base UI component's `ref` instead, or merge it inside the rendered component with `useMergedRefs` from `@octanejs/base-ui-utils/useMergedRefs`. A `ref={[props.ref, myRef]}` array written inside the render function is new on every render, so it detaches and reattaches both refs each time.

## The package is Strong

Every module is declared Strong in `package.json` (`"octane": { "strong": [...] }`). A Strong application can require Strong dependencies without allowing this package:

```ts
// octane.config.ts
export default {
	compiler: { strong: true, strongDependencies: { require: true, allow: [] } },
};
```

Collapsible and the Accordion panel use `useTrackedLayoutSnapshot`, which needs the Octane minor that adds it. The peer range names it.

## Toast parts render from their content

`Toast.Title`, `Toast.Description`, and `Toast.Action` render when their content is renderable: their `children`, or else the toast's `title`, `description`, or `actionProps.children`. A `render` function's own children no longer count, because reading them needs `isValidElement`, which Strong mode rejects. A part whose only content came from its `render` function now renders nothing. Give the content to the toast or pass it as `children`:

```tsx
// Before: rendered even when the toast has no title
<Toast.Title render={(props) => <h2 {...props}>Saved</h2>} />

// After
<Toast.Title render={(props) => <h2 {...props} />}>Saved</Toast.Title>
```

## `getReactElementRef` is removed

`@octanejs/base-ui-utils/getReactElementRef` is no longer exported. Its only caller was the element form of `render`, and reading a ref off an element needs `isValidElement`, which Strong mode rejects. Pass the ref as a prop instead. Code that still inspects an element reads the ref from its props, where Octane keeps it:

```tsx
// Before
const childRef = getReactElementRef(children);

// After
const childRef = isValidElement<{ ref?: Ref<HTMLElement> }>(children)
	? (children.props.ref ?? null)
	: null;
```

## Compatibility retained from the previous Octane binding

These remain supported even though upstream 1.8 no longer documents them on the root barrel:

```ts
import { useMediaQuery } from '@octanejs/base-ui';

const wide = useMediaQuery('(min-width: 600px)');
```

`useMediaQuery(query)` still accepts an omitted options argument. The hook also remains at `@octanejs/base-ui/unstable-use-media-query`.

Named component aliases for Accordion, Collapsible, and Tabs, popup handle constructors and factories, toast manager helpers, and the Tabs value/orientation/activation-direction types remain available from their previous root and component subpaths.
