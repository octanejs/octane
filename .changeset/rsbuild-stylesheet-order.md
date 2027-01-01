---
'@octanejs/rsbuild-plugin': patch
---

Link a page's stylesheets in the order in which Rspack loads them. The production server sorted them by file name, so the CSS of a component in a `<Hydrate>` block could lose against the page's CSS, and with Rspack 2.4 a page's CSS could lose against a shared component's. Files that pages share now come first, then the page's own, then those of `<Hydrate>` blocks.
