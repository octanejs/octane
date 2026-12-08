---
"octane": patch
"@octanejs/tanstack-router": patch
---

Allow browser builds to omit function-valued form actions and the implicit transition around TanStack Router match commits. Set the bundler defines `__OCTANE_FUNCTION_FORM_ACTIONS__` and `__OCTANE_TANSTACK_ROUTER_TRANSITIONS__` to `false` independently. Both features remain enabled by default.
