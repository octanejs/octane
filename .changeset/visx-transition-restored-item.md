---
"@octanejs/visx": patch
---

Animated axes, grids, bars, and glyphs keep an item that is removed and then restored before the next animation frame. It used to disappear. Unmounting during a leave transition now cancels its pending frame.

Strong components can call `useScreenSize` with `compiler.strongImports` on. It no longer reads the window inside a state updater.
