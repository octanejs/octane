---
'@octanejs/rspack-plugin': patch
'@octanejs/rsbuild-plugin': patch
---

Start pages with `<Hydrate independent>` in Rspack and Rsbuild builds:

- The client stopped with "Cannot read properties of undefined (reading '__OCTANE_INDEPENDENT_MODULES__')", so no page of the app reacted to input.
- A part failed if it used a component of its page and the page hadn't loaded yet. What a part shares with its pages now has a chunk of its own.
- A part always gets its own code. In a file with eleven or more `<Hydrate>` blocks, or with one inside another, it could get the code of a different part.
