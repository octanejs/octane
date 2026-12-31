---
'@octanejs/rspack-plugin': patch
'@octanejs/rsbuild-plugin': patch
---

Build with Rspack and Rsbuild 2.4. Every build stopped with "Cannot set property layer of #<NormalModule> which has only a getter", unless `parallel` was `false`.

With Rspack 2.3.6 and 2.3.7, parallel builds again apply `layerSpecializations` and the production optimizations for CSS modules and imported components. They were skipped without an error.
