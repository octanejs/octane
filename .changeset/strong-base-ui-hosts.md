---
'@octanejs/base-ui': minor
---

Base UI declares its built-in default hosts explicitly for Strong mode. `useRender` now accepts only these names in `defaultTagName`. For another host, pass a render callback such as `render: props => <article {...props} />`.
