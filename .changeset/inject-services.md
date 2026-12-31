---
'octane': minor
'@octanejs/app-core': minor
---

Add services on the server: declare one with `service()`, say what stands behind it with `provides()`, and read it in a request with `take()`, or `inject()` in a component, all from `octane/inject`. `createServiceHost` from `octane/inject/host` takes plug-ins in any order, starts each once its needs exist, and replaces one while requests keep the services they started with; `pluginsOf` gathers the `plugin` functions that `.service.tsrx` files export. The `services(host)` middleware from `@octanejs/app-core` connects a host to requests.
