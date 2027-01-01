---
'octane': patch
---

Load a page with a split `<Hydrate>` when an `enum`, a `namespace` or an `import Name = …` alias reads an import, or a constant that the `<Hydrate>` uses too. The page stopped with "sizes is not defined" as soon as its module loaded. A component in a `<Hydrate>` can now also read a `namespace`, and enums and classes with `constructor(readonly label = prefix)` inside a `<Hydrate>` work. In a file with a `<Hydrate independent>`, only the case with an import changes.
