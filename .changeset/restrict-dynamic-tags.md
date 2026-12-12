---
'octane': minor
'@octanejs/mdx': minor
---

Strong DOM modules now reject string-valued JSX tags at runtime on the client and server. Replace string tags and Strong MDX component overrides with components, or declare a literal host at module scope with the new `tag` template. Compatibility mode still accepts strings.
