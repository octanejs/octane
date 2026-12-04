---
'@octanejs/base-ui': patch
---

Make Drawer Strong-ready and declare it Strong. Drawer keeps its stores with `useInitialValue`, resets its popup height and its swipe state through linked state, writes the swipe reset function from a layout effect instead of during render, and reads its store refs through Effect Events. The Strong declaration grows from 770 to 779 modules.
