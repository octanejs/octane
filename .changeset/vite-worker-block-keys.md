---
'octane': patch
---

A Vite production build now runs each file's `module worker` block when two files share a name, such as `users/rows.tsrx` and `posts/rows.tsrx`. Rolldown gave both blocks' chunks one reference, because it derives a chunk's reference from its name and both were named `rows.worker`. One file's calls failed with `TypeError: … is not a function`, the other's could run the other file's block, and one block's chunk was left in the output unused. Each block's chunk now has a name of its own.

The worker file is now minified the way the build's output is. It was minified again with Rolldown's defaults, so names that the build had kept changed. That happened with `build.rolldownOptions.output.keepNames`, with `output.minify.mangle` set to `false` or `{ toplevel: false }`, with `{ reserved }` on Vite 8.1.5 (the Rolldown in Vite 8.0.16 mangles reserved names anyway), with terser's `keep_fnames`, and with esbuild's `minifyIdentifiers: false`. A worker error class that takes its class's name reached the page under a one-letter name. With any minifier, the file could also hold syntax newer than `build.target`, such as `??=` in a build for Chrome 80. In a build that keeps names, bundling the blocks together also no longer renames a function or class that another block defines too.
