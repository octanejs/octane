---
"octane": patch
---

Reduce production bundle size for signal-free host spreads and minimal signal apps:

- Gate host `{...spread}` signal binding in the client and SSR compilers on the existing module signal capability contract (`nativeReads`, `opaqueSignalHandles`, or direct `$`-named spread syntax) and guard `commitCompiledHostSources`'s signal branch behind `SIGNAL_BINDINGS_ENABLED || signalDocumentEnabled`, so signal-free apps using host spreads drop `signal-bindings.ts`, `early-values.ts`, and deferred signal-owner machinery.
- Creator-install optional signal graph and scope-adoption capabilities (`AdoptionFrameImpl`/`decodeSeed`, `PlainCell`, `PlainComputed`, `EffectNode`, and `updatePlain`) with lazy prototype installers, so `useSignal$`-only bundles omit unused scope adoption, `data-encoding`, keyless cells/computed nodes, scope effects, and plain scope derived cells.
