---
'octane': patch
---

`<style href precedence>` now works inside a condition, a `.map()`, a variable, a prop, and the children of a component. Its CSS was missing there, or the file didn't compile. In returned JSX, an `href` that isn't a fixed text (`<style href={id} precedence="low">`) no longer stops the page with "id is not defined". In an SVG, the style now goes to the `<head>` as well.
