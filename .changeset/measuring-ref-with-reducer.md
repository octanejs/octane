---
'octane': patch
---

Measuring an element in a ref no longer crashes a page that keeps the size in `useReducer`. With `<div ref={measure}>` and a `measure` function declared in the component, every `dispatch` rendered the component again, also if the reducer returned the same state. The new render had a new ref function, which measured and dispatched again, until the page failed with "Maximum update depth exceeded". The same went for refs in spread props, refs passed to a child, and effects with `null` as their dependencies. An action from a ref or an effect that changes nothing now ends there, as in React.
