---
'@octanejs/xyflow': patch
---

Typecheck the shipped source cleanly in consumers that enable `exactOptionalPropertyTypes`. `ReactFlowProvider`, `NodeResizeControl`, `BaseEdge`, and `EdgeText` accept explicit `undefined` for their optional props, and `MiniMapNodeProps` and `ConnectionLineComponentProps` now include the `undefined` values custom components already receive.
