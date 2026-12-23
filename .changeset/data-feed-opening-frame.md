---
'octane': minor
---

Wait for the feed source to confirm a cursorless subscription before refreshing
covered reads on reconnect. When the requested cursor is null, handlers and
custom listeners must now send `{ cursor }` (with replay) or `{}` (without
replay) as soon as they can deliver subsequent changes. Custom WebSocket
decoders must forward that acknowledgment even on a quiet feed.
