---
'@octanejs/base-ui': patch
---

Declare 108 of Base UI's shared-layer modules (`direction-provider`, `floating-ui-react`, `internals`, and `utils`) as Strong. They call Octane's `useLayoutEffect` directly instead of the `useIsoLayoutEffect` alias.

- `useTransitionStatus`, the lazily flipped side in anchor positioning, and similar prop-following state use linked state. They update in the render that sees the change, instead of through render-phase setters or effects.
- DOM measurements and platform checks render from layout snapshots or external stores.
- Composite lists flush once per registration change.

Modules that reach `useRenderElement`, `useAnimationsFinished`, or the hover flush in the popup store utilities stay outside the declaration for now. Their synchronous commits are observable and have no Strong form.
