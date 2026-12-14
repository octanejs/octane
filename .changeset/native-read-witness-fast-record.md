---
octane: patch
---

Restore native signal read collection speed once memo witnesses are attached (always during server rendering). The witness state the collector shares with its controller no longer uses an accessor, which had put it in V8 dictionary mode and made every scope and native read a slow property lookup.
