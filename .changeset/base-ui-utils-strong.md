---
'@octanejs/base-ui-utils': minor
'@octanejs/base-ui': patch
---

Make `@octanejs/base-ui-utils` a Strong package. It declares its modules in `"octane": { "strong": [...] }`, and its helpers now use Octane hooks the Strong compiler checks. `useIsoLayoutEffect` is Octane's `useLayoutEffect`. `useStableCallback` publishes the latest callback from an insertion effect, `useValueAsRef` updates from a layout effect, and `usePreviousValue` uses linked state. `ReactStore` publishes context callbacks at commit and infers the dependencies of its synced-value effects. Each `store.useState` subscribes on its own.

Breaking: `fastComponent`, `fastComponentRef`, and the `./fastHooks` entry are removed, because they set a module-level instance during render. Render components directly. Base UI's Dialog, Menu, Popover, PreviewCard, and Tooltip roots and triggers now do.
