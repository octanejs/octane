---
'octane': patch
'@octanejs/mcp-server': patch
---

Tighten the "Move to module worker" action's inputs. A requested export name that
is not an identifier, is a reserved word, or is the name the move itself imports
(`useRef`, `use`, `WorkerCallContext`) is refused with a message, and the
`octane_move_to_worker` tool no longer writes a module that does not compile.
A CRLF file keeps CRLF line endings, including in the lines the move adds. A
position that two handlers on one element share now moves the one that has work
to move, and the refusal that remains says how to pick one.
