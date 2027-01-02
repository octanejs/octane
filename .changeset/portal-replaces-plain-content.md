---
'octane': patch
---

An element, a list or text leaves the page now when a portal takes its place, as in `{menu ? createPortal(<Menu />, document.body) : open ? <p>Open</p> : null}`. In a `.map()` row, in an element next to another one in returned JSX, and in `createElement`, the old content stayed beside the portal. Each `ref` of the old elements is cleaned up once now, also when a portal or a component that takes their place waits for data after an interrupted transition.
