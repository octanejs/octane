---
'@octanejs/codemod': patch
---

Pass an empty props object when migrating a client root whose element has no attributes: `root.render(<App />)` becomes `root.render(App, {})`, and `hydrateRoot(c, <App />)` becomes `hydrateRoot(c, App, {})`. Without it, a root component that destructures its props crashed when the app loaded.
