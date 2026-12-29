---
'@octanejs/mcp-server': patch
---

Start the server when it is run through npx on Linux and macOS. The start check did not follow the symlink that npm puts in `node_modules/.bin` there, so the server ended at once without a message.
