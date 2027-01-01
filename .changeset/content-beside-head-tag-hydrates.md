---
'octane': patch
---

A head tag next to your content no longer makes the browser build the page again. In `return <><title>Shop</title><Layout>…</Layout></>` and in `<main><title>Shop</title>{name}</main>`, hydration reported a mismatch and replaced the server's page, which lost focus and typed text. This applied to `<title>`, `<meta>`, `<link>`, `<script async>` and `<style href precedence>`, and to a text passed as `{children}` to a layout with such a tag.
