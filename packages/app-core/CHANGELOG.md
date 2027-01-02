# @octanejs/app-core

## 0.5.3

### Patch Changes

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

## 0.5.2

### Patch Changes

- 005daa6: Reuse the pre-sorted dynamic route candidates when only one routing bucket matches a request.
- 9a6a04c: Start pages in production when an app has a `<Hydrate independent>` but uses no signals. With the Vite plugin, no page of such an app reacted to clicks, and the console said "Streamed signals reached a client build that compiled none".

## 0.5.1

### Patch Changes

- 7512f96: Resolve lazy local directory imports in the neutral configuration loader to their index files and record the resolved file as a dependency.
- 2f8d51a: Start the production server when the path to `dist/server/entry.js` goes through a link, such as a `current` folder that points to the newest release. It ended at once with exit code 0 and no message.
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

## 0.5.0

### Minor Changes

- e940942: Add `compiler.strongImports`, which checks imported functions that a Strong
  component or hook calls during render. A call that reaches a clock, randomness,
  or a browser global in application source is reported at the call, with the line
  it reaches. Packages stay trusted. It is off by default and does not change compiled
  output.

### Patch Changes

- 892e42a: `compiler.strongImports` now checks imported functions passed as callbacks that run
  during render, such as `items.map(format)`, `useMemo` factories, and state updaters.
  It also checks what an imported custom hook returns: a setter, state getter, Effect
  Event, or updating function keeps the rules it has when the hook is in the same module.
- 892e42a: `compiler.strongImports` now follows functions passed to imported helpers and hooks, and
  reports a problem in the function itself when they run it during render or in an effect.
  It also reports state and props an imported helper mutates, and a listener, timer, or
  observer that an effect acquires through an imported helper and never releases.
- Updated dependencies [7e8111c]
- Updated dependencies [2a07c1f]
- Updated dependencies [aa8f075]
- Updated dependencies [e8ee682]
- Updated dependencies [e940942]
- Updated dependencies [b145de1]
- Updated dependencies [892e42a]
- Updated dependencies [892e42a]
  - octane@0.45.0

## 0.4.12

### Patch Changes

- Updated dependencies [ad55d8e]
- Updated dependencies [48f531c]
- Updated dependencies [48f531c]
- Updated dependencies [acde69c]
- Updated dependencies [371792a]
- Updated dependencies [f8a9caa]
  - octane@0.44.0

## 0.4.11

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

## 0.4.10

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

## 0.4.9

### Patch Changes

- Updated dependencies [d759cc8]
- Updated dependencies [044319f]
- Updated dependencies [a388990]
- Updated dependencies [816a1c3]
  - octane@0.41.0

## 0.4.8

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

## 0.4.7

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

## 0.4.6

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

## 0.4.5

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

## 0.4.4

### Patch Changes

- Updated dependencies [9063ed8]
- Updated dependencies [ba68452]
- Updated dependencies [26160c0]
- Updated dependencies [5cd936e]
- Updated dependencies [a9da31a]
- Updated dependencies [3df6d8f]
- Updated dependencies [949d53b]
  - octane@0.36.0

## 0.4.3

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

## 0.4.2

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

## 0.4.1

### Patch Changes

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

## 0.4.0

### Minor Changes

- 22c366f: Add `RouterRoute`, which serves an `octane/router` route tree from
  `octane.config.ts`: `new RouterRoute({ path: '/', routes: '/src/routes.ts' })`.
  The `routes` module default-exports the route list, or router options that
  include it. The route answers its path and every path below it, behind more
  specific routes.

  Each request gets its own router. A POST goes through `handleRouterRequest`
  (a native form's 303, a single-flight JSON response, or 403 from another
  origin), and `router.load()` sets the status, redirect and head. Once the page
  has rendered, the router's dehydrated state is written after it, and the
  browser hydrates its router from that state, so hydration runs no loader. The
  browser router starts each set of loaders inside `batchServerCalls`:
  contextual `module server` reads made in the same tick go out as one request.
  A `RouterRoute` hydrates fully; `hydrate: 'islands'` is rejected. The
  production handler, the Vite dev server and Rsbuild all serve it.

  A request path with a malformed percent escape now gets 400 from the
  production handler instead of failing the request, and the built-in Node
  server leaves it to the handler instead of answering 500.

### Patch Changes

- 7b46bbd: Depend on `@ripple-ts/adapter` 0.5.9 instead of 0.4.0.

  Octane imports only `is_rpc_request` and `build_rpc_lookup` from
  `@ripple-ts/adapter/rpc`. Both functions, their type declarations and the RPC
  path prefix are identical in 0.4.0 and 0.5.9, so server-function routing is
  unchanged. The bump keeps the adapter on the same release line as the Ripple
  runtime and Vite plugin that the benchmark fixtures now use.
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

## 0.3.14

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

## 0.3.13

### Patch Changes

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

## 0.3.12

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

## 0.3.11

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

## 0.3.10

### Patch Changes

- Updated dependencies [49c29fd]
- Updated dependencies [022f8e2]
- Updated dependencies [2e94006]
  - octane@0.27.0

## 0.3.9

### Patch Changes

- Updated dependencies [d0ad25e]
- Updated dependencies [fd8f2a3]
- Updated dependencies [604f4fc]
- Updated dependencies [f5f036b]
- Updated dependencies [a3cb80c]
- Updated dependencies [82bf618]
- Updated dependencies [7c4e749]
  - octane@0.26.0

## 0.3.8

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

## 0.3.7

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

## 0.3.6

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

## 0.3.5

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

## 0.3.4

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

## 0.3.3

### Patch Changes

- Updated dependencies [32e6a02]
- Updated dependencies [dea55aa]
- Updated dependencies [84cd776]
- Updated dependencies [3735d72]
- Updated dependencies [90721b3]
- Updated dependencies [6c5c451]
  - octane@0.20.0

## 0.3.2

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

## 0.3.1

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

## 0.3.0

### Minor Changes

- 8b6998e: Add `@octanejs/app-core/server-functions`. `createServerFunctions({ modules, middlewares })` serves `module server` functions from a Node server an Octane integration does not own, under any bundler that compiles `.tsrx` for the server. `handle(request)` answers a browser's call with the same origin checks, body limit and middleware as an Octane app server. `respond(request, render)` runs any other request through the middleware, so the server functions a page render calls run in process under that request's viewer.
- c8513d8: Route seeds and a config `data` module. `routeSeed(context, name, produce)` hands the browser text once a page has finished rendering, streamed boundaries included, as a JSON script before `</body>`; `readRouteSeed(name)` from `/seeds` reads it there. Naming a module as `data` in `octane.config.ts` opens its default export's store once per request on the server, renders every route inside it, seeds its `dehydrate()` output into the page, retires it when the response ends, and opens the browser's store from that seed, so hydration loads nothing. Both the Vite and Rsbuild integrations support it, in development and production.
- 21f3bbf: Packages can declare Strong mode in their package.json with `"octane": { "strong": true }`, or with a list of paths such as `["src"]`. Declared modules compile under Strong in every consumer. Applications can require Strong dependencies with `compiler.strongDependencies: { require: true, allow: [] }` (needs `compiler.strong`). The build then fails with `OCTANE_STRONG_DEPENDENCY` at any import that reaches a non-Strong module in another Octane package, or an `octane/react` boundary, unless `allow` names the package or `"octane/react"`. `octane analyze` reports the same errors, and `--strong-dependencies` now shares the compiler's walk.

### Patch Changes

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

## 0.2.0

### Minor Changes

- 8aa17d0: Production Vite builds now ship a hydrate entry sized to the app. When every
  hydrated page and layout is a proven void `@{}` component and no root boundary
  is configured, the entry hydrates without returned-value reconciliation. Root
  boundary, independent island and streamed signal code ships only when the
  build configures or compiles that feature. A one-button RenderRoute app's
  initial JavaScript drops from 86.2 kB to 39.9 kB gzip.

### Patch Changes

- 3827e24: Ship less signal code that a page never runs. The private views that stage a
  component's redeclared `derived$` or `query$` until the renderer accepts the
  render now ship only with modules that declare such a cell inside a component
  or hook, so an application whose signals are all module declarations no longer
  carries them. Router entries join streamed results without the HTML region
  placement that no route registers, and native seed adoption is no longer part
  of the chunk that islands and streamed-result bootstraps load. An islands-only
  signal page loads about 2.8 kB gzip less.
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

## 0.1.9

### Patch Changes

- Updated dependencies [ba56ef8]
- Updated dependencies [b7def42]
- Updated dependencies [c62bf86]
- Updated dependencies [4f6852b]
- Updated dependencies [a37bddf]
  - octane@0.15.0

## 0.1.8

### Patch Changes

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

## 0.1.7

### Patch Changes

- 177f44e: Avoid retaining unused host form-action and Fragment-ref descriptor support through generated hydration entries. Pending and catch fallbacks keep their existing props, hydration, and boundary behavior.

## 0.1.6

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

## 0.1.5

### Patch Changes

- Updated dependencies [28552d9]
- Updated dependencies [f934732]
- Updated dependencies [7d5a0df]
- Updated dependencies [ae05de0]
- Updated dependencies [dbab7f5]
- Updated dependencies [ec86041]
  - octane@0.12.0

## 0.1.4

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

## 0.1.3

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

## 0.1.2

### Patch Changes

- 1d5832e: Honour `server.trustProxy` in the request URL. Behind a proxy that terminates
  TLS or rewrites `Host`, the Node bridge built every URL from `http://` and the
  `Host` header, so `Context.url` named a different origin than the browser's and
  same-origin checks rejected legitimate requests. With `server.trustProxy: true`,
  `nodeHandler`, the built-in server, `octane-preview`, and the Vite and Rsbuild
  dev servers take the scheme from the first `X-Forwarded-Proto` entry (`http` or
  `https` only) and the host from the first `X-Forwarded-Host` entry (a plain
  `host[:port]` only). A malformed value is ignored, and the path and query always
  come from the request. `nodeRequestToWebRequest` and `createNodeServer` accept
  the same `trustProxy` option. The default is unchanged.

  `server.trustProxy` must now be a boolean, so a string such as `'false'` read
  from an environment variable can no longer enable it.
- 95090b1: Keep a request path that starts with `//` on the request's own host. The Node
  bridge resolved the raw request target against the request origin, so a target
  such as `//evil.example/x` (or `/\evil.example/x`) became host `evil.example`
  and path `/x` in `Context.url`, and the Vite and Rsbuild dev servers routed it
  as `/x`. An origin-form target now keeps its whole path and query on the
  request origin (the `Host` header, or the trusted proxy's with
  `server.trustProxy`) in `nodeRequestToWebRequest`, the built-in static file
  layer, and both dev servers. An `http://` or `https://` absolute-form target
  still keeps its own origin. An absolute-form target with any other scheme, such
  as `ftp://`, becomes a path under the root instead of a foreign-scheme URL.
  `@octanejs/app-core/node` exports `nodeRequestUrl`, the URL the bridge gives a
  Node request.
- 1de873c: Serve byte ranges from the built-in static file server. Safari will not play a
  `<video>` or `<audio>` from a server that ignores `Range`, so media served by
  `createNodeServer` (the default production boot and `octane-preview`) did not
  play there. A `GET` for one `bytes=` range (`first-last`, `first-` or the suffix
  `-length`) now gets `206 Partial Content` with `Content-Range`, and a range that
  starts past the end of the file gets `416` with `Content-Range: bytes */<size>`.
  A ranged response is never gzip-compressed, and uncompressed static responses
  send `Accept-Ranges: bytes`. Several ranges, another unit, an invalid range,
  `If-Range` (static files send no validator to match), `HEAD`, and an empty file
  still get the whole file.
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

## 0.1.1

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

## 0.1.0

### Minor Changes

- 53db436: `new RenderRoute({ …, hydrate: 'islands' })` serves a route's server-rendered shell with a renderer-free bootstrap: the shell's module, layout and the renderer never load, and only the page's independent `<Hydrate>` islands activate. The shell's CSS still ships. The Vite build fails if the shell needs client work (hooks, handlers, refs, controlled values, ordinary `<Hydrate>`, `@try`, signal reads, spreads, unchecked components or root boundaries) or if the bootstrap or `preHydrate` hook reaches the renderer. The Rsbuild integration rejects the option for now.

### Patch Changes

- 6615a19: Preserve middleware `Access-Control-Expose-Headers` alongside `Octane-RPC-Outcome` so trusted cross-origin RPC clients can read headers such as `Retry-After` and request identifiers.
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

## 0.0.58

### Patch Changes

- ba95169: Remove identity strong ETags from gzip-encoded responses in the built-in Node server while preserving weak ETags.
- 8a1fa61: Abort failed streamed responses and end HEAD responses without draining the body.

  When a Web Response body failed after the Node transport had sent headers, the
  built-in server appended `Internal Server Error` to the partial body and
  completed the response normally. Clients saw a successful HTTP 200 with the
  wrong bytes. `sendWebResponse` now destroys the response instead, so the client
  sees an interrupted transfer. It then rejects with the body error, which the
  caller logs. If the body fails before any byte is sent, the sender removes the
  Web Response's headers. The server's 500 response then no longer carries the
  failed response's `Content-Encoding` or `Content-Length`, which previously made
  it undecodable or truncated. The built-in server, the generated `nodeHandler`,
  and the Vite and Rsbuild dev middlewares no longer write to a response whose
  headers were already sent. In Vite dev, this also stops a late body failure from
  leaving the request open.

  HEAD responses now end as soon as the status and headers are sent, and the
  unused body is cancelled so its producer is released. Previously the transport
  read the whole body, which Node discards for HEAD, before ending the response.
  A streaming SSR page or a long-lived stream could therefore hold a HEAD request
  open indefinitely.
- 8432cb8: Send every `Set-Cookie` header when a handler's `Response` sets more than one
  cookie.

  The Node transport copied response headers one `setHeader` call at a time.
  `Headers` yields each `Set-Cookie` value as its own entry, and each call
  replaced the one before it, so only the last cookie reached the client. A login
  response that set both a session cookie and a CSRF cookie sent only the CSRF
  cookie. The transport now passes all cookies to Node as one array, which writes
  each on its own header line and keeps commas inside a cookie, such as the one in
  `Expires`, intact. Other headers are copied as before.

  This affects the built-in `createNodeServer`, the generated Node handler, and
  the Vite and Rsbuild dev middleware, which all send through the same function.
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

## 0.0.57

### Patch Changes

- Updated dependencies [4b235d2]
- Updated dependencies [411c555]
- Updated dependencies [ac2a217]
- Updated dependencies [6e86908]
- Updated dependencies [b9b0bc4]
- Updated dependencies [c3dda51]
  - octane@0.6.0

## 0.0.56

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

## 0.0.55

### Patch Changes

- 2554d85: Cancel Node request signals when clients disconnect after their upload completes, including while an async handler or streaming response is still running. The Node request helper accepts the corresponding response so custom hosts can preserve the same cancellation lifetime.

## 0.0.54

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

## 0.0.53

### Patch Changes

- 5f4b258: Share script-safe route hydration serialization between development and production, preserving field defaults and using the same key order when client-build metadata is present.

## 0.0.52

### Patch Changes

- Updated dependencies [debd7df]
- Updated dependencies [873f4d2]
- Updated dependencies [68a6690]
- Updated dependencies [c32e76b]
- Updated dependencies [a6d7f49]
- Updated dependencies [14fd908]
- Updated dependencies [893cc83]
  - octane@0.3.0

## 0.0.51

### Patch Changes

- 5ead1ff: Add owner-bound signal declarations, async derivations and keyed streams, direct native signal bindings, and independent hydration infrastructure. Add request-local server-call context, bounded streamed RPC, and explicitly batched independent reads. Preserve operation identity and cancellation boundaries across navigation and uncertain acknowledgements.

  Allow a later widget activation to retry a failed framework-loaded stylesheet
  without discarding queued interactions or revealing the widget before CSS loads.

  Support renderer-free global signal and streamed-state activation for hosts that
  retain server-owned HTML. Adopt initial document seeds before behavior reads,
  preserve early edits, bind native control properties without reconciliation, and
  let envelope owners emit the early capture script before interactive markup
  without duplicating it in rendered fragments.

  Catalog the new core runtime diagnostics while preserving their error classes,
  and verify the published streaming bootstrap subpath and inline script export.

  Keep individual and batched server calls on the page's origin when an authored
  base element points to another origin.

  Keep reusable DOM, CSS, and component prop types scalar while allowing direct
  signal bindings at native JSX sites, preserving existing binding consumers.
  Use scalar public props for Zag's state-machine normalization results and
  to-print's imperative iframe options.

## 0.0.50

### Patch Changes

- 2ffcc71: Promote scoped signals to a stable API. Detect signal capabilities automatically in the compiler and remove the experimental `nativeReads` build option. Signal handles and helpers keep their `$` naming convention; local hooks, inferred memos, async resources, and DOM SSR/hydration work through the standard toolchain. Add the signals website guide and llms.txt reference.

## 0.0.49

### Patch Changes

- aec5373: Reevaluate Octane app configs safely across environment changes and concurrent builds. Correct form controls, hoisted head metadata, and descriptor-children lexical shadowing. Align Window and Day Picker bindings with Octane's types and native events, and honor falsy Redux server state.
- 1f19beb: Prevent production API errors and static-file symlinks from disclosing server details or files outside the built asset tree. Preserve injected HTML and settle streaming SSR when callbacks fail, and compile imported descriptor-children components correctly through Rspack and Rsbuild.
- ab7bbc1: Index dynamic routes by their last static segment so parameter and catch-all matching is O(candidates that share that spine) instead of a linear RegExp scan, while preserving specificity and equal-spec insertion order.
- 56c850e: Index static routes by exact path so request matching is O(1) instead of a linear scan, while still falling through to parameter and catch-all routes after a method miss.

## 0.0.48

### Patch Changes

- ddaa8c5: Promote Octane to beta and begin the 0.2 release line.

## 0.0.47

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

## 0.0.46

### Patch Changes

- Updated dependencies [157543f]
- Updated dependencies [4d13159]
- Updated dependencies [a944ff3]
- Updated dependencies [f9f0d23]
- Updated dependencies [edf2b9d]
- Updated dependencies [9779569]
- Updated dependencies [96c86fc]
  - octane@0.1.50

## 0.0.45

### Patch Changes

- 8adc693: Add an opt-in experimental scoped signal engine backed by Alien Signals 3.2.0, with owned async resources, retained values, ready-state adoption, and native compiler read tracking. Expose the `nativeReads` compiler option through the application and bundler integrations while preserving explicit hook dependency arrays and the external Alien Signals binding.

  The experiment is not a stable API or a release recommendation. Local derived and async hooks remain deferred, and the accompanying evidence distinguishes supplemental compiler, runtime, and browser checks from the acceptance gates for the locked workspace.

  Expose native read ownership and cached activity metadata through the existing DevTools inspector without evaluating signals or retaining a global graph registry. Match the private compiler ABI's CommonJS entry points to the public runtime so native SSR reads use one protocol instance.

  Collect native reads around actual component invocation, including parameter defaults and indirect returns. Track and replay native reads in inferred memos, preserve deferred element inspection and rendering, and revoke live retained results when a contributing data owner retires. Keep held Suspense output, refs, effects, and native subscriptions together until replacement work is accepted.

  Avoid duplicate native collection setup when invocation collection already owns the scope, while preserving independent child retirement, observer restoration, write guards, and stored-value witness replay.

  Preserve nested Suspense ref lifetimes, finish caught deletion cleanup before replacement effects connect, and reveal the latest urgent state when it supersedes every held state update. Register native compiler and server hook diagnostics in the production error catalog and CLI explanations.

- Updated dependencies [8adc693]
- Updated dependencies [a51c8c6]
  - octane@0.1.49

## 0.0.44

### Patch Changes

- 9dda682: Match static application routes without regular expressions and normalize each
  request method once per dispatch. Expose the accompanying router benchmark
  through the Octane MCP benchmark tool.
- Updated dependencies [3ca30fc]
- Updated dependencies [efdc8cb]
- Updated dependencies [922df8c]
- Updated dependencies [8a8afd8]
- Updated dependencies [37a8ca1]
- Updated dependencies [c84edbb]
- Updated dependencies [d5175ca]
- Updated dependencies [4a4996e]
  - octane@0.1.48

## 0.0.43

### Patch Changes

- 60581f4: Prepare and reuse normalized production HTML template fragments across SSR
  requests that do not set a CSP nonce, avoiding repeated hydration normalization
  and static-template validation on every render.
- 7a639fd: Reuse production render-route indices and lazily cached per-route asset tags instead of rebuilding them for every request.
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

## 0.0.42

### Patch Changes

- Updated dependencies [7e96f71]
- Updated dependencies [d7226ff]
  - octane@0.1.46

## 0.0.41

### Patch Changes

- Updated dependencies [5b1e6a3]
- Updated dependencies [31abee5]
- Updated dependencies [fd6ce69]
- Updated dependencies [5f7a457]
- Updated dependencies [5227d7b]
- Updated dependencies [6927595]
- Updated dependencies [f1a7802]
  - octane@0.1.45

## 0.0.40

### Patch Changes

- Updated dependencies [9b06e47]
- Updated dependencies [7535acd]
  - octane@0.1.44

## 0.0.39

### Patch Changes

- Updated dependencies [4b590bd]
- Updated dependencies [c0ff085]
- Updated dependencies [6a68a7d]
- Updated dependencies [6b97f85]
  - octane@0.1.43

## 0.0.38

### Patch Changes

- afa3722: Keep stylesheets for route layouts, root fallbacks, and their deferred Hydrate
  children available before client activation without eagerly preloading their
  JavaScript.
- Updated dependencies [1581e1b]
- Updated dependencies [afa3722]
- Updated dependencies [231e248]
- Updated dependencies [2f9b301]
- Updated dependencies [939c64d]
  - octane@0.1.42

## 0.0.37

### Patch Changes

- Updated dependencies [489a886]
- Updated dependencies [922b2d4]
- Updated dependencies [814a3c1]
  - octane@0.1.41

## 0.0.36

### Patch Changes

- Updated dependencies [ff9b859]
- Updated dependencies [14b8b40]
- Updated dependencies [cc6e5ea]
  - octane@0.1.40

## 0.0.35

### Patch Changes

- Updated dependencies [954028b]
- Updated dependencies [21f4dfb]
- Updated dependencies [1cb4a19]
- Updated dependencies [0fc84da]
  - octane@0.1.39

## 0.0.34

### Patch Changes

- Updated dependencies [0635af6]
  - octane@0.1.38

## 0.0.33

### Patch Changes

- Updated dependencies [954c75f]
- Updated dependencies [94fa199]
- Updated dependencies [c2e77a3]
- Updated dependencies [125c861]
- Updated dependencies [765134a]
- Updated dependencies [9efd6f4]
- Updated dependencies [603756a]
  - octane@0.1.37

## 0.0.32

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

## 0.0.31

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

## 0.0.30

### Patch Changes

- Updated dependencies [78316b4]
- Updated dependencies [4e53ef4]
- Updated dependencies [4cc7840]
- Updated dependencies [39b3e19]
- Updated dependencies [8c29020]
- Updated dependencies [97e65b9]
  - octane@0.1.34

## 0.0.29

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

## 0.0.28

### Patch Changes

- Updated dependencies [d453832]
- Updated dependencies [3152f0b]
- Updated dependencies [1c44117]
- Updated dependencies [cbd55ca]
- Updated dependencies [cdb501c]
  - octane@0.1.32

## 0.0.27

### Patch Changes

- Updated dependencies [80a9c7e]
- Updated dependencies [62d7f13]
- Updated dependencies [16df26e]
  - octane@0.1.31

## 0.0.26

### Patch Changes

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

## 0.0.25

### Patch Changes

- Updated dependencies [8fb7990]
  - octane@0.1.29

## 0.0.24

### Patch Changes

- Updated dependencies [2b98a33]
  - octane@0.1.28

## 0.0.23

### Patch Changes

- Updated dependencies [46e1833]
- Updated dependencies [5a8e807]
  - octane@0.1.27

## 0.0.22

### Patch Changes

- Updated dependencies [1f01b08]
- Updated dependencies [48e2397]
  - octane@0.1.26

## 0.0.21

### Patch Changes

- bd8bb1b: Require Node.js 22.22.2 or newer across Octane's published packages.

  Add the `octane/compiler/register` preload for running server and SSG scripts
  directly with Node or Bun. It compiles imported `.tsrx`/`.tsx` modules and
  plain TypeScript custom hooks in server mode without a Vite build. Bun also
  targets bare `octane` imports at `octane/server` in pass-through authored source
  dependencies, including packages that manage their hook slots manually.

- Updated dependencies [bd8bb1b]
  - octane@0.1.25

## 0.0.20

### Patch Changes

- Updated dependencies [ec77602]
- Updated dependencies [29c5bdb]
- Updated dependencies [9b032d8]
- Updated dependencies [f9b2731]
- Updated dependencies [6714914]
  - octane@0.1.24

## 0.0.19

### Patch Changes

- Updated dependencies [c1ad31b]
  - octane@0.1.23

## 0.0.18

### Patch Changes

- Updated dependencies [43df1f9]
- Updated dependencies [7a112b4]
  - octane@0.1.22

## 0.0.17

### Patch Changes

- Updated dependencies [10efc28]
- Updated dependencies [39bfc49]
- Updated dependencies [4863b39]
- Updated dependencies [ef82ba3]
  - octane@0.1.21

## 0.0.16

### Patch Changes

- 89323b7: Fail the boot on a `module server` function id collision instead of silently
  rerouting one function's calls to another.

  An id is `strong_hash("<module>#<export>")`, a SHA-256 truncated to 8 hex
  characters, whose own documentation calls it "fine for identification, not for
  authentication". Both registration paths were a plain Map set, which resolves a
  collision by overwriting: one function became unreachable and every call to it
  executed the other one instead, under whatever authorization that other function
  carries. Nothing reported it, and which function wins depends on module
  evaluation order.

  Dev registers through `globalThis.rpc_modules`, which is now built by
  `createRpcRegistry()` and rejects a second declaration under an id another export
  already took. Re-registering the same export stays a no-op, which module reloads
  depend on. Production builds its descriptor map from the server manifest and
  throws from `createHandler` on a duplicate id, before serving a request.

  Both report the two colliding module paths and export names, and say that
  renaming either export resolves it. This does not widen the id: 32 bits stays
  narrow enough to collide at scale, but the failure is now loud and happens at
  build or boot rather than in production traffic.

- 89323b7: Tell middleware which server function an RPC request targets, so authorization
  can be written per function instead of per endpoint.

  `options.middlewares` is one chain for the whole RPC boundary, and the only
  identifying thing in the request was a compiler-assigned hash in the URL. A
  policy could authenticate the caller but could not express "the admin functions
  require an admin role" without hard-coding hashes that change on rename.

  `Context.rpc` now names the target, and is populated before the middleware chain
  runs:

  ```ts
  const authorize: Middleware = async (context, next) => {
  	if (context.rpc?.module === '/src/admin.ts' && !isAdmin(context)) {
  		return new Response('Forbidden', { status: 403 });
  	}
  	return next();
  };
  ```

  The mapping comes from a new optional `describeFunction(hash)` on
  `RpcRequestOptions`, which names an export without loading its module and is
  synchronous so the middleware chain never waits on it. The Vite plugin reads the
  dev registration map, and the production handler builds descriptors from the
  server manifest once per handler, because `build_rpc_lookup` keeps only the
  namespace object and export name. An integration that omits `describeFunction`
  gets `module` and `export` as `null`, which a per-function policy will not match,
  so a hand-rolled boundary must supply it before relying on one.

  `rpc.id` is the raw hash and is stable only within a build; authorize on
  `module`/`export`. Unauthorized requests already never reached the target
  function, since `resolveFunction` runs as the middleware chain's final handler;
  this adds the identity that was missing, not a new ordering guarantee.

- 0a0b813: Give `module server` functions access to the request they are serving, via
  `getRequestContext()` and `tryGetRequestContext()`.

  The RPC boundary built a full `Context` for every request and handed it to the
  middleware chain, but the request store it ran the handler inside carried only
  `origin` and `platform`. A server function could therefore not read the headers,
  cookies, or middleware `state` for its own request, so the identity of the caller
  had to arrive as an argument from the browser, which is exactly the value a
  mutation must not trust. Render routes already received middleware state through
  `RenderRouteProps.state`; server functions now have the equivalent.

  ```tsx
  module server {
  	import { getRequestContext } from '@octanejs/app-core';

  	export async function deletePost(id: string) {
  		const { state } = getRequestContext();
  		const user = state.get('user');
  		if (!user) throw new Error('Not signed in');
  		await db.posts.delete(id, user.id);
  	}
  }
  ```

  The returned `Context` is the same instance the middleware chain observed,
  including its `state` mutations. `context.request.body` is already consumed by
  the time a server function runs, since the boundary reads it under the configured
  size limit before dispatching, so `bodyUsed` is `true`; headers, cookies, and
  `url` are unaffected. `getRequestContext()` throws outside a request because that
  is a programmer error, and `tryGetRequestContext()` returns `null` for code that
  has to run in both places.

  The active async context is published on a `Symbol.for` global, matching the
  existing fetch coordinator, so the accessor resolves the live store even though a
  server function is loaded through a separate module graph in dev and through the
  server manifest in production. Dev and production share the one boundary, so both
  behave identically. This does not yet cover SSR render routes, which never enter
  the request async context.

- c151b71: Add optional Strong mode for clearer state and ref behavior. Enable it across an
  application with `compiler: { strong: true }`, in one module with `"use strong"`,
  or through the Vite, Rspack, and Rsbuild plugin options. Strong modules reject
  state updates during render, direct state updates while setting up an effect, and
  render-time writes to refs, with `useLinkedState` available for state that
  should follow another value.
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

## 0.0.15

### Patch Changes

- Updated dependencies [9d5d642]
- Updated dependencies [f469b3f]
- Updated dependencies [ac2ae2f]
- Updated dependencies [3aada64]
  - octane@0.1.19

## 0.0.14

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

## 0.0.13

### Patch Changes

- eb69cb6: Authored `<title>`/`<meta>`/`<link>` now reach the real `<head>` in file-routed
  SSR apps. The route renders into the template's `<div id="root">`, not a
  document, so core's head fold had no `</head>` to target and prepended the
  metadata inside `#root` instead: the template's `<title>` won by document order,
  `link rel="canonical"` and `meta name="description"` were ignored where they
  landed, and hydration could not find the ownership markers in `document.head` so
  it appended duplicates.

  New opt-in `RenderOptions.headChannel: 'separate'` withholds hoisted metadata
  from `html`/the streamed shell and hands it over on its own, through
  `RenderResult.head` for the buffered renderers and the new
  `StreamOptions.onHeadReady(head)` for the streaming ones (called before the shell
  is written, so a host can still place it in the template prefix). Both the dev
  server and the production handler use it and splice at `<!--ssr-head-->`.

  The default stays `'fold'` and is unchanged: same bytes, same result shape, no
  `head` field. Core does not dedupe metadata, so a `<title>` in `index.html` and
  one in a component both still ship.

- Updated dependencies [bd31a2d]
- Updated dependencies [9e0ef45]
- Updated dependencies [dea219b]
- Updated dependencies [2374980]
- Updated dependencies [2374980]
- Updated dependencies [ac687f8]
- Updated dependencies [7997d39]
- Updated dependencies [eb69cb6]
  - octane@0.1.17

## 0.0.12

### Patch Changes

- Updated dependencies [85a1c6d]
- Updated dependencies [f4c97d8]
- Updated dependencies [f3543bf]
- Updated dependencies [dfa6d29]
- Updated dependencies [9fbf31a]
  - octane@0.1.16

## 0.0.11

### Patch Changes

- Updated dependencies [16dc385]
- Updated dependencies [7fa4075]
  - octane@0.1.15

## 0.0.10

### Patch Changes

- e19989d: Harden server functions with same-origin JSON POST validation, bounded request
  bodies, global authorization middleware, trusted-proxy-aware origin policies,
  and production-safe error responses across Vite, Rsbuild, and platform servers.
  Add hook-slot-safe Hotkeys and Pacer bindings, typed router-query SSR exports,
  and dedicated behavioral and type-check coverage for all three TanStack bindings.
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

## 0.0.9

### Patch Changes

- 3ffce4c: Update the TSRX compiler adapters and Ripple integration to their synchronized
  latest releases, including the nested-JSX slash parsing fix and Solid 2 beta.15
  alignment. Refresh the supported dependency ranges shipped by the affected
  framework bindings and build integrations.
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

## 0.0.8

### Patch Changes

- a88f9ea: Add a Cloudflare Workers adapter for full-stack Octane apps. Vite and Rsbuild
  can now emit a Worker-targeted server bundle and a streaming module Worker for
  Workers Static Assets, with Cloudflare bindings and execution context available
  through request-scoped middleware and server-route context.

  Initialize streaming SSR token entropy on the first render so module evaluation
  remains valid in runtimes that prohibit random generation in global scope.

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

## 0.0.7

### Patch Changes

- 9d86d20: Add a DOM-free universal runtime entry, generic renderer validation contracts,
  an explicit host microtask scheduler option, and compile-only runtime/thread
  metadata for native universal integrations. Let Rspack integrations select a
  graph-local Octane runtime while keeping cache and module build metadata
  distinct across universal runtime specializations. Validate renderer-selected
  project `.ts` and `.js` helpers without changing which compiler owns their
  output, and keep nested renderer diagnostics scoped to their authored regions.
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

## 0.0.6

### Patch Changes

- d426046: Initialize deferred-hydration interaction capture before generated client
  entries begin asynchronous route loading, preserving input that arrives before
  `hydrateRoot()`.
- Updated dependencies [d426046]
- Updated dependencies [f511024]
  - octane@0.1.10

## 0.0.5

### Patch Changes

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

## 0.0.4

### Patch Changes

- f8e94f2: Improve server streaming and hydration conformance for Suspense errors, aborts,
  synchronous iterables and thenables, raw HTML/style safety, controlled fields,
  and mismatch recovery.

  Compose configured app root catch boundaries inside pending boundaries so route
  errors render the catch UI while suspensions continue to render the pending UI
  on both the server and client.

- a12a3d9: Add the experimental universal renderer foundation: a bundler-neutral registry and filename resolver, static host-plan compiler target, core-owned logical topology and staged transactions, object test driver, and explicit DOM-to-universal boundary.
- 95b3081: Complete the experimental universal client renderer's core composition
  semantics: nested component owners, template directives and spreads,
  transactional renderer events, and statically declared renderer-owned child
  regions in both DOM-to-universal and universal-to-DOM directions. Normalize
  and forward boundary metadata consistently across direct compilation, Vite,
  Rspack, and Rsbuild while preserving authored source maps and normal universal
  HMR, profiling, and parallel-use planning. Add the experimental boundary
  configuration schema and the reverse DOM owner bridge used by compiled child
  regions.
- 1b21731: Keep routed hydration compatible with nonce-only Content Security Policies by
  using canonical native dynamic imports and module-relative production preload
  URLs that ignore authored document bases without duplicating page or
  pre-hydrate module singletons.
- 6cfb63d: Report browser-repaired HTML nesting with authored locations during development SSR, and collect module style-map CSS while rendering so server and hydrated layouts use the same styles.

  Negotiate streaming gzip in the built-in Node HTTP transport for eligible SSR and static text responses, including the `octane-preview` path.

- 01a20fb: Suppress the spurious Vite "dynamic import cannot be analyzed" warning emitted when the config loader imports the evaluated `octane.config` module from the cache directory. The import target is a runtime-emitted file that Vite can never analyze statically, so it is annotated with `/* @vite-ignore */`.
- d63b0d0: Extend the experimental universal renderer SDK with prepared host acceptance,
  stable-ID recreation, lifecycle and local callbacks, scoped events, prop
  codecs/resource handles, typed text and intrinsic metadata, and retained
  Activity/Suspense visibility. Add client-only renderer server stubs, omitted
  boundary regions, live-use diagnostics, and stable cross-adapter client
  reference manifests for DOM-shell hydration.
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

## 0.0.3

### Patch Changes

- Updated dependencies [eaacd17]
- Updated dependencies [93dcb81]
- Updated dependencies [6852df7]
- Updated dependencies [b00cd74]
- Updated dependencies [e9852d4]
  - octane@0.1.7

## 0.0.2

### Patch Changes

- b41a91a: Add a bundler-neutral Octane compiler and app core, a low-level Rspack 2
  compiler integration, and a full Rsbuild 2 metaframework plugin with routing,
  streaming SSR, hydration, HMR, production client/server builds, preview, and
  adapter support. Keep the existing Vite integration on the same shared core.
- Updated dependencies [d173805]
- Updated dependencies [85e589e]
- Updated dependencies [2979f42]
- Updated dependencies [b41a91a]
- Updated dependencies [e55f6ed]
- Updated dependencies [d173805]
- Updated dependencies [813fd50]
  - octane@0.1.6
