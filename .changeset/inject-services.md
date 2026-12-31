---
'octane': minor
'@octanejs/app-core': minor
---

Add services on the server: declare one with `service()`, say what stands behind it with `provides()`, and read it in a request with `take()`, all from `octane/inject`. `createServiceHost` from `octane/inject/host` starts plug-ins in the order their needs require and replaces one while requests keep the services they started with. The `services(host)` middleware from `@octanejs/app-core` connects a host to requests.
