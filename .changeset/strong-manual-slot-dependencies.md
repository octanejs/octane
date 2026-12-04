---
'octane': patch
---

Infer omitted dependency arguments in Strong hand-slotted modules. A package that declares both `hookSlots.manual` and `strong` now gets the same model as every other Strong module: an omitted or `undefined` dependency argument to an effect, `useMemo`, `useCallback`, or `useImperativeHandle` is filled in with the callback's inferred inputs, while the module's authored slot arguments stay as written. Before, such a call ran on every render with no diagnostic, and following the redundant-array hint switched an effect to every render. Hand-slotted modules that are not Strong keep their authored dependency lists unchanged.
