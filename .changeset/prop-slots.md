---
'octane': minor
'@octanejs/rspack-plugin': patch
---

Add `propSlot`, which lets a component take one of its props as a child.
Declare `Object.assign(Root, { Input: propSlot(Root, 'input') })`, and
`<ActionItem action={action}><ActionItem.Input message={id} /></ActionItem>`
compiles to `<ActionItem action={action} input={{ message: id }}>`. TypeScript
infers the slot's attributes from the parent's, and checks them where they are
written.
