---
'octane': patch
---

A component declaration whose parameter default holds JSX, such as
`function Card({ icon = <Icon /> }) @{ … }` or
`function Card({ icon = <Icon /> }) { return … }`, now compiles. The compiler
copied a declaration's parameters into its output unchanged, so the default
stayed as raw JSX and the module failed to load with `Unexpected token '<'`, on
the client and the server alike. Arrow components and plain helpers were not
affected. The default is now built as any other JSX value is, when the argument
leaves it unset, in a destructured, nested or array pattern, in a later
parameter, and in a `(…) => @{ … }` component declared inside another. A
control-flow directive in such a default is reported with the same error as one
in an arrow component's default.
