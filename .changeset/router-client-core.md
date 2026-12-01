---
'octane': minor
---

Add `octane/router`, the data router from the octane/router RFC. Nested code routes use TanStack path syntax, and every match's loader starts in the same tick before rendering. Search params are validated with Standard Schema, loader dependencies are inferred from the search keys a loader reads, and `beforeLoad` supports `redirect()` and `notFound()`. Per-route `pending`, `catch` and `notFound` boundaries come from `octane/router/boundary`. The router adds deferred data, intent, viewport and render preloading, a `staleTime`/`gcTime` match cache, shallow navigation, lifecycle hooks and blockers, scroll restoration, and snapshots. Mutations use route actions with `<Form>`, `useFetcher` and single-flight revalidation. `octane/router/server` adds SSR `load()`, status codes and head, plus `routerScript` seeds that hydration adopts without running a loader, and `handleRouterRequest` for native POST/303 and single-flight JSON.
