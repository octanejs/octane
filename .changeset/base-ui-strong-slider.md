---
'@octanejs/base-ui': patch
---

Make Slider Strong-ready and fix `PrehydrationScript` (D6). The script is marked with `trustHTML()` and no longer sets `suppressHydrationWarning`, because hydration keeps the server's script without comparing it. The slider thumb's native input drops its no-op suppression as well. The thumb re-measures its inset position on each value change through an explicit effect input. `PrehydrationScript` and Slider's context and utilities join the Strong declaration.
