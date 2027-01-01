---
'@octanejs/vite-plugin': patch
---

Link a page's stylesheets in the order of its imports, as the dev server loads them. The production server always linked the page's own file first, so its CSS lost against a shared component's even if the page imports it after the component. Where Vite merges CSS that belongs on both sides of another file, the order stays as it was.
