# @octanejs/tanstack-router

## 0.3.33

### Patch Changes

- e692647: Keep a page from the server while something in the root route waits, as React's router does. A search in the header of a TanStack Start app, for example, left the whole page blank while it loaded, reset its state and never showed its result. If the header waited on the server already, the page stayed blank.

  With a `shellComponent`, the root route's `pendingComponent` now shows inside the shell. A root route that renders the document itself keeps its content while its loader or `beforeLoad` runs, for the same address or a new one, and can be used meanwhile.
- Updated dependencies [bf37765]
- Updated dependencies [86cbed8]
- Updated dependencies [4ee800c]
- Updated dependencies [25e6ff2]
- Updated dependencies [4532f4f]
- Updated dependencies [c2d04f8]
- Updated dependencies [fc9d8a9]
- Updated dependencies [b5333d8]
- Updated dependencies [e8fe0aa]
- Updated dependencies [a017520]
- Updated dependencies [0d52b68]
- Updated dependencies [b84e5b5]
- Updated dependencies [b79a7a7]
- Updated dependencies [e0ba66e]
- Updated dependencies [052ffdc]
- Updated dependencies [af4646c]
- Updated dependencies [fac83bf]
- Updated dependencies [b365c46]
- Updated dependencies [d1c766c]
- Updated dependencies [96eb1db]
- Updated dependencies [fac83bf]
- Updated dependencies [a8b757b]
- Updated dependencies [5452ece]
- Updated dependencies [ac6aa5f]
- Updated dependencies [a478b86]
- Updated dependencies [0815833]
- Updated dependencies [6a98e73]
- Updated dependencies [92ecc73]
- Updated dependencies [1530568]
- Updated dependencies [cf03765]
- Updated dependencies [6d67d36]
- Updated dependencies [c90ea9d]
- Updated dependencies [92aabd7]
- Updated dependencies [5d891ff]
- Updated dependencies [49a785a]
- Updated dependencies [4cb9e61]
- Updated dependencies [27712d1]
- Updated dependencies [d73d4cc]
- Updated dependencies [e27d119]
- Updated dependencies [03e47fc]
- Updated dependencies [ecc4575]
- Updated dependencies [bf9d906]
- Updated dependencies [96648cb]
- Updated dependencies [bfdd675]
- Updated dependencies [da09010]
- Updated dependencies [1854db5]
- Updated dependencies [13226be]
- Updated dependencies [8d86c19]
- Updated dependencies [8d8e5eb]
- Updated dependencies [3aefc66]
- Updated dependencies [7c7ce97]
- Updated dependencies [432efeb]
- Updated dependencies [7422c09]
- Updated dependencies [4ed5fb6]
- Updated dependencies [d96bdc2]
- Updated dependencies [b549b15]
- Updated dependencies [af0d14c]
- Updated dependencies [4734396]
- Updated dependencies [48bb499]
- Updated dependencies [3841988]
- Updated dependencies [84eda9d]
- Updated dependencies [c5b5164]
- Updated dependencies [4cc6593]
- Updated dependencies [313fed5]
- Updated dependencies [e5ea002]
- Updated dependencies [c3258c8]
- Updated dependencies [a210ff9]
  - octane@0.47.0

## 0.3.32

### Patch Changes

- Updated dependencies [232dc0f]
- Updated dependencies [586d5ba]
- Updated dependencies [0681425]
- Updated dependencies [c1ebc6e]
- Updated dependencies [5b51802]
- Updated dependencies [a93c5cb]
- Updated dependencies [ce836ed]
- Updated dependencies [be5d97b]
- Updated dependencies [83ecc35]
- Updated dependencies [2ae2d7a]
- Updated dependencies [b4e8546]
- Updated dependencies [291d910]
- Updated dependencies [829557f]
- Updated dependencies [6a3a48d]
- Updated dependencies [cfb46d0]
- Updated dependencies [cfb46d0]
- Updated dependencies [8640732]
- Updated dependencies [2f0672f]
- Updated dependencies [0a508ae]
- Updated dependencies [9124417]
- Updated dependencies [7d78868]
- Updated dependencies [c8b4810]
- Updated dependencies [236ad45]
- Updated dependencies [ed47d1e]
- Updated dependencies [424eb3e]
- Updated dependencies [02db097]
- Updated dependencies [4e34943]
- Updated dependencies [2ae2d7a]
- Updated dependencies [25c5da7]
- Updated dependencies [56c0026]
- Updated dependencies [7ceb484]
- Updated dependencies [cce4cf6]
- Updated dependencies [470c42f]
- Updated dependencies [a312e2a]
- Updated dependencies [79053a0]
- Updated dependencies [bec6f7a]
- Updated dependencies [1d01e99]
- Updated dependencies [1071186]
- Updated dependencies [adf6dc2]
- Updated dependencies [f52bb1c]
- Updated dependencies [c868379]
- Updated dependencies [c9d29ba]
- Updated dependencies [c1ebc6e]
- Updated dependencies [cb8aee8]
- Updated dependencies [a7396f6]
- Updated dependencies [724ad10]
- Updated dependencies [4b5b260]
- Updated dependencies [3fdc1eb]
- Updated dependencies [6d3516b]
- Updated dependencies [af6eed7]
- Updated dependencies [27bf6b9]
- Updated dependencies [0e8fb73]
- Updated dependencies [1078f9a]
- Updated dependencies [a57a39b]
- Updated dependencies [c9d29ba]
- Updated dependencies [0f3393c]
- Updated dependencies [7988928]
- Updated dependencies [fb476a1]
- Updated dependencies [ed03b5e]
- Updated dependencies [15a4552]
- Updated dependencies [6093526]
- Updated dependencies [8ca2541]
- Updated dependencies [5c8923f]
- Updated dependencies [36d401c]
- Updated dependencies [871648d]
- Updated dependencies [3886677]
- Updated dependencies [104b177]
- Updated dependencies [ad34df0]
- Updated dependencies [8527270]
- Updated dependencies [cee84c1]
- Updated dependencies [5e09f74]
- Updated dependencies [adfae90]
- Updated dependencies [0e9462f]
- Updated dependencies [1e89197]
- Updated dependencies [c62951c]
- Updated dependencies [fba5daa]
- Updated dependencies [528455b]
- Updated dependencies [fba5daa]
- Updated dependencies [be5ec43]
- Updated dependencies [3efc4dd]
- Updated dependencies [e21c631]
- Updated dependencies [9201bff]
- Updated dependencies [6c0f3ea]
- Updated dependencies [36af9c7]
- Updated dependencies [36af9c7]
- Updated dependencies [3e37186]
- Updated dependencies [427e019]
- Updated dependencies [5a980cf]
- Updated dependencies [5ec801b]
  - octane@0.46.0

## 0.3.31

### Patch Changes

- Updated dependencies [7e8111c]
- Updated dependencies [2a07c1f]
- Updated dependencies [aa8f075]
- Updated dependencies [e8ee682]
- Updated dependencies [e940942]
- Updated dependencies [b145de1]
- Updated dependencies [892e42a]
- Updated dependencies [892e42a]
  - octane@0.45.0

## 0.3.30

### Patch Changes

- Updated dependencies [ad55d8e]
- Updated dependencies [48f531c]
- Updated dependencies [48f531c]
- Updated dependencies [acde69c]
- Updated dependencies [371792a]
- Updated dependencies [f8a9caa]
  - octane@0.44.0

## 0.3.29

### Patch Changes

- Updated dependencies [6ef0ecb]
- Updated dependencies [85f6f9b]
- Updated dependencies [25a0d89]
- Updated dependencies [34226f3]
- Updated dependencies [a134f8b]
- Updated dependencies [a50d23d]
- Updated dependencies [62ef851]
- Updated dependencies [b3f05d0]
- Updated dependencies [58eff66]
- Updated dependencies [40d25b0]
- Updated dependencies [db71629]
- Updated dependencies [f8684fe]
- Updated dependencies [d2982b3]
- Updated dependencies [2dc1820]
- Updated dependencies [71a948d]
- Updated dependencies [f315423]
- Updated dependencies [f40566a]
- Updated dependencies [aa605aa]
- Updated dependencies [979ac90]
- Updated dependencies [708510c]
- Updated dependencies [0b1e21f]
- Updated dependencies [3f8fea3]
- Updated dependencies [05a193b]
- Updated dependencies [5bcb1ba]
- Updated dependencies [7fae475]
- Updated dependencies [8deaffb]
- Updated dependencies [8ff32dd]
- Updated dependencies [2c54336]
- Updated dependencies [281a4cd]
- Updated dependencies [fe2d72d]
- Updated dependencies [cc11d98]
- Updated dependencies [4e78f20]
- Updated dependencies [0203161]
- Updated dependencies [5c588c9]
- Updated dependencies [de1e767]
- Updated dependencies [8ebd0e7]
  - octane@0.43.0

## 0.3.28

### Patch Changes

- Updated dependencies [9df5be0]
- Updated dependencies [757b984]
- Updated dependencies [66977ba]
- Updated dependencies [6c9097a]
- Updated dependencies [6e4ca3f]
- Updated dependencies [f74c078]
- Updated dependencies [7ccdaf2]
- Updated dependencies [713c9c3]
- Updated dependencies [4dea5fe]
- Updated dependencies [e6d2b81]
- Updated dependencies [ce3c0e0]
- Updated dependencies [40fef25]
  - octane@0.42.0

## 0.3.27

### Patch Changes

- Updated dependencies [d759cc8]
- Updated dependencies [044319f]
- Updated dependencies [a388990]
- Updated dependencies [816a1c3]
  - octane@0.41.0

## 0.3.26

### Patch Changes

- Updated dependencies [d73df87]
- Updated dependencies [63185c3]
- Updated dependencies [b04e337]
- Updated dependencies [4267728]
- Updated dependencies [a5d07b2]
- Updated dependencies [cfc1798]
- Updated dependencies [cfc1798]
- Updated dependencies [f782515]
- Updated dependencies [2d23087]
- Updated dependencies [878e5dc]
- Updated dependencies [8e860a4]
- Updated dependencies [9e8d1eb]
- Updated dependencies [7694844]
- Updated dependencies [5ee98cb]
- Updated dependencies [906f9c2]
- Updated dependencies [df0d905]
- Updated dependencies [4257523]
- Updated dependencies [121c104]
- Updated dependencies [76227f7]
  - octane@0.40.0

## 0.3.25

### Patch Changes

- Updated dependencies [a4acb39]
- Updated dependencies [9b0d3ec]
- Updated dependencies [6adb54d]
- Updated dependencies [0ff87ab]
- Updated dependencies [4351449]
- Updated dependencies [df436ff]
- Updated dependencies [0bfba22]
- Updated dependencies [932bea7]
- Updated dependencies [7fead42]
  - octane@0.39.0

## 0.3.24

### Patch Changes

- Updated dependencies [fd3fa62]
- Updated dependencies [3caf92b]
- Updated dependencies [3bd668f]
- Updated dependencies [ed88723]
- Updated dependencies [159e971]
- Updated dependencies [aebeeca]
- Updated dependencies [7180895]
- Updated dependencies [ffc7908]
- Updated dependencies [6bef6fc]
- Updated dependencies [716eee7]
- Updated dependencies [e7aa04c]
- Updated dependencies [207894a]
- Updated dependencies [5755def]
- Updated dependencies [61ae6e5]
- Updated dependencies [7137c25]
- Updated dependencies [124a766]
- Updated dependencies [98ae3a9]
- Updated dependencies [417968d]
- Updated dependencies [2ecc291]
- Updated dependencies [4da7395]
- Updated dependencies [efdfd67]
- Updated dependencies [9f344bd]
- Updated dependencies [6dbf684]
- Updated dependencies [61b0546]
- Updated dependencies [148ec52]
- Updated dependencies [67a77ee]
- Updated dependencies [1829f39]
- Updated dependencies [270436b]
- Updated dependencies [3e3d1c1]
- Updated dependencies [66e6d2d]
- Updated dependencies [d32a9ed]
- Updated dependencies [74efb61]
- Updated dependencies [cb0e025]
- Updated dependencies [95b0ab3]
- Updated dependencies [6b4cda6]
- Updated dependencies [249ce44]
  - octane@0.38.0

## 0.3.23

### Patch Changes

- Updated dependencies [4392cee]
- Updated dependencies [00ccdc2]
- Updated dependencies [9fcbff2]
- Updated dependencies [117a556]
- Updated dependencies [111e0d7]
- Updated dependencies [752d0b3]
- Updated dependencies [739e7de]
- Updated dependencies [56e3b21]
- Updated dependencies [91bddbb]
- Updated dependencies [a72c279]
- Updated dependencies [a72c279]
  - octane@0.37.0

## 0.3.22

### Patch Changes

- 5cd936e: Optimize hot paths across spread-bearing host elements, keyed list reconciliation, synchronous `useSignal$` compilation, and streaming SSR:

  - Fast-path non-form spread host resolution, `data-*` attribute coercion, URL sanitization, `style` identity updates, and plain-to-signal spread binding transitions.
  - Avoid per-item property descriptor allocations in `mapSlot`, inline integer list key caching (`0..4095`), and latch `enableDescriptorCapabilities`.
  - Omit warm-plan registration for synchronous `useSignal$` chains and reuse a shared `<template>` per document in `parseTemplate`.
  - Recognize document roots wrapped in leading range-open comments and empty catch-guard `<template data-oct-b>` placeholders natively in `renderToReadableStream`, reuse a shared `TextEncoder`, discard leaf `done` boundary re-renders post-shell, and use stack-length replay snapshots.
  - Remove the redundant `finalizeDocumentShell` wrap in `@octanejs/tanstack-router`'s `renderRouterToStream`, and drain bot-mode streams concurrently with `stream.allReady` so multi-wave Suspense bot responses are fully buffered without backpressure deadlocks.
- Updated dependencies [9063ed8]
- Updated dependencies [ba68452]
- Updated dependencies [26160c0]
- Updated dependencies [5cd936e]
- Updated dependencies [a9da31a]
- Updated dependencies [3df6d8f]
- Updated dependencies [949d53b]
  - octane@0.36.0

## 0.3.21

### Patch Changes

- Updated dependencies [c4c53dc]
- Updated dependencies [9590c4a]
- Updated dependencies [46a4337]
- Updated dependencies [5f10ee9]
- Updated dependencies [830c318]
- Updated dependencies [d0d41e8]
- Updated dependencies [e328fe3]
- Updated dependencies [66b2874]
- Updated dependencies [6af3221]
- Updated dependencies [779223a]
- Updated dependencies [fe81886]
  - octane@0.35.0

## 0.3.20

### Patch Changes

- Updated dependencies [ce94c74]
- Updated dependencies [a24fb47]
- Updated dependencies [d1bd885]
- Updated dependencies [e213ea1]
- Updated dependencies [4162a6a]
- Updated dependencies [8605165]
- Updated dependencies [4a4c324]
- Updated dependencies [d5de206]
- Updated dependencies [7c5825b]
- Updated dependencies [91bcccb]
- Updated dependencies [3df594c]
- Updated dependencies [c805bf8]
- Updated dependencies [2a43be9]
- Updated dependencies [5e161ce]
- Updated dependencies [49b59fc]
  - octane@0.34.0

## 0.3.19

### Patch Changes

- cc4e238: Allow browser builds to omit function-valued form actions and the implicit transition around TanStack Router match commits. Set the bundler defines `__OCTANE_FUNCTION_FORM_ACTIONS__` and `__OCTANE_TANSTACK_ROUTER_TRANSITIONS__` to `false` independently. Both features remain enabled by default.
- 3b6ecc2: Add Strong mode compiler diagnostics for renderer-mismatched hook imports (`OCTANE_STRONG_WRONG_RENDERER_HOOK`), prop mutation during render (`OCTANE_STRONG_RENDER_PROP_MUTATION`), module-level variable writes during render (`OCTANE_STRONG_RENDER_MODULE_STATE_WRITE`), conditional or post-early-return hooks in React mode (`OCTANE_STRONG_REACT_HOOK_ORDER`), missing captured values in explicit `useMemo` dependency arrays (`OCTANE_STRONG_EXPLICIT_DEPENDENCIES`), component definitions created during render (`OCTANE_STRONG_NESTED_COMPONENT`), and JSX created inside a JavaScript `try/catch` during render (`OCTANE_STRONG_TRY_JSX`), update the CLI and MCP Strong diagnostic catalogs and migration skill, and align `@octanejs/remix-router` and `@octanejs/tanstack-router` Strong modules with the new checks.
- Updated dependencies [e8c4792]
- Updated dependencies [548d34c]
- Updated dependencies [b4794b9]
- Updated dependencies [d8c26f6]
- Updated dependencies [badb7a8]
- Updated dependencies [6d310f9]
- Updated dependencies [17e226b]
- Updated dependencies [edf67f8]
- Updated dependencies [40e8d1f]
- Updated dependencies [43682da]
- Updated dependencies [a90a705]
- Updated dependencies [4611a4d]
- Updated dependencies [325c09e]
- Updated dependencies [622c28f]
- Updated dependencies [a2f963c]
- Updated dependencies [cc4e238]
- Updated dependencies [35a00c8]
- Updated dependencies [5eeb01a]
- Updated dependencies [6821d2d]
- Updated dependencies [43682da]
- Updated dependencies [d46ad90]
- Updated dependencies [77c4f90]
- Updated dependencies [aa96ae1]
- Updated dependencies [f77b289]
- Updated dependencies [0d2386b]
- Updated dependencies [9ec0f43]
- Updated dependencies [3b6ecc2]
- Updated dependencies [8fb6721]
- Updated dependencies [da01f02]
- Updated dependencies [76bc3b5]
  - octane@0.33.0

## 0.3.18

### Patch Changes

- Updated dependencies [2445b2b]
- Updated dependencies [b5e19ba]
- Updated dependencies [ad75044]
- Updated dependencies [26e5fad]
- Updated dependencies [e704632]
- Updated dependencies [91629fb]
- Updated dependencies [984ab78]
- Updated dependencies [970cb1f]
- Updated dependencies [ee8f45d]
- Updated dependencies [6a7b473]
- Updated dependencies [dabd2c6]
- Updated dependencies [83c4db3]
- Updated dependencies [3aa600c]
- Updated dependencies [f7d38e8]
- Updated dependencies [22c366f]
- Updated dependencies [07647a9]
- Updated dependencies [30abd69]
- Updated dependencies [daf54b9]
- Updated dependencies [26a845f]
- Updated dependencies [a0d93d4]
- Updated dependencies [b4319d8]
- Updated dependencies [ffa6a27]
- Updated dependencies [4657400]
- Updated dependencies [26d3237]
- Updated dependencies [2e9079e]
- Updated dependencies [a53d6d7]
- Updated dependencies [3684a90]
- Updated dependencies [bf2218d]
- Updated dependencies [f86e827]
- Updated dependencies [49415c6]
- Updated dependencies [d0c8de0]
- Updated dependencies [0b66ca0]
- Updated dependencies [0a7cdc4]
- Updated dependencies [644caba]
- Updated dependencies [a866184]
- Updated dependencies [0bea5ea]
- Updated dependencies [b398689]
  - octane@0.32.0

## 0.3.17

### Patch Changes

- Updated dependencies [2da5028]
- Updated dependencies [26ab695]
- Updated dependencies [35599c1]
- Updated dependencies [95456af]
- Updated dependencies [1100da2]
- Updated dependencies [a3a30cd]
- Updated dependencies [d1cf1c5]
- Updated dependencies [5e0e039]
- Updated dependencies [a893f98]
  - octane@0.31.0

## 0.3.16

### Patch Changes

- aa579bc: Close each Strong declaration over its own imports, so a Strong module no longer loads a module of the same package that compiles without Strong mode. Each newly declared module already passes Strong mode unchanged.

  - `@octanejs/base-ui-utils`: the `./store` entry module leaves the declaration, because it re-exports the non-Strong `StoreInspector`.
  - `@octanejs/floating-ui` moves `deepEqual`, `getDPR`, and `roundByDPR` into their own module, so `useFloating` stops loading the hook helpers, and declares that module and `internal.ts`.
  - `@octanejs/tanstack-router` declares its asset-key, router-context, and history-state modules.
  - `@octanejs/tanstack-start` declares its client `hydrateStart` module.
  - `@octanejs/three` declares the core driver, props, attach, constructor, catalogue, and event modules, and the web `measure` module.
- Updated dependencies [e3441b3]
- Updated dependencies [ef3d4bd]
- Updated dependencies [ef3d5b2]
- Updated dependencies [6d770a9]
- Updated dependencies [474ab8f]
- Updated dependencies [2e9817f]
- Updated dependencies [b804675]
- Updated dependencies [07734ca]
- Updated dependencies [ac471ad]
- Updated dependencies [9427d0f]
- Updated dependencies [40cfb0e]
- Updated dependencies [ed339ed]
- Updated dependencies [5dddd8b]
- Updated dependencies [8e2c523]
- Updated dependencies [485a1b8]
- Updated dependencies [87f554f]
- Updated dependencies [7610158]
- Updated dependencies [f364aef]
- Updated dependencies [2d573e4]
- Updated dependencies [417c50d]
- Updated dependencies [dd75681]
- Updated dependencies [266ef48]
- Updated dependencies [11cbcc0]
- Updated dependencies [3a9b924]
- Updated dependencies [7838acb]
- Updated dependencies [b4a5a99]
- Updated dependencies [8c9bcf3]
- Updated dependencies [7d026c4]
- Updated dependencies [5aae7f4]
- Updated dependencies [bc5996e]
  - octane@0.30.0

## 0.3.15

### Patch Changes

- Updated dependencies [abcc48e]
- Updated dependencies [609e0cf]
- Updated dependencies [d943556]
- Updated dependencies [4756ada]
- Updated dependencies [7878a61]
- Updated dependencies [54776b8]
- Updated dependencies [8c9aca3]
- Updated dependencies [4004b66]
- Updated dependencies [3f00b9f]
- Updated dependencies [b5f4c04]
  - octane@0.29.0

## 0.3.14

### Patch Changes

- Updated dependencies [b81fa19]
- Updated dependencies [036063e]
- Updated dependencies [513a809]
- Updated dependencies [7418b57]
- Updated dependencies [e833687]
- Updated dependencies [457ac5f]
- Updated dependencies [3baf57f]
- Updated dependencies [26cfcb9]
- Updated dependencies [3435626]
- Updated dependencies [199e5a5]
- Updated dependencies [ca40c96]
- Updated dependencies [1c253cb]
  - octane@0.28.0

## 0.3.13

### Patch Changes

- Updated dependencies [49c29fd]
- Updated dependencies [022f8e2]
- Updated dependencies [2e94006]
  - octane@0.27.0

## 0.3.12

### Patch Changes

- Updated dependencies [d0ad25e]
- Updated dependencies [fd8f2a3]
- Updated dependencies [604f4fc]
- Updated dependencies [f5f036b]
- Updated dependencies [a3cb80c]
- Updated dependencies [82bf618]
- Updated dependencies [7c4e749]
  - octane@0.26.0

## 0.3.11

### Patch Changes

- Updated dependencies [27d219c]
- Updated dependencies [19d6c6f]
- Updated dependencies [79df583]
- Updated dependencies [cabb8a7]
- Updated dependencies [5d2cfb1]
- Updated dependencies [aa6d735]
- Updated dependencies [1973a9d]
- Updated dependencies [31d39db]
- Updated dependencies [aae666f]
  - octane@0.25.0

## 0.3.10

### Patch Changes

- Updated dependencies [0a71dc2]
- Updated dependencies [683ae6f]
- Updated dependencies [2209592]
- Updated dependencies [e5a7d65]
- Updated dependencies [be45e99]
- Updated dependencies [29a1fc2]
- Updated dependencies [cdc0785]
- Updated dependencies [b4485f6]
- Updated dependencies [a9f89b6]
- Updated dependencies [c9d063a]
  - octane@0.24.0

## 0.3.9

### Patch Changes

- Updated dependencies [18ceb2a]
- Updated dependencies [0d388ad]
- Updated dependencies [685e1a7]
- Updated dependencies [adc43d2]
- Updated dependencies [247be5a]
- Updated dependencies [2277400]
- Updated dependencies [591b885]
- Updated dependencies [11a2e2c]
- Updated dependencies [ebb5ca4]
- Updated dependencies [d85efff]
- Updated dependencies [6a1e0c4]
- Updated dependencies [e4338ff]
- Updated dependencies [eba13ee]
- Updated dependencies [57c2638]
- Updated dependencies [6d8e877]
  - octane@0.23.0

## 0.3.8

### Patch Changes

- b6dbbe0: `octane` and `octane/server` now export only public API. Compiler-emitted
  helpers, binding infrastructure and test-only hooks (`template`, `bag*`,
  `evt*`, `withSlot`, `hookSlots`, `injectStyle`, `drainPassiveEffects`, the
  `ssr*` string builders, and every `__`-prefixed name) move to
  `octane/internal/client` and `octane/internal/server`, and compiled output
  imports them from there. Server builds retarget `octane/internal/client` to
  `octane/internal/server`, as they already do for bare `octane`.
  `FragmentInstance` stays public on `octane`. Universal renderer output imports
  its one shared helper, `__methodDep`, from `octane/internal/universal-children`,
  so it never reaches the DOM runtime.

  With an explicit `runtime` that selects Octane's CommonJS build, the Rspack
  plugin resolves the internal entries from the same build, so compiled helpers
  share that runtime instance.

  Bindings that hand-import these helpers now read them from the internal
  entries. Recompile any code that was compiled by an earlier Octane compiler,
  because that output imports the helpers from `octane`.
- Updated dependencies [a245b0c]
- Updated dependencies [857b26e]
- Updated dependencies [1c62ea0]
- Updated dependencies [56d7687]
- Updated dependencies [343bbec]
- Updated dependencies [2aae6b0]
- Updated dependencies [b6dbbe0]
- Updated dependencies [dff5a90]
- Updated dependencies [ad10124]
- Updated dependencies [00e05f6]
- Updated dependencies [1931c90]
- Updated dependencies [c1788cc]
  - octane@0.22.0

## 0.3.7

### Patch Changes

- Updated dependencies [23c13d1]
- Updated dependencies [03addab]
- Updated dependencies [12dbf62]
- Updated dependencies [5faf206]
- Updated dependencies [e44f566]
- Updated dependencies [1985ce9]
- Updated dependencies [f94ced3]
- Updated dependencies [40d070e]
- Updated dependencies [249dce4]
- Updated dependencies [e50b52b]
- Updated dependencies [60dff19]
- Updated dependencies [643f476]
- Updated dependencies [1cd087c]
- Updated dependencies [1ffb942]
- Updated dependencies [e2beb61]
- Updated dependencies [799c4d4]
- Updated dependencies [494e47b]
- Updated dependencies [2e1f7f1]
  - octane@0.21.0

## 0.3.6

### Patch Changes

- Updated dependencies [32e6a02]
- Updated dependencies [dea55aa]
- Updated dependencies [84cd776]
- Updated dependencies [3735d72]
- Updated dependencies [90721b3]
- Updated dependencies [6c5c451]
  - octane@0.20.0

## 0.3.5

### Patch Changes

- Updated dependencies [aa7068e]
- Updated dependencies [bdd71fa]
- Updated dependencies [d3994e6]
- Updated dependencies [801df5d]
- Updated dependencies [82828d1]
- Updated dependencies [a588f5d]
- Updated dependencies [901e2c5]
- Updated dependencies [1005f7d]
- Updated dependencies [e452908]
- Updated dependencies [51227c8]
- Updated dependencies [d058a1c]
- Updated dependencies [8274f84]
- Updated dependencies [349a168]
- Updated dependencies [f4f9658]
- Updated dependencies [ecf05ed]
- Updated dependencies [1247dfd]
- Updated dependencies [6fd588c]
- Updated dependencies [4f51cc8]
- Updated dependencies [1950df7]
- Updated dependencies [f35440d]
- Updated dependencies [b1d701b]
- Updated dependencies [69eafbb]
- Updated dependencies [5fa8210]
- Updated dependencies [cc568ff]
- Updated dependencies [df79854]
- Updated dependencies [1ada0a3]
- Updated dependencies [28b5ebf]
- Updated dependencies [aba2955]
- Updated dependencies [523bf0e]
- Updated dependencies [f5a9920]
- Updated dependencies [d6b46e7]
- Updated dependencies [489470f]
- Updated dependencies [271454d]
- Updated dependencies [10bf0fa]
- Updated dependencies [bc63bc3]
- Updated dependencies [4706e9c]
- Updated dependencies [15c0987]
- Updated dependencies [e811e62]
- Updated dependencies [ff666bb]
- Updated dependencies [6b8a3b3]
- Updated dependencies [9c2054c]
- Updated dependencies [ef249e7]
- Updated dependencies [f16b371]
- Updated dependencies [7cde992]
  - octane@0.19.0

## 0.3.4

### Patch Changes

- Updated dependencies [7a917ac]
- Updated dependencies [14af2dc]
- Updated dependencies [9507c7b]
- Updated dependencies [7a0fa8a]
- Updated dependencies [45536c1]
- Updated dependencies [cb13e64]
- Updated dependencies [9a756ff]
- Updated dependencies [35f0615]
- Updated dependencies [cd695f2]
- Updated dependencies [229c9fa]
- Updated dependencies [c6641b6]
- Updated dependencies [a5b9bef]
- Updated dependencies [ff21aac]
- Updated dependencies [30acf9b]
- Updated dependencies [01a68e4]
- Updated dependencies [c3bea0c]
- Updated dependencies [bbbb499]
- Updated dependencies [c493477]
- Updated dependencies [33224c9]
- Updated dependencies [dd23f96]
- Updated dependencies [cbadc1e]
- Updated dependencies [13f4a75]
- Updated dependencies [e6024c4]
- Updated dependencies [36a0ac5]
- Updated dependencies [116bb8c]
- Updated dependencies [98de84e]
- Updated dependencies [d2a12e2]
- Updated dependencies [0b487b9]
- Updated dependencies [69b5971]
- Updated dependencies [79e59b7]
- Updated dependencies [08c8f21]
- Updated dependencies [52963f5]
- Updated dependencies [7d04546]
- Updated dependencies [0c0ab0d]
- Updated dependencies [e43ef86]
- Updated dependencies [46e438c]
- Updated dependencies [235acdb]
- Updated dependencies [4ae0559]
- Updated dependencies [a60018e]
- Updated dependencies [998ad73]
- Updated dependencies [42d6270]
- Updated dependencies [4abf364]
- Updated dependencies [988a2d0]
- Updated dependencies [7240091]
- Updated dependencies [3158125]
- Updated dependencies [6fe9c4e]
- Updated dependencies [598df83]
- Updated dependencies [173a573]
- Updated dependencies [6921d3d]
- Updated dependencies [09160df]
- Updated dependencies [db22792]
- Updated dependencies [aa67310]
- Updated dependencies [84ae971]
- Updated dependencies [f3e22ba]
- Updated dependencies [b117586]
- Updated dependencies [92ad772]
- Updated dependencies [296e948]
  - octane@0.18.0

## 0.3.3

### Patch Changes

- 5a5aa6c: The compiled `Html`, `Head`, and `Body` leave their server-only `<html>`, `<head>`, and `<body>` elements out of client builds.
- 4f74b00: Resolve the current history entry when it changes before a router provider mounts. An in-flight load for the same entry continues through mount.
- 74ae9e7: Browser builds resolve the compiled document's server-only `<html>`, `<head>`, and `<body>` components to an empty stub, so a client bundle no longer keeps the element-descriptor factory they need.
- 21f3bbf: Declare the package's Strong modules with `"octane": { "strong": … }`, so applications that set `compiler.strongDependencies.require` can render them.
- 3378352: Strong mode reports `OCTANE_STRONG_READ_ONLY_STATE` when a declaration takes a
  `useState` value and discards its setter. Derive render values from their inputs
  and use `useRef` or `useLazyRef` for values kept for events or effects. The TanStack
  Devtools binding now keeps its imperative instance in a lazy ref.
- Updated dependencies [bf398e2]
- Updated dependencies [cd974fa]
- Updated dependencies [61e724f]
- Updated dependencies [3c4f5ad]
- Updated dependencies [ac86023]
- Updated dependencies [3dc24cf]
- Updated dependencies [5add880]
- Updated dependencies [75bcd35]
- Updated dependencies [5af6e70]
- Updated dependencies [f925209]
- Updated dependencies [6512e48]
- Updated dependencies [4258cf5]
- Updated dependencies [343be9a]
- Updated dependencies [792af47]
- Updated dependencies [a2fa609]
- Updated dependencies [1325880]
- Updated dependencies [0fda24c]
- Updated dependencies [5a5aa6c]
- Updated dependencies [3975992]
- Updated dependencies [7db3f95]
- Updated dependencies [1868a5b]
- Updated dependencies [e821117]
- Updated dependencies [6fa5f7f]
- Updated dependencies [435bdac]
- Updated dependencies [67298b5]
- Updated dependencies [4b64604]
- Updated dependencies [b244f8c]
- Updated dependencies [c9bcc4f]
- Updated dependencies [909a2ed]
- Updated dependencies [613a05a]
- Updated dependencies [acadce2]
- Updated dependencies [2c9d3e3]
- Updated dependencies [04b73de]
- Updated dependencies [898c502]
- Updated dependencies [0d65190]
- Updated dependencies [3778ae7]
- Updated dependencies [64d779e]
- Updated dependencies [ecd6844]
- Updated dependencies [5450451]
- Updated dependencies [d5d6be8]
- Updated dependencies [26b65e9]
- Updated dependencies [21f3bbf]
- Updated dependencies [b42faf3]
- Updated dependencies [3378352]
- Updated dependencies [ad6cb45]
- Updated dependencies [2060f37]
- Updated dependencies [895fc94]
  - octane@0.17.0

## 0.3.2

### Patch Changes

- Updated dependencies [de689bf]
- Updated dependencies [a7457a1]
- Updated dependencies [b7e4965]
- Updated dependencies [f47ddbf]
- Updated dependencies [0764a19]
- Updated dependencies [c08072b]
- Updated dependencies [8aa17d0]
- Updated dependencies [b7e4965]
- Updated dependencies [1580f0c]
- Updated dependencies [f3998b0]
- Updated dependencies [9ab525f]
- Updated dependencies [3827e24]
- Updated dependencies [3c05c86]
- Updated dependencies [af767d7]
- Updated dependencies [31d7f86]
- Updated dependencies [1085e32]
- Updated dependencies [41ba7bd]
  - octane@0.16.0

## 0.3.1

### Patch Changes

- Updated dependencies [ba56ef8]
- Updated dependencies [b7def42]
- Updated dependencies [c62bf86]
- Updated dependencies [4f6852b]
- Updated dependencies [a37bddf]
  - octane@0.15.0

## 0.3.0

### Minor Changes

- a3a2b9b: Add a Strong preconfigured provider for compiled routes and use it in compiled Start. Navigation acknowledgement now belongs to the mounted router and resolves only after the offered match tree commits. The existing provider continues to accept synchronous router option props.
- 600442e: Expose a headless router entry for applications that manage their own rendering, and preserve existing browser-entry state when initializing router history.

### Patch Changes

- ed6845c: Pass resolved `createLink` children as a `children` prop so custom components can use their fallback label when children are omitted.
- 2c635ad: Move compiled Router failure presentation into the Strong match tree and preserve synchronous error reporting through the owning catch arm.
- f665de9: Move compiled pending-route presentation and transition suspension into the Strong match tree.
- f79cfa9: Allow async actions to await router navigation or invalidation without deadlocking the pending render acknowledgement.
- 1924a92: Commit Router Link's transition cue through Octane's scheduled interaction work before navigation callbacks, while leaving unrelated deferred transition work scheduled.
- 3203b52: Initialize link hooks before creating Link and separate link API module names so
  browser bundlers resolve native and custom links correctly on case-insensitive
  filesystems.
- 3203b52: Make published runtime and router source compile with exact optional properties,
  index-signature property checks, and explicit overrides, without requiring Node
  ambient types for browser-only router components.

  Keep fragment listener snapshots on one internal object shape while preserving
  undefined native option defaults at the DOM boundary.
- 91dae8d: Compile the Router match projection and default error UI in Strong mode while preserving compatibility-owned navigation and error lifecycles.
- 9c79968: Move compiled Router scroll-restoration script ownership into the Strong match tree.
- 9bceb81: Support Router-owned executable templates through an internal compiler capability, preserving ordinary template inertness and adopting server scripts without replaying them during hydration.

  Keep permanent static hydration ranges independent of the deferred activation implementation in client bundles.

  Render Router-managed scripts with Strong keyed templates while preserving inline/external execution on navigation, managed keys, CSP nonces and self-removing Start transport. Preserve server-only scroll-restoration content in a static hydration range and remove it after hydration.
- Updated dependencies [069aa15]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [59e83ac]
- Updated dependencies [6ad2083]
- Updated dependencies [2c635ad]
- Updated dependencies [6d1f75e]
- Updated dependencies [bfccf26]
- Updated dependencies [b8b772a]
- Updated dependencies [175b85d]
- Updated dependencies [d57645f]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [da83e7a]
- Updated dependencies [12e2417]
- Updated dependencies [175b85d]
- Updated dependencies [996a44e]
- Updated dependencies [3c8272e]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [d91942b]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [ab18fa6]
- Updated dependencies [1924a92]
- Updated dependencies [217ce34]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [4a33765]
- Updated dependencies [bb2f650]
- Updated dependencies [1842a3a]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [175b85d]
- Updated dependencies [3203b52]
- Updated dependencies [5dc82f5]
- Updated dependencies [ed24d6b]
- Updated dependencies [9bceb81]
- Updated dependencies [175b85d]
- Updated dependencies [e62eee2]
- Updated dependencies [c144725]
  - octane@0.14.0

## 0.2.10

### Patch Changes

- c54cfdd: Enable Strong mode for Router's hook and store adapters while preserving their
  authored hook slots and production memo optimization. Allow manually slotted Strong
  modules to use the existing memo lowering when no generated declaration cache is
  required.

## 0.2.9

### Patch Changes

- 781fd29: Support the website document shell, links, route-bound hooks, and head assets through the compiled Router entry. Add matching compiled Start client/server entries and a `compiled` build-plugin option that coordinates route generation and lazy imports while preserving ordinary Router/Start behavior.

  Make editor/type tooling recognize dynamic style content props as ordinary host elements, matching runtime compilation and preserving scoped CSS blocks.

## 0.2.8

### Patch Changes

- 55376d8: Support checked compiled-only dynamic component and context boundaries on the client and server. Streamed document signal bootstrap validates already-parsed signal manifests directly.

  Add an opt-in `@octanejs/tanstack-router/compiled` entry for compiled route trees, pending and error handling, lazy imports, and matching router hooks. The existing descriptor-capable router entry remains compatible.
- 525c4d5: Export `getAssetKeys` so custom head renderers can preserve the router's stable content-based asset identity and hydration ownership.

## 0.2.7

### Patch Changes

- Updated dependencies [64c33de]
- Updated dependencies [7dcbc75]
- Updated dependencies [4fe0867]
- Updated dependencies [a0c7f0e]
- Updated dependencies [6518d90]
- Updated dependencies [a03d79d]
- Updated dependencies [dd8805f]
- Updated dependencies [4cc2a1e]
- Updated dependencies [4ff7d0d]
- Updated dependencies [974a3a6]
- Updated dependencies [05699de]
- Updated dependencies [773144a]
- Updated dependencies [c30f912]
- Updated dependencies [d7c1de0]
- Updated dependencies [152e4f7]
- Updated dependencies [0258e74]
- Updated dependencies [36c6bf3]
- Updated dependencies [b27d8db]
- Updated dependencies [5d6d02c]
- Updated dependencies [6101f66]
- Updated dependencies [2fe1f9f]
- Updated dependencies [54ee25f]
- Updated dependencies [2075c0e]
- Updated dependencies [8c09d81]
- Updated dependencies [bdc21d8]
- Updated dependencies [c9d4793]
- Updated dependencies [440fb6f]
  - octane@0.13.0

## 0.2.6

### Patch Changes

- Updated dependencies [28552d9]
- Updated dependencies [f934732]
- Updated dependencies [7d5a0df]
- Updated dependencies [ae05de0]
- Updated dependencies [dbab7f5]
- Updated dependencies [ec86041]
  - octane@0.12.0

## 0.2.5

### Patch Changes

- Updated dependencies [7540c35]
- Updated dependencies [f6b6615]
- Updated dependencies [293d143]
- Updated dependencies [9d4c14f]
- Updated dependencies [b6c040c]
- Updated dependencies [247dffe]
- Updated dependencies [3a94771]
- Updated dependencies [79ca088]
- Updated dependencies [d1e308b]
- Updated dependencies [6e6aa98]
- Updated dependencies [5e922d9]
- Updated dependencies [8fa3398]
- Updated dependencies [3557100]
- Updated dependencies [1fb0ecd]
- Updated dependencies [37a1c14]
- Updated dependencies [0d95b26]
- Updated dependencies [a3dcbd9]
- Updated dependencies [c0192ec]
- Updated dependencies [6df3359]
- Updated dependencies [d30025a]
- Updated dependencies [0ce371a]
- Updated dependencies [8444db8]
- Updated dependencies [78750a0]
- Updated dependencies [f183be7]
- Updated dependencies [0f3abca]
- Updated dependencies [cbc1e8e]
- Updated dependencies [1048eab]
- Updated dependencies [188d60b]
- Updated dependencies [3557100]
- Updated dependencies [b4a61e7]
- Updated dependencies [90a57d8]
- Updated dependencies [47e030e]
- Updated dependencies [d788d32]
- Updated dependencies [e2044cb]
- Updated dependencies [a7ae419]
- Updated dependencies [21f911d]
- Updated dependencies [3557100]
- Updated dependencies [3557100]
- Updated dependencies [3557100]
- Updated dependencies [1e74902]
- Updated dependencies [7e6bda5]
- Updated dependencies [43b60d9]
  - octane@0.11.0

## 0.2.4

### Patch Changes

- Updated dependencies [8e16346]
- Updated dependencies [ceba949]
- Updated dependencies [0bb170c]
- Updated dependencies [50e18cc]
- Updated dependencies [e595a13]
- Updated dependencies [5722871]
- Updated dependencies [8a9969c]
- Updated dependencies [995aa9a]
- Updated dependencies [8996380]
- Updated dependencies [b8e55da]
- Updated dependencies [7e1793f]
- Updated dependencies [8855e2f]
- Updated dependencies [7023961]
  - octane@0.10.1

## 0.2.3

### Patch Changes

- Updated dependencies [ed57b1e]
- Updated dependencies [8aeb6c0]
- Updated dependencies [6182678]
- Updated dependencies [3fb1bec]
- Updated dependencies [c15aa5a]
- Updated dependencies [5cad0fa]
- Updated dependencies [5041f00]
- Updated dependencies [f7980e0]
- Updated dependencies [97f1b8e]
- Updated dependencies [fb404c2]
- Updated dependencies [9bacb23]
- Updated dependencies [2f88235]
- Updated dependencies [8aeb6c0]
- Updated dependencies [b353f54]
- Updated dependencies [72cd60b]
- Updated dependencies [91079dd]
- Updated dependencies [393b75a]
- Updated dependencies [f50c128]
- Updated dependencies [ba46692]
- Updated dependencies [f69215f]
- Updated dependencies [9c84293]
- Updated dependencies [e233e4a]
- Updated dependencies [087cd77]
- Updated dependencies [c3c0a3b]
- Updated dependencies [262926c]
- Updated dependencies [9dafaef]
- Updated dependencies [35c0d1b]
- Updated dependencies [21e0575]
- Updated dependencies [8b97478]
- Updated dependencies [ab9a043]
- Updated dependencies [32e4f3f]
- Updated dependencies [7a92ad2]
- Updated dependencies [a2a0c41]
- Updated dependencies [e03350a]
- Updated dependencies [0d6ef67]
- Updated dependencies [c213e87]
- Updated dependencies [da6524e]
- Updated dependencies [ace4737]
- Updated dependencies [b77ab18]
- Updated dependencies [1744e83]
- Updated dependencies [023aa7d]
- Updated dependencies [82a5f31]
  - octane@0.10.0

## 0.2.2

### Patch Changes

- 40aaf4a: Remove unused imports and locals from published source, so these packages
  typecheck in an application that enables `noUnusedLocals`.

  These packages ship TypeScript and `.tsrx` source rather than declaration files,
  so `skipLibCheck` does not exempt them: the application's compiler checks our
  modules with the application's own options. Importing `linkOptions` from
  `@octanejs/tanstack-router` under `noUnusedLocals`, for example, reported six
  errors for imports in `link.ts` and `routeHookTypes.ts` that nothing read
  (#1694). Runtime behavior is unchanged.

  The brand fields on Base UI's `AlertDialogHandle` and `DrawerHandle`, and the
  `ctx` constructor property on OpenTUI's `SpanRenderable`, are now `protected`
  instead of `private`. A protected member keeps the handles nominally typed, as
  the private one did, and the constructor still assigns `ctx`, but the compiler no
  longer reports either as unused.

## 0.2.1

### Patch Changes

- Updated dependencies [1aa7696]
- Updated dependencies [8e68622]
- Updated dependencies [c1a8faf]
- Updated dependencies [12c32ec]
- Updated dependencies [1066cf6]
- Updated dependencies [00f8304]
- Updated dependencies [00f8304]
- Updated dependencies [dfff293]
- Updated dependencies [00cb8a5]
- Updated dependencies [39006d3]
- Updated dependencies [16d6090]
- Updated dependencies [949894d]
- Updated dependencies [39cf382]
- Updated dependencies [6651f44]
- Updated dependencies [6651f44]
- Updated dependencies [425a32a]
- Updated dependencies [02e6726]
- Updated dependencies [414e192]
  - octane@0.9.0

## 0.2.0

### Minor Changes

- 21bf291: Adopt `@tanstack/router-core@1.171.34` and `@tanstack/start-server-core@1.169.39`,
  which also ships the fix for **CVE-2026-102989** (the critical unauthenticated
  reflected XSS in TanStack Start server-function response handling) to consumers —
  superseding the repo-only pnpm patch (octanejs/octane#1478).

  router-core 1.171.34 is a ground-up change to the shared router internals the
  bindings build on, so `@octanejs/tanstack-router` was re-ported onto it:

  - **Store model:** the pooled match stores (`matchStores`, `firstId`,
    `pending*`/`cached*`, `loadedAt`, `hasPending`, `matchesId`, …) are replaced by
    the normalized `{ ids, byRoute, __store, getMatchStore }` model. Match-tree
    components (`Match`, `Matches`, `Outlet`, `MatchRoute`, hooks) now key by route
    id via `getMatchStore(routeId)`, and the not-found flag migrated
    `globalNotFound` → `_notFound`.
  - **Navigation / suspense:** `router.startTransition` is now the Promise-based
    render-acknowledgement protocol router-core awaits; the pending/loading/resolved
    lifecycle (and HTTP status + redirects) moved into router-core / the server
    request handler. A pending match suspends on the active transaction.
  - **SSR serialization:** reworked onto router-core's new `ServerSsr` /
    `getSsrStatus` / stream-transform APIs (the old buffered-HTML/script-barrier
    pull API is gone); the streaming renderer folds octane's scoped styles into the
    document head and emits the doctype.

  `@octanejs/tanstack-router-ssr-query` moves to `@tanstack/router-ssr-query-core@1.169.3`
  (new `ServerSsr` API and `query: { initial, stream }` dehydration shape).

  Behavioral note for consumers: SSR HTTP status and redirects are now derived by
  the server request handler rather than exposed on `router.state`; a client-only
  (`ssr: false`) pending match renders its pending UI in place
  (`// OCTANE DIVERGENCE`) rather than suspending the outer boundary.

### Patch Changes

- c016c2d: Remove the server's scroll restoration script when a route hydrates. With `createRouter({ scrollRestoration: true })`, the server renders router-core's inline restore script but the browser build of router-core has no script, so the client hydrated an empty arm over it and the server `<script>` stayed in the document. The client now takes the arm the server took, and `ScriptOnce` adopts the server script during hydration without comparing its content, then removes it. `ScriptOnce` also renders nothing on a client-only mount, as `@tanstack/react-router`'s does.
- Updated dependencies [fbf6e40]
- Updated dependencies [a50b846]
- Updated dependencies [9ef7385]
- Updated dependencies [6ea582e]
- Updated dependencies [52c9d33]
- Updated dependencies [8f8349b]
- Updated dependencies [f355acd]
- Updated dependencies [53db436]
- Updated dependencies [3ffd8cc]
- Updated dependencies [9350268]
- Updated dependencies [4212874]
- Updated dependencies [f03d812]
- Updated dependencies [3315f74]
- Updated dependencies [f5896c6]
- Updated dependencies [3770c1e]
- Updated dependencies [3994e1e]
- Updated dependencies [6f019c5]
- Updated dependencies [6c50c70]
- Updated dependencies [de31710]
- Updated dependencies [fbaf501]
- Updated dependencies [70ee6a3]
- Updated dependencies [ab2798e]
- Updated dependencies [95421bb]
- Updated dependencies [9168bf6]
- Updated dependencies [11a9da9]
- Updated dependencies [92495b9]
- Updated dependencies [bfed959]
- Updated dependencies [c016c2d]
- Updated dependencies [21c3bfe]
- Updated dependencies [320f9e3]
- Updated dependencies [da9b1e4]
- Updated dependencies [4ab33b6]
- Updated dependencies [8e90048]
- Updated dependencies [6bb20ac]
- Updated dependencies [6959fa0]
- Updated dependencies [105e0f0]
- Updated dependencies [0d91b93]
- Updated dependencies [7698907]
- Updated dependencies [3baa492]
- Updated dependencies [1fa3853]
- Updated dependencies [62e76bf]
- Updated dependencies [3e3749d]
- Updated dependencies [a1f136c]
- Updated dependencies [39f3e97]
- Updated dependencies [11aebc7]
- Updated dependencies [416882f]
- Updated dependencies [3ec43da]
- Updated dependencies [0b833bb]
- Updated dependencies [11aebc7]
- Updated dependencies [bc30a18]
- Updated dependencies [b319c16]
- Updated dependencies [bc6761f]
- Updated dependencies [950ef0b]
- Updated dependencies [f5644f7]
- Updated dependencies [5ef4f9a]
- Updated dependencies [18c1b77]
- Updated dependencies [2b69387]
- Updated dependencies [07cc1d2]
- Updated dependencies [3d0e5e2]
- Updated dependencies [f647cef]
- Updated dependencies [8e90048]
- Updated dependencies [d496796]
- Updated dependencies [fdf54fe]
- Updated dependencies [ce97a96]
- Updated dependencies [dc3e180]
- Updated dependencies [e219d88]
- Updated dependencies [ed188d7]
- Updated dependencies [afbad9f]
- Updated dependencies [09cf476]
- Updated dependencies [0887a68]
- Updated dependencies [b319c16]
- Updated dependencies [3514dc7]
- Updated dependencies [3f1a7b2]
- Updated dependencies [985a81e]
- Updated dependencies [cb71034]
- Updated dependencies [69b02f1]
- Updated dependencies [3041f5d]
- Updated dependencies [b58c783]
- Updated dependencies [02e4eb0]
- Updated dependencies [5f354d2]
- Updated dependencies [02e4eb0]
- Updated dependencies [ad203e9]
- Updated dependencies [5e586e2]
- Updated dependencies [cdc9b07]
- Updated dependencies [90c209e]
- Updated dependencies [f34be34]
- Updated dependencies [d5030cf]
- Updated dependencies [a9594d0]
- Updated dependencies [15c7b97]
- Updated dependencies [3971840]
- Updated dependencies [d930afb]
- Updated dependencies [d930afb]
- Updated dependencies [791f12e]
- Updated dependencies [0a14c20]
- Updated dependencies [9aa6736]
- Updated dependencies [541ecdc]
- Updated dependencies [5ef4f9a]
- Updated dependencies [e93bb26]
- Updated dependencies [97618d7]
- Updated dependencies [b5277d1]
- Updated dependencies [5ef4f9a]
- Updated dependencies [648a8d2]
- Updated dependencies [63f07f5]
- Updated dependencies [1d33932]
- Updated dependencies [2b4b3fc]
- Updated dependencies [b98179f]
- Updated dependencies [2b69559]
- Updated dependencies [5ef4f9a]
- Updated dependencies [1c44df5]
- Updated dependencies [f151614]
- Updated dependencies [f151614]
- Updated dependencies [1c44df5]
- Updated dependencies [dc4800b]
- Updated dependencies [cda985b]
- Updated dependencies [b6a414a]
- Updated dependencies [09565b4]
- Updated dependencies [752028d]
- Updated dependencies [b6a414a]
- Updated dependencies [0339abc]
- Updated dependencies [e936a90]
- Updated dependencies [dc4800b]
- Updated dependencies [dc4800b]
- Updated dependencies [752028d]
- Updated dependencies [752028d]
- Updated dependencies [dc4800b]
- Updated dependencies [54ff59e]
- Updated dependencies [25017f3]
- Updated dependencies [c2fea71]
- Updated dependencies [5ef4f9a]
- Updated dependencies [27c2a12]
- Updated dependencies [b682c2b]
- Updated dependencies [56de31a]
- Updated dependencies [ad12525]
- Updated dependencies [85cb387]
- Updated dependencies [7422815]
- Updated dependencies [517b61d]
  - octane@0.8.0

## 0.1.60

### Patch Changes

- 590129a: `RouterClient` no longer wraps the router in a Suspense boundary while
  `hydrate()` runs, matching upstream, which suspends through `<Await>` with no
  fallback.

  The boundary caused two problems. With `hydrateRoot`, it had no match in the
  server HTML from `RouterServer`, so hydration reported a mismatch, removed the
  server DOM, and rebuilt the page on the client. With `createRoot`, its empty
  fallback committed first, so the hydrated tree counted as a Suspense retry and
  stayed hidden for up to 300ms. In both cases, the root layout was blank while
  an `ssr: false` child route was still pending.

  `RouterClient` now suspends at the root. `hydrateRoot` keeps and adopts the
  server DOM, and the root layout and the child's pending component appear as soon
  as `hydrate()` settles.
- de2685e: Key head and body assets by content instead of list position.

  `HeadContent` keyed each tag by its index, and manifest `modulepreload` links
  precede the stylesheet. Navigating between routes with different preload counts
  shifted the stylesheet's index, remounted its `Asset`, and removed and re-added
  the `<link rel="stylesheet">`, flashing unstyled content in production builds.
  `HeadContent` now keys tags by content, as `@tanstack/react-router` does, with
  identical tags told apart by occurrence. `Scripts` uses the same keys, so body
  scripts are no longer re-created when the hydration barrier is removed. `Asset`
  compares `attrs` by value, so a rebuilt tag list no longer re-mounts unchanged
  assets, and a mounted asset's element can no longer be adopted by another.
- b1d7e24: Keep a route match suspended until the state that holds it has ended, so the
  route never renders before its loader data exists.

  Two cases could lock up the page before this fix: a hydrated `ssr: false` route
  whose client loader outlasted `pendingMinMs`, and a loader that redirected to a
  route whose loader waits on a timer or the network. The route match
  suspended on a different router promise in each state, but through `use()`,
  which tracks promises by call position. Once the match changed state, a retry
  got back the earlier, already settled promise. Router-core marks its settled
  promises `status: 'resolved'`, which `use()` reads as still pending, so each
  retry suspended again at once, on a microtask. Timers and network callbacks
  never ran, so the loader could never finish.

  The match now throws the relevant promise, like upstream, so no earlier promise
  can be reused. A redirected match waits for its next store update instead of its
  load promise, which router-core has already resolved by then.
- Updated dependencies [55c2c01]
- Updated dependencies [38a5443]
- Updated dependencies [0547835]
- Updated dependencies [877a7a4]
- Updated dependencies [68c094d]
- Updated dependencies [c1a86ce]
- Updated dependencies [63baf8c]
- Updated dependencies [489db93]
- Updated dependencies [687f584]
- Updated dependencies [1b8c949]
- Updated dependencies [04df7e9]
- Updated dependencies [4c1ca88]
- Updated dependencies [489b121]
- Updated dependencies [ce47fae]
- Updated dependencies [b2e4b9a]
- Updated dependencies [8de664c]
- Updated dependencies [5cc6b64]
- Updated dependencies [0f8cb49]
- Updated dependencies [7fa3a2d]
- Updated dependencies [aa6753b]
- Updated dependencies [ce11f82]
- Updated dependencies [bd21050]
- Updated dependencies [5575ff6]
- Updated dependencies [5f14459]
- Updated dependencies [9230292]
- Updated dependencies [e4974cc]
- Updated dependencies [19f07e0]
- Updated dependencies [898820a]
- Updated dependencies [25cc659]
- Updated dependencies [8fb96a0]
- Updated dependencies [699e363]
- Updated dependencies [84d2eaf]
- Updated dependencies [ca7d55d]
- Updated dependencies [5bc3af7]
- Updated dependencies [94ba1b6]
- Updated dependencies [03e7ba0]
- Updated dependencies [ddb655c]
- Updated dependencies [4ebe8d4]
- Updated dependencies [e325a83]
- Updated dependencies [d78f279]
- Updated dependencies [ddb655c]
- Updated dependencies [8fb96a0]
- Updated dependencies [d7ffa13]
- Updated dependencies [32c1bf4]
- Updated dependencies [7ee5f1a]
- Updated dependencies [608ff43]
- Updated dependencies [09c58dc]
- Updated dependencies [28a3636]
- Updated dependencies [3f9b16b]
- Updated dependencies [25b6e6d]
- Updated dependencies [9d322ef]
- Updated dependencies [4d8a93b]
- Updated dependencies [d455cb1]
- Updated dependencies [40f4827]
- Updated dependencies [4180828]
- Updated dependencies [c587109]
- Updated dependencies [ba483f4]
- Updated dependencies [c37f922]
- Updated dependencies [007691e]
  - octane@0.7.0

## 0.1.59

### Patch Changes

- Updated dependencies [4b235d2]
- Updated dependencies [411c555]
- Updated dependencies [ac2a217]
- Updated dependencies [6e86908]
- Updated dependencies [b9b0bc4]
- Updated dependencies [c3dda51]
  - octane@0.6.0

## 0.1.58

### Patch Changes

- Updated dependencies [3390f40]
- Updated dependencies [d285bd7]
- Updated dependencies [701b8c3]
- Updated dependencies [4f25786]
- Updated dependencies [afc0bee]
- Updated dependencies [752d750]
- Updated dependencies [2d46905]
- Updated dependencies [a95c2dc]
- Updated dependencies [fd81578]
- Updated dependencies [bdd7db7]
- Updated dependencies [47580bd]
  - octane@0.5.0

## 0.1.57

### Patch Changes

- eedcbf6: Restore upstream's `modulepreload` links in `HeadContent` and `useTags` output.

  TanStack Router emits one script preload link per matched route's manifest `preloads`, placed after meta tags and before route links. The binding had stopped emitting them, so every Router and Start app discovered its boot chunks only after running the entry script. The head output now matches `@tanstack/react-router` again. To drop the hints for your own site, filter `useTags()` output for `rel: 'modulepreload'` and render the remaining tags with `Asset`.

## 0.1.56

### Patch Changes

- Updated dependencies [3a859dd]
- Updated dependencies [620769b]
- Updated dependencies [dbcabb2]
- Updated dependencies [92227f6]
- Updated dependencies [6580880]
- Updated dependencies [db35ac1]
- Updated dependencies [f209f7c]
- Updated dependencies [a2c3e07]
- Updated dependencies [a2c3e07]
- Updated dependencies [34e83ce]
  - octane@0.4.0

## 0.1.55

### Patch Changes

- a6d7f49: Remove the legacy `Context.Provider` alias from client, server, and native contexts. Provide values with `<Context value={value}>` or `createElement(Context, { value }, children)` instead. The compiler rejects statically recognized legacy Provider access with migration guidance, and Octane bindings now use contexts directly. Binding peer ranges accept Octane 0.3 alongside their previously supported runtime lines.

## 0.1.54

### Patch Changes

- 1cd6c4c: Stop emitting `modulepreload` link tags for the whole boot chunk graph in SSR head output.

  The manifest still carries `routes[*].preloads`, so client-side navigation preloading is unchanged; what is gone is the per-request document head spending nine `<link rel="modulepreload">` fetches on chunks the entry script already imports. On the Octane website (simulated-throttling Lighthouse, median of 3 cold runs) removing them moved LCP −9.8% and FCP −28%.

## 0.1.53

### Patch Changes

- 67ae07f: Re-evaluate `useStore` when the selector, atom, or comparator changes.

  The previous snapshot cache keyed only on store input. A selector that captured a
  route match id could therefore keep the selection computed for the previous id
  after navigation had already published the new match list. Nested `Outlet`s went
  empty when moving between sibling parameterized routes until reload.

## 0.1.52

### Patch Changes

- 44d50db: Render same-route search-parameter store updates urgently, matching React's external-store behavior. A route component that suspends on the new search input now shows its pending fallback instead of automatically retaining the previous content. Use `useDeferredValue` on the search input consumed by the suspending content to keep the previous view until the new data is ready.

## 0.1.51

### Patch Changes

- ddaa8c5: Promote Octane to beta and begin the 0.2 release line.

## 0.1.50

### Patch Changes

- Updated dependencies [9321d39]
- Updated dependencies [fdb711a]
- Updated dependencies [5e80135]
- Updated dependencies [ad499d0]
- Updated dependencies [892da9a]
- Updated dependencies [babf8d7]
- Updated dependencies [2785a2f]
- Updated dependencies [df82fbc]
- Updated dependencies [0824502]
- Updated dependencies [47c8f54]
  - octane@0.1.51

## 0.1.49

### Patch Changes

- Updated dependencies [157543f]
- Updated dependencies [4d13159]
- Updated dependencies [a944ff3]
- Updated dependencies [f9f0d23]
- Updated dependencies [edf2b9d]
- Updated dependencies [9779569]
- Updated dependencies [96c86fc]
  - octane@0.1.50

## 0.1.48

### Patch Changes

- Updated dependencies [8adc693]
- Updated dependencies [a51c8c6]
  - octane@0.1.49

## 0.1.47

### Patch Changes

- Updated dependencies [3ca30fc]
- Updated dependencies [efdc8cb]
- Updated dependencies [922df8c]
- Updated dependencies [8a8afd8]
- Updated dependencies [37a8ca1]
- Updated dependencies [c84edbb]
- Updated dependencies [d5175ca]
- Updated dependencies [4a4996e]
  - octane@0.1.48

## 0.1.46

### Patch Changes

- Updated dependencies [af0d999]
- Updated dependencies [c800a1f]
- Updated dependencies [c1bb057]
- Updated dependencies [97b9349]
- Updated dependencies [4393bea]
- Updated dependencies [7dfef16]
- Updated dependencies [7e62361]
- Updated dependencies [964783a]
- Updated dependencies [d3dbd78]
  - octane@0.1.47

## 0.1.45

### Patch Changes

- Updated dependencies [7e96f71]
- Updated dependencies [d7226ff]
  - octane@0.1.46

## 0.1.44

### Patch Changes

- Updated dependencies [5b1e6a3]
- Updated dependencies [31abee5]
- Updated dependencies [fd6ce69]
- Updated dependencies [5f7a457]
- Updated dependencies [5227d7b]
- Updated dependencies [6927595]
- Updated dependencies [f1a7802]
  - octane@0.1.45

## 0.1.43

### Patch Changes

- 7535acd: Deduplicate binding hook sub-slot derivation behind Octane's shared helper while preserving each binding's slotless and symbol-identity behavior.
- Updated dependencies [9b06e47]
- Updated dependencies [7535acd]
  - octane@0.1.44

## 0.1.42

### Patch Changes

- Updated dependencies [4b590bd]
- Updated dependencies [c0ff085]
- Updated dependencies [6a68a7d]
- Updated dependencies [6b97f85]
  - octane@0.1.43

## 0.1.41

### Patch Changes

- Updated dependencies [1581e1b]
- Updated dependencies [afa3722]
- Updated dependencies [231e248]
- Updated dependencies [2f9b301]
- Updated dependencies [939c64d]
  - octane@0.1.42

## 0.1.40

### Patch Changes

- Updated dependencies [489a886]
- Updated dependencies [922b2d4]
- Updated dependencies [814a3c1]
  - octane@0.1.41

## 0.1.39

### Patch Changes

- Updated dependencies [ff9b859]
- Updated dependencies [14b8b40]
- Updated dependencies [cc6e5ea]
  - octane@0.1.40

## 0.1.38

### Patch Changes

- Updated dependencies [954028b]
- Updated dependencies [21f4dfb]
- Updated dependencies [1cb4a19]
- Updated dependencies [0fc84da]
  - octane@0.1.39

## 0.1.37

### Patch Changes

- Updated dependencies [0635af6]
  - octane@0.1.38

## 0.1.36

### Patch Changes

- Updated dependencies [954c75f]
- Updated dependencies [94fa199]
- Updated dependencies [c2e77a3]
- Updated dependencies [125c861]
- Updated dependencies [765134a]
- Updated dependencies [9efd6f4]
- Updated dependencies [603756a]
  - octane@0.1.37

## 0.1.35

### Patch Changes

- Updated dependencies [972fdd3]
- Updated dependencies [4a792e3]
- Updated dependencies [581b8bd]
- Updated dependencies [24aa236]
- Updated dependencies [9c397a2]
- Updated dependencies [24aa236]
- Updated dependencies [5377ef3]
- Updated dependencies [6b65644]
- Updated dependencies [f12a9a9]
- Updated dependencies [972fdd3]
- Updated dependencies [1039b7d]
- Updated dependencies [ffadd39]
- Updated dependencies [a03ff0f]
- Updated dependencies [4c1ecd1]
  - octane@0.1.36

## 0.1.34

### Patch Changes

- Updated dependencies [50b7988]
- Updated dependencies [6daa380]
- Updated dependencies [d2c9e1c]
- Updated dependencies [01240e6]
- Updated dependencies [59a35ae]
- Updated dependencies [a8b432b]
- Updated dependencies [910c240]
- Updated dependencies [db5687e]
- Updated dependencies [e2466a5]
- Updated dependencies [2d06817]
  - octane@0.1.35

## 0.1.33

### Patch Changes

- Updated dependencies [78316b4]
- Updated dependencies [4e53ef4]
- Updated dependencies [4cc7840]
- Updated dependencies [39b3e19]
- Updated dependencies [8c29020]
- Updated dependencies [97e65b9]
  - octane@0.1.34

## 0.1.32

### Patch Changes

- Updated dependencies [1fe297e]
- Updated dependencies [db0d495]
- Updated dependencies [677182d]
- Updated dependencies [3fb96df]
- Updated dependencies [677182d]
- Updated dependencies [4653a2e]
- Updated dependencies [7282555]
- Updated dependencies [3d09348]
- Updated dependencies [8cb40df]
- Updated dependencies [677182d]
- Updated dependencies [fc1c146]
- Updated dependencies [a84fcaa]
- Updated dependencies [217a0b5]
  - octane@0.1.33

## 0.1.31

### Patch Changes

- d453832: Reduce server-rendering overhead and managed document metadata while preserving streaming, hydration, and router asset identity.
- Updated dependencies [d453832]
- Updated dependencies [3152f0b]
- Updated dependencies [1c44117]
- Updated dependencies [cbd55ca]
- Updated dependencies [cdb501c]
  - octane@0.1.32

## 0.1.30

### Patch Changes

- Updated dependencies [80a9c7e]
- Updated dependencies [62d7f13]
- Updated dependencies [16df26e]
  - octane@0.1.31

## 0.1.29

### Patch Changes

- 0b623df: Keep router transition history tied to committed values when Suspense abandons a navigation.
- Updated dependencies [10011bb]
- Updated dependencies [081fa1e]
- Updated dependencies [60004f0]
- Updated dependencies [27758f5]
- Updated dependencies [136b0e3]
- Updated dependencies [d69ab86]
- Updated dependencies [1a27e19]
- Updated dependencies [7f6a134]
- Updated dependencies [ce68bb8]
- Updated dependencies [fbe0d39]
- Updated dependencies [9fa0b47]
  - octane@0.1.30

## 0.1.28

### Patch Changes

- Updated dependencies [8fb7990]
  - octane@0.1.29

## 0.1.27

### Patch Changes

- Updated dependencies [2b98a33]
  - octane@0.1.28

## 0.1.26

### Patch Changes

- Updated dependencies [46e1833]
- Updated dependencies [5a8e807]
  - octane@0.1.27

## 0.1.25

### Patch Changes

- Updated dependencies [1f01b08]
- Updated dependencies [48e2397]
  - octane@0.1.26

## 0.1.24

### Patch Changes

- bd8bb1b: Require Node.js 22.22.2 or newer across Octane's published packages.

  Add the `octane/compiler/register` preload for running server and SSG scripts
  directly with Node or Bun. It compiles imported `.tsrx`/`.tsx` modules and
  plain TypeScript custom hooks in server mode without a Vite build. Bun also
  targets bare `octane` imports at `octane/server` in pass-through authored source
  dependencies, including packages that manage their hook slots manually.

- Updated dependencies [bd8bb1b]
  - octane@0.1.25

## 0.1.23

### Patch Changes

- Updated dependencies [ec77602]
- Updated dependencies [29c5bdb]
- Updated dependencies [9b032d8]
- Updated dependencies [f9b2731]
- Updated dependencies [6714914]
  - octane@0.1.24

## 0.1.22

### Patch Changes

- Updated dependencies [c1ad31b]
  - octane@0.1.23

## 0.1.21

### Patch Changes

- Updated dependencies [43df1f9]
- Updated dependencies [7a112b4]
  - octane@0.1.22

## 0.1.20

### Patch Changes

- Updated dependencies [10efc28]
- Updated dependencies [39bfc49]
- Updated dependencies [4863b39]
- Updated dependencies [ef82ba3]
  - octane@0.1.21

## 0.1.19

### Patch Changes

- Updated dependencies [c6370b6]
- Updated dependencies [dd272ad]
- Updated dependencies [c151b71]
- Updated dependencies [66b51d8]
- Updated dependencies [a57c32a]
- Updated dependencies [e38a557]
- Updated dependencies [bd90e27]
- Updated dependencies [ae6811d]
- Updated dependencies [62d81b8]
  - octane@0.1.20

## 0.1.18

### Patch Changes

- Updated dependencies [9d5d642]
- Updated dependencies [f469b3f]
- Updated dependencies [ac2ae2f]
- Updated dependencies [3aada64]
  - octane@0.1.19

## 0.1.17

### Patch Changes

- Updated dependencies [c3ba5e0]
- Updated dependencies [430061e]
- Updated dependencies [a21ff46]
- Updated dependencies [1821f63]
- Updated dependencies [3db74e9]
- Updated dependencies [0d4ed9e]
- Updated dependencies [7bdf1fa]
- Updated dependencies [e1927d8]
- Updated dependencies [dac0e66]
- Updated dependencies [54c60fa]
- Updated dependencies [59a95d6]
- Updated dependencies [138fbd9]
- Updated dependencies [50c1ab5]
- Updated dependencies [e0c5490]
- Updated dependencies [e6a158e]
  - octane@0.1.18

## 0.1.16

### Patch Changes

- Updated dependencies [bd31a2d]
- Updated dependencies [9e0ef45]
- Updated dependencies [dea219b]
- Updated dependencies [2374980]
- Updated dependencies [2374980]
- Updated dependencies [ac687f8]
- Updated dependencies [7997d39]
- Updated dependencies [eb69cb6]
  - octane@0.1.17

## 0.1.15

### Patch Changes

- Updated dependencies [85a1c6d]
- Updated dependencies [f4c97d8]
- Updated dependencies [f3543bf]
- Updated dependencies [dfa6d29]
- Updated dependencies [9fbf31a]
  - octane@0.1.16

## 0.1.14

### Patch Changes

- Updated dependencies [16dc385]
- Updated dependencies [7fa4075]
  - octane@0.1.15

## 0.1.13

### Patch Changes

- 7bd055d: Preserve opaque virtual module identities throughout TanStack Start compilation, harden server-only `ClientOnly` stripping, derive route HMR mode from the active bundler, and inline server checks so bundlers can analyze them directly.
- Updated dependencies [cc79ac5]
- Updated dependencies [cc79ac5]
- Updated dependencies [cc79ac5]
- Updated dependencies [cc79ac5]
- Updated dependencies [3ea0855]
- Updated dependencies [08843da]
- Updated dependencies [8e01289]
- Updated dependencies [cc79ac5]
- Updated dependencies [3ea0855]
- Updated dependencies [f96e7c4]
- Updated dependencies [cc79ac5]
- Updated dependencies [cc79ac5]
- Updated dependencies [cc79ac5]
- Updated dependencies [971ec0c]
- Updated dependencies [971ec0c]
- Updated dependencies [1145d98]
- Updated dependencies [e19989d]
- Updated dependencies [f96e7c4]
- Updated dependencies [07dff41]
- Updated dependencies [cc79ac5]
- Updated dependencies [3686e54]
  - octane@0.1.14

## 0.1.12

### Patch Changes

- 3ffce4c: Update the TSRX compiler adapters and Ripple integration to their synchronized
  latest releases, including the nested-JSX slash parsing fix and Solid 2 beta.15
  alignment. Refresh the supported dependency ranges shipped by the affected
  framework bindings and build integrations.
- 5974429: Fixes surfaced by porting tanstack.com to Octane (Phase 2c of the tanstack-com benchmark):

  - **octane compiler**: multi-line JSX string attributes no longer emit invalid JS (hostValue/spread, createElement de-opt, and SSR warm-child paths all re-derive the literal from its cooked value); TS `this` parameters are fully erased instead of surviving as parameter names; warm-child plans quote non-identifier prop keys (`aria-*`, `data-*`); direct calls to octane's `lazy` are emitted with `/* @__PURE__ */` so unused lazy declarations tree-shake like `React.lazy`; the vite plugin adds `.tsrx` to `resolve.extensions` so extensionless imports resolve like `.tsx`.
  - **@octanejs/tanstack-start**: new partial-hydration surface (`Hydrate` + `visible`/`idle`/`load`/`never`/`media`/`condition`/`interaction` via `./hydration`); `<ClientOnly>` children are now stripped from server compiles (octane analogue of the start-compiler's `handleClientOnlyJSX`), letting import-protection's tree-shake verification pass for `*.client.*` modules; import-protection's transform filter now covers `.tsrx` importers.
  - **@octanejs/tanstack-router**: the route-generator masker passes plain `.ts`/`.tsx` route files through untouched instead of feeding them to the TSRX parser.
  - **@octanejs/zustand**: `UseBoundStore` type is exported (upstream parity).
  - **@octanejs/sonner**: type-only names are re-exported with `export type` so compiled consumers don't reference erased bindings.

- Updated dependencies [a719b93]
- Updated dependencies [19c3ff1]
- Updated dependencies [6cecb47]
- Updated dependencies [d6ee673]
- Updated dependencies [9b6cd79]
- Updated dependencies [40d562b]
- Updated dependencies [3ffce4c]
- Updated dependencies [b92d76e]
- Updated dependencies [f325775]
- Updated dependencies [c36608c]
- Updated dependencies [5974429]
- Updated dependencies [af337d0]
- Updated dependencies [b5b5880]
  - octane@0.1.13

## 0.1.11

### Patch Changes

- 04cdedc: Publish the repository-owned Octane TanStack Start integration, including its
  runtime adapters, TSRX route generation, server-function compiler, and Vite
  plugin, and extend the Octane router binding with the Start SSR surface.
- Updated dependencies [a88f9ea]
- Updated dependencies [443bba7]
- Updated dependencies [d388e80]
- Updated dependencies [2f2a204]
- Updated dependencies [0223241]
- Updated dependencies [f9234f6]
- Updated dependencies [fa11116]
- Updated dependencies [ec7ffbf]
- Updated dependencies [25d266b]
- Updated dependencies [d388e80]
  - octane@0.1.12

## 0.1.10

### Patch Changes

- Updated dependencies [f7e1cba]
- Updated dependencies [082b681]
- Updated dependencies [9d86d20]
- Updated dependencies [082b681]
- Updated dependencies [742ae9d]
- Updated dependencies [2932a23]
- Updated dependencies [e0c2f09]
- Updated dependencies [082b681]
- Updated dependencies [082b681]
  - octane@0.1.11

## 0.1.9

### Patch Changes

- Updated dependencies [d426046]
- Updated dependencies [f511024]
  - octane@0.1.10

## 0.1.8

### Patch Changes

- 5b7d9ed: Make `router.load()` wait for platform-deferred View Transition match commits so an initial route can be rendered or hydrated immediately after the promise resolves, while sequencing prior pending callbacks without leaking their failures and preserving final success, redirect, error, and not-found status codes.
- Updated dependencies [c704664]
- Updated dependencies [5b7d9ed]
- Updated dependencies [5b7d9ed]
- Updated dependencies [91b5f45]
- Updated dependencies [c16778a]
- Updated dependencies [39f2c00]
- Updated dependencies [aabf79c]
- Updated dependencies [07511e4]
- Updated dependencies [5b7d9ed]
- Updated dependencies [0d2e265]
- Updated dependencies [3168360]
- Updated dependencies [81c8842]
  - octane@0.1.9

## 0.1.7

### Patch Changes

- Updated dependencies [156f213]
- Updated dependencies [2a5f44f]
- Updated dependencies [f8e94f2]
- Updated dependencies [a12a3d9]
- Updated dependencies [1b21731]
- Updated dependencies [7a123d2]
- Updated dependencies [95b3081]
- Updated dependencies [38d95eb]
- Updated dependencies [ba36091]
- Updated dependencies [6ccdbce]
- Updated dependencies [d1bb5c3]
- Updated dependencies [9c21887]
- Updated dependencies [674f1a4]
- Updated dependencies [6ceab55]
- Updated dependencies [3445fa6]
- Updated dependencies [6cfb63d]
- Updated dependencies [c68562b]
- Updated dependencies [4de2b4f]
- Updated dependencies [6868005]
- Updated dependencies [1b21731]
- Updated dependencies [1b21731]
- Updated dependencies [1b21731]
- Updated dependencies [7efdbdd]
- Updated dependencies [314b38d]
- Updated dependencies [dcd2707]
- Updated dependencies [d63b0d0]
- Updated dependencies [39e779c]
- Updated dependencies [1b21731]
- Updated dependencies [f07c628]
- Updated dependencies [fac1c66]
- Updated dependencies [dbbcee1]
- Updated dependencies [5287eac]
  - octane@0.1.8

## 0.1.6

### Patch Changes

- Updated dependencies [eaacd17]
- Updated dependencies [93dcb81]
- Updated dependencies [6852df7]
- Updated dependencies [b00cd74]
- Updated dependencies [e9852d4]
  - octane@0.1.7

## 0.1.5

### Patch Changes

- d173805: Preserve compiler-driven state-hook getters on client and server while keeping
  getter-free calls on the existing two-item path, including bounded server
  render-phase updates and immediate getter reads. Isolate `useId` by root with
  working identifier prefixes. Harden first-reveal ViewTransitions and compiler
  hook discovery for aliases, namespaces, dependency inference, and plain-loop
  errors.

  Consume Octane as an exact singleton peer from every framework binding and
  publish a Node 22 minimum engine requirement across core and the bindings.
  Compile installed raw-source binding graphs through Vite while preserving
  manifest-declared manual hook-slot directories.

- Updated dependencies [d173805]
- Updated dependencies [85e589e]
- Updated dependencies [2979f42]
- Updated dependencies [b41a91a]
- Updated dependencies [e55f6ed]
- Updated dependencies [d173805]
- Updated dependencies [813fd50]
  - octane@0.1.6

## 0.1.4

### Patch Changes

- Updated dependencies [940ae5a]
- Updated dependencies [6fceaf3]
- Updated dependencies [62da8cc]
- Updated dependencies [e737057]
  - octane@0.1.5

## 0.1.3

### Patch Changes

- 6fd3ebb: Not-found rendering, per TanStack Router semantics. An unknown URL now renders the not-found UI inside the layout chrome: router-core flags one match `globalNotFound` (the deepest fuzzy-matched route with children by default, the root with `notFoundMode: 'root'`), that route's component still renders, and its `<Outlet/>` renders the not-found UI instead of a child match. A loader/beforeLoad that throws `notFound()` renders the boundary route's not-found UI in place of its component (`status === 'notFound'`), with the NotFoundError spread onto it (`notFound({ data })` arrives as the `data` prop). Component resolution matches react-router's `renderRouteNotFound`: route `notFoundComponent` → router `defaultNotFoundComponent` → the generic `<p>Not Found</p>`. Previously `notFoundComponent` was accepted but never rendered — an unknown URL showed the layout with an empty outlet.
- Updated dependencies [05fdef8]
- Updated dependencies [e9ebfbf]
- Updated dependencies [4ac4c98]
- Updated dependencies [c2129eb]
- Updated dependencies [4ac4c98]
- Updated dependencies [8a44bb5]
- Updated dependencies [6b0c244]
- Updated dependencies [d3cf678]
- Updated dependencies [05fdef8]
- Updated dependencies [d19d4f3]
- Updated dependencies [7e84258]
- Updated dependencies [2f8c6ed]
- Updated dependencies [8de4584]
- Updated dependencies [9be6ba5]
- Updated dependencies [db409de]
- Updated dependencies [4f3c6c8]
- Updated dependencies [62c3c4e]
- Updated dependencies [3c56d95]
- Updated dependencies [4c5b1d0]
- Updated dependencies [b732399]
- Updated dependencies [6d27cb0]
- Updated dependencies [a3784b1]
- Updated dependencies [fa77edf]
- Updated dependencies [f5c9dba]
- Updated dependencies [12d5410]
- Updated dependencies [d71f1fc]
- Updated dependencies [2f8c6ed]
- Updated dependencies [63e51e8]
- Updated dependencies [6d3b269]
- Updated dependencies [b171c6d]
- Updated dependencies [7f3d9c9]
- Updated dependencies [820baaf]
- Updated dependencies [c36cb32]
- Updated dependencies [c33f409]
- Updated dependencies [63e51e8]
- Updated dependencies [8fc8554]
- Updated dependencies [569daad]
- Updated dependencies [6b7b727]
- Updated dependencies [2ce7bc5]
- Updated dependencies [c6a23f5]
- Updated dependencies [c93aad5]
- Updated dependencies [2942afb]
- Updated dependencies [388b23c]
- Updated dependencies [352cff1]
- Updated dependencies [c7989eb]
- Updated dependencies [dda2854]
- Updated dependencies [dda2854]
- Updated dependencies [3a9d855]
- Updated dependencies [1f85217]
  - octane@0.1.4

## 0.1.2

### Patch Changes

- Updated dependencies [71b5167]
- Updated dependencies [7b2acbd]
- Updated dependencies [a000fa2]
- Updated dependencies [71b5167]
- Updated dependencies [735f5ca]
- Updated dependencies [634c4b4]
- Updated dependencies [1987d47]
- Updated dependencies [fda2200]
- Updated dependencies [71b5167]
- Updated dependencies [fda2200]
- Updated dependencies [3431ec3]
- Updated dependencies [3afe217]
- Updated dependencies [1a1f1db]
- Updated dependencies [3431ec3]
- Updated dependencies [5e3858f]
- Updated dependencies [d2afbbb]
- Updated dependencies [1987d47]
- Updated dependencies [eb48930]
- Updated dependencies [3431ec3]
- Updated dependencies [87c5bc3]
  - octane@0.1.3

## 0.1.1

### Patch Changes

- cc2bca1: `<Link>` now forwards arbitrary props (`data-*`, `aria-*`, `title`, `id`, `role`,
  `style`, extra event handlers, etc.) onto the rendered `<a>`, matching react-router.
  Previously only a fixed allow-list (routing props + `ref`/`class`/`className`/
  `children`) reached the anchor and everything else was dropped. The routing props
  (`to`/`params`/`search`/`hash`/`replace`/`target`) and active-state attributes still
  take precedence over any same-named pass-through prop.
- 214b8e0: New package: `@octanejs/tanstack-router` — [TanStack Router](https://tanstack.com/router) for the octane renderer.

  Like `@octanejs/tanstack-query`, it re-exports `@tanstack/router-core` verbatim and reimplements only the React binding on octane's hooks. The seam is router-core's reactive store: `createRouter` supplies the client store factory (`createAtom`/`batch` from `@tanstack/store`), whose atoms are bound to octane's `useSyncExternalStore` by `useStore`; the match tree renders pull-based via `RouterProvider` → first match → each route's `<Outlet/>` chaining the next match through `matchContext`. v1 covers code-based routing — `createRouter`/`createRootRoute`/`createRoute`, `RouterProvider`, `Outlet`, `Link`, `Navigate`, the read hooks (`useRouter`/`useRouterState`/`useLocation`/`useParams`/`useSearch`/`useLoaderData`/`useMatches`/`useNavigate`), `ScrollRestoration`, `Await`/`useAwaited` + `defer` (streaming deferred data), and `lazyRouteComponent` (lazy/code-split route components) — consumed identically from `.tsrx` and React-style `.tsx`. Deferred: file-based routing + codegen, devtools, search-param middleware, `useBlocker`, SSR head/scripts.

- 6ca5fa6: Navigation is now concurrent: the router drives its navigation state commits
  through octane's `startTransition` (`Transitioner` sets
  `router.startTransition = (fn) => startTransition(fn)`, replacing the previous
  synchronous `(fn) => fn()`). When the next route suspends (a `useSuspenseQuery`,
  loader, or `use(promise)`), octane keeps the currently-committed page on screen
  until the new route's data resolves instead of immediately flashing the route's
  pending fallback, so navigations no longer cause a skeleton flash.
- b680431: Improve `<Link>` compatibility by composing user click handlers, respecting `reloadDocument` and `disabled`, and applying basic `activeProps`/`inactiveProps` with search/hash-aware active matching.
- 85fa133: Same-route search-param navigations (e.g. `?page=1` → `?page=2`) now commit
  within the concurrent-navigation transition, so a suspending page/search change
  HOLDS the current view until the new one is ready — matching cross-route
  navigation instead of flashing the route's pending fallback.

  The router's reactive store factory now performs every commit inside octane's
  `startTransition`. router-core already wraps navigation in `router.startTransition`
  (Transitioner), but it commits the RESOLVED matches inside `startViewTransition`,
  whose update callback a real browser defers to a later task — by then octane's
  transition window has closed, so the `__store`/match commit scheduled an URGENT
  re-render of the suspending route component, and an urgent suspend does not hold.
  Re-asserting the transition at commit time makes that re-render ride the
  navigation transition. Non-navigation router commits are unaffected in practice
  (router stores are only ever mutated by router internals) and SSR is unchanged.

- Updated dependencies [c19f1aa]
- Updated dependencies [6983478]
- Updated dependencies [6983478]
- Updated dependencies [169c7c6]
- Updated dependencies [86ae0c5]
- Updated dependencies [357f841]
- Updated dependencies [6675ac7]
- Updated dependencies [f414710]
- Updated dependencies [894d51c]
- Updated dependencies [f44fb6b]
- Updated dependencies [056c441]
- Updated dependencies [aa9cc6e]
- Updated dependencies [0f57f20]
- Updated dependencies [f44fb6b]
- Updated dependencies [067efa3]
- Updated dependencies [f0c6c4d]
- Updated dependencies [dd24fd5]
- Updated dependencies [524939e]
- Updated dependencies [e8ee0a8]
- Updated dependencies [b680431]
- Updated dependencies [524939e]
- Updated dependencies [7f8dbc0]
- Updated dependencies [a13acd1]
- Updated dependencies [067efa3]
- Updated dependencies [524939e]
- Updated dependencies [894d51c]
- Updated dependencies [894d51c]
- Updated dependencies [1960647]
- Updated dependencies [e8ee0a8]
- Updated dependencies [93e2733]
- Updated dependencies [149800c]
- Updated dependencies [6983478]
- Updated dependencies [6983478]
- Updated dependencies [6983478]
- Updated dependencies [169c7c6]
- Updated dependencies [bbc3275]
- Updated dependencies [ed6afad]
- Updated dependencies [40bcb16]
- Updated dependencies [c842fb7]
- Updated dependencies [c62efa7]
- Updated dependencies [524939e]
- Updated dependencies [b3a9191]
- Updated dependencies [ffe32c4]
- Updated dependencies [e1f996b]
- Updated dependencies [6983478]
- Updated dependencies [fc36e15]
- Updated dependencies [524939e]
- Updated dependencies [405f06e]
- Updated dependencies [f50c829]
- Updated dependencies [b3a9191]
- Updated dependencies [dd24fd5]
- Updated dependencies [7042056]
- Updated dependencies [6983478]
- Updated dependencies [e031a7d]
- Updated dependencies [86ae0c5]
- Updated dependencies [a33cdd6]
- Updated dependencies [067efa3]
- Updated dependencies [fab1cb0]
- Updated dependencies [6983478]
- Updated dependencies [dd24fd5]
- Updated dependencies [149800c]
- Updated dependencies [6983478]
- Updated dependencies [cb9ad82]
- Updated dependencies [ea6352e]
- Updated dependencies [1987bd7]
- Updated dependencies [0c4d5a1]
- Updated dependencies [dd24fd5]
- Updated dependencies [fcac573]
- Updated dependencies [41aa22a]
- Updated dependencies [c842fb7]
- Updated dependencies [6983478]
- Updated dependencies [6983478]
- Updated dependencies [634fd52]
- Updated dependencies [149800c]
- Updated dependencies [aafaaa9]
- Updated dependencies [1987bd7]
- Updated dependencies [74cbff9]
- Updated dependencies [894d51c]
- Updated dependencies [0040cad]
- Updated dependencies [a3dce2f]
- Updated dependencies [3656e32]
- Updated dependencies [43d940d]
- Updated dependencies [a032c5c]
- Updated dependencies [7f8dbc0]
- Updated dependencies [c71d4f3]
- Updated dependencies [a3dce2f]
- Updated dependencies [c2f3f69]
- Updated dependencies [3656e32]
- Updated dependencies [1987bd7]
- Updated dependencies [f42e5b7]
- Updated dependencies [cc2bca1]
- Updated dependencies [6983478]
- Updated dependencies [1987bd7]
  - octane@0.1.2
