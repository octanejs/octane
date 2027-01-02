---
'octane': patch
---

In development and profiling builds, children that change to those of another component are shown now, as in `<div>{on ? props.children : props.other}</div>`. The page kept the old content or went empty there, while the production build was right.
