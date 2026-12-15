---
'octane': patch
---

Keep the full binding-marker parser out of server bundles.

Streaming SSR checks whether a page renders a whole document by skipping the
markers before its `<html>`. That check needs only the arm a `@try` marker
records, but it parsed every binding marker in full, which kept the item-key
decoder in every server bundle. It now reads the `@try` arm alone, with the same
result for every marker. A fully bundled Cloudflare Worker that streams a page
shrinks by 396 gzip bytes, and the `server-render` reachability scenario by 455.
