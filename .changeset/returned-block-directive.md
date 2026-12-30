---
'octane': patch
---

Render a directive or another block that is the only output of a `@{ }` block in returned JSX, such as `return <main>@{ @if (open) { <p>{label}</p> } }</main>`. It threw "label is not defined" in the browser.
