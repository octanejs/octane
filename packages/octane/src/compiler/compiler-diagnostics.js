// The catalog of non-Strong compiler and CLI diagnostics: what each code
// detects and what to do about it. It is the sibling of strong-diagnostics.js,
// which holds the Strong and data contract codes, and no code is in both.
//
// It is data only and nothing in the compiler imports it. `pnpm sync`
// (scripts/generate-strong-diagnostics.mjs) renders it into the website's
// compiler diagnostics page and llms.txt, and scripts/generate-cli-data.mjs
// copies it into the CLI's snapshot. tests/compiler/compiler-diagnostics-catalog.test.ts
// keeps it exhaustive: every `OCTANE_*` code the compiler or CLI can report has
// an entry here or in the Strong catalog.
//
// Text is Markdown. Braces, angle brackets, and pipes stay inside backticks so
// the same prose renders in MDX, a Markdown table, and plain text.

/** @typedef {'Security' | 'Bugs' | 'Performance' | 'Accessibility' | 'Maintainability'} CompilerCategory */

/** @typedef {'templates' | 'components' | 'hydration' | 'renderer-boundaries' | 'universal' | 'client-only' | 'native-reads' | 'typescript' | 'dom-bindings' | 'tooling'} CompilerSectionId */

/**
 * @typedef {Object} CompilerDiagnostic
 * @property {string} code
 * @property {CompilerSectionId} section
 * @property {'error' | 'warning' | 'hint'} severity the strongest severity the code reports
 * @property {CompilerCategory} category what the code protects, in React Doctor's five groups
 * @property {string} detects
 * @property {string} replacement
 * @property {readonly string[]} [primitives] Octane APIs the replacement names
 */

/** @type {readonly { id: CompilerSectionId, title: string }[]} */
export const COMPILER_DIAGNOSTIC_SECTIONS = [
	{ id: 'templates', title: 'Templates, directives, and elements' },
	{ id: 'components', title: 'Components, hooks, and context' },
	{ id: 'hydration', title: 'Hydration boundaries' },
	{ id: 'renderer-boundaries', title: 'Renderer boundaries' },
	{ id: 'universal', title: 'Universal and Valdi renderers' },
	{ id: 'client-only', title: 'Server modules and client-only exports' },
	{ id: 'native-reads', title: 'Native signal reads' },
	{ id: 'typescript', title: 'TypeScript syntax' },
	{ id: 'dom-bindings', title: 'DOM bindings' },
	{ id: 'tooling', title: 'Tooling: octane analyze and the deprecation scan' },
];

/** @type {readonly CompilerDiagnostic[]} */
export const COMPILER_DIAGNOSTICS = [
	// Templates, directives, and elements
	{
		code: 'OCTANE_BARE_HOLE',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A `{…}` block holding one expression in a `@{ … }` body or a directive arm. It is a JavaScript block, not a hole, so it renders nothing.',
		replacement:
			'Wrap the expression in a fragment to render it, as in `<>{children}</>`, or remove the braces to keep it as setup code.',
	},
	{
		code: 'OCTANE_ARM_VALUE_RETURN',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A directive arm that returns a value. An arm can only end early with `return;` or `return null;`, and its output is the node it ends with.',
		replacement: 'Render the alternative from an `@if` or `@else` arm instead of returning it.',
	},
	{
		code: 'OCTANE_ARM_BREAK',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects: 'A `break` in a directive arm that would leave the `@for` or `@switch` around it.',
		replacement:
			'End the arm early with `return;`, or filter the `@for` items to stop the list early.',
	},
	{
		code: 'OCTANE_ARM_LABELED_JUMP',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A labeled `break` or `continue` in a directive arm whose label is outside the arm. An arm can only jump to a loop, `switch`, or label inside it.',
		replacement: 'End the arm early with `return;`.',
	},
	{
		code: 'OCTANE_BLOCK_JUMP',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A `break` or `continue` that leaves a `@{ … }` block. A block is a nested template with no early exit.',
		replacement:
			'Skip an `@for` row with `continue;` in the row setup before its output, or render the part to leave out from an `@if` arm.',
	},
	{
		code: 'OCTANE_FOR_ITEM_BINDING',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A `@for` header that does not declare one item binding, such as one that assigns each item to an existing variable.',
		replacement:
			'Bind a name or a destructuring pattern in the header: `@for (item of items)` or `@for ({ id } of items)`.',
	},
	{
		code: 'OCTANE_FOR_KEY_BODY_BINDING',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A `@for` row `key` that reads a name declared inside the loop body. Keys are computed before the body runs.',
		replacement:
			'Derive the key from the item, its `index` binding, or names declared outside the loop.',
	},
	{
		code: 'OCTANE_MODULE_CALLBACK_DIRECTIVE',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A template directive such as `@if` or `@for` inside a module-level callback. Its arms are hoisted, and a module-level callback has no component to thread the values they read from.',
		replacement:
			'Move the callback inside the component that uses it, or move the markup into its own component and render that.',
	},
	{
		code: 'OCTANE_VOID_ELEMENT_CONTENT',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A void element such as `<input>` or `<br>` that has children or `dangerouslySetInnerHTML`.',
		replacement: 'Remove the children or the inner HTML, or use an element that can hold content.',
	},
	{
		code: 'OCTANE_TEXTAREA_CHILDREN',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A `<textarea>` with children and a `value` or `defaultValue` prop, or with children that are not text.',
		replacement:
			'Move the text into the `value` or `defaultValue` prop, or pass a string expression as the only child.',
	},
	{
		code: 'OCTANE_INNER_HTML_WITH_CHILDREN',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects: 'An element that sets both children and `dangerouslySetInnerHTML`.',
		replacement: 'Set only one of them.',
	},
	{
		code: 'OCTANE_RESERVED_ATTRIBUTE',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An authored `data-octane-input` attribute, which the compiler reserves for writable signal controls.',
		replacement: 'Rename the attribute.',
	},
	{
		code: 'OCTANE_EXECUTE_ON_MOUNT',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		detects:
			'`__executeOnMount` used anywhere but as a direct, static boolean attribute on a native HTML `<script>` in an owned DOM template: in a spread, on a JSX value, on another element, or under another renderer.',
		replacement:
			'Write `__executeOnMount` as a literal attribute on a `<script>` element in the template.',
	},

	// Components, hooks, and context
	{
		code: 'OCTANE_COMPONENT_FUNCTION_KIND',
		section: 'components',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An `async` or generator component. The compiler cannot turn its body into a render function.',
		replacement:
			'Load async data with `use(promise)` inside a `@try` and `@pending` boundary instead of awaiting in the component body.',
		primitives: ['use'],
	},
	{
		code: 'OCTANE_COMPONENT_SELF_REFERENCE',
		section: 'components',
		severity: 'error',
		category: 'Maintainability',
		detects:
			'A component whose function expression has a different name than its binding and refers to itself by that name. Only the function expression binds the name.',
		replacement:
			'Rename the function expression to the component name and refer to the component by that name.',
	},
	{
		code: 'OCTANE_CONTEXT_PROVIDER',
		section: 'components',
		severity: 'error',
		category: 'Maintainability',
		detects: '`Context.Provider`, which Octane no longer supports.',
		replacement:
			'Render the context itself as the provider: `<Context value={value}>…</Context>`, with the context returned by `createContext`.',
		primitives: ['createContext'],
	},
	{
		code: 'OCTANE_HOOK_IN_LOOP',
		section: 'components',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A hook called inside a `for`, `while`, or `do` loop. Hooks are keyed by call site, so every iteration would share one hook slot.',
		replacement:
			'Loop in the template with the keyed `@for` directive, where each item has its own hook state, or extract the loop body into a component.',
	},
	{
		code: 'OCTANE_HOOK_DEPENDENCIES_UNINFERABLE',
		section: 'components',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A dependency-taking hook called without a dependency array whose callback is neither an inline function nor a stable reference, so the compiler cannot infer the dependencies.',
		replacement: 'Pass an explicit dependency array, or `null` to run on every render.',
	},
	{
		code: 'OCTANE_HOOK_METHOD_SUSPENSION',
		section: 'components',
		severity: 'error',
		category: 'Bugs',
		detects: 'An `await` or `yield` in the receiver or arguments of a hook method call.',
		replacement:
			'Evaluate the suspended expression into a variable before calling the hook method.',
	},
	{
		code: 'OCTANE_PROP_SLOT',
		section: 'components',
		severity: 'error',
		category: 'Bugs',
		detects:
			"A `propSlot` component that cannot compile to its parent's prop: it is not a direct, unconditional child of that parent, the parent already has the prop, or the slot has children or a `key`.",
		replacement:
			'Write the slot once as a direct child of its parent, with its value in attributes, or pass the prop itself.',
		primitives: ['propSlot'],
	},

	// Hydration boundaries
	{
		code: 'OCTANE_HYDRATE_DIRECT_CHILDREN',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A split `Hydrate` boundary that is self-closing, so it has no direct JSX children to split off.',
		replacement: 'Use an opening and closing tag, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_FUNCTION_CHILD',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A function child in a split `Hydrate` boundary.',
		replacement: 'Extract the function into a component, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_THIS_CAPTURE',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A split `Hydrate` child that uses `this` from the code around it.',
		replacement: 'Pass the value through a local variable, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_SUPER_CAPTURE',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A split `Hydrate` child that uses `super` from the code around it.',
		replacement: 'Extract a component, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_CAPTURE_ASSIGNMENT',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A split `Hydrate` child that assigns a variable declared outside the boundary, such as `count++`.',
		replacement:
			'Keep the value in state, assign it in a function outside the boundary, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_DIRECT_HOOK',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A hook called directly in the children of a split `Hydrate` boundary.',
		replacement: 'Call the hook in a child component, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_SPLIT_STYLE',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A scoped `<style>` whose scope has blocks or styled elements on both sides of a split `Hydrate` boundary.',
		replacement:
			'Keep the whole style scope inside the boundary, move it entirely outside, extract a child component, or set `split={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_LITERAL',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An `independent` prop that is not the literal `true` or `false`. Standalone ownership is decided at build time.',
		replacement: 'Write `independent` or `independent={true}`, or `independent={false}`.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_SPREAD',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'An independent `Hydrate` boundary that also spreads props.',
		replacement: 'Author the boundary options directly instead of spreading them.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_SPLIT',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An independent `Hydrate` boundary with `split={false}`. Independent needs its own split client entry.',
		replacement: 'Remove `split={false}` or remove `independent`.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_WHEN',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An independent `Hydrate` boundary whose `when` trigger depends on its lexical parent, which never runs on the client to re-evaluate it.',
		replacement:
			'Use `load()`, `idle()`, `visible()`, `media()`, `interaction()`, or `never()`, or remove `independent`.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_STATIC_PARENT',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'An independent `Hydrate` boundary nested below a permanently static `Hydrate` owner.',
		replacement: 'Move the independent boundary out of the static owner, or remove `independent`.',
	},
	{
		code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An independent `Hydrate` boundary that captures a runtime value from its parent, which it cannot keep when it activates on its own.',
		replacement:
			'Pass serializable data, move the lifecycle into the widget, or use ordinary parent-first `Hydrate`.',
	},
	{
		code: 'OCTANE_HYDRATE_DISABLED_QUERY',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A request for the split module of a `Hydrate` boundary that has a literal `split={false}`, so it has no split module.',
		replacement: 'Remove `split={false}` from the boundary, or stop requesting its split module.',
	},
	{
		code: 'OCTANE_HYDRATE_INVALID_QUERY',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A module request with a malformed `Hydrate` resource query.',
		replacement:
			'Let the bundler plugin generate the request; do not write the `Hydrate` query by hand.',
	},
	{
		code: 'OCTANE_HYDRATE_QUERY_NOT_FOUND',
		section: 'hydration',
		severity: 'error',
		category: 'Bugs',
		detects: 'A module request for a `Hydrate` boundary path that does not exist in the module.',
		replacement:
			'Request a boundary that exists, or let the bundler plugin generate the request after the boundary changes.',
	},

	// Renderer boundaries
	{
		code: 'OCTANE_RENDERER_BOUNDARY_AMBIGUOUS_SPREAD',
		section: 'renderer-boundaries',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A renderer boundary whose region prop, such as `children`, cannot be located because a spread could also set it.',
		replacement: 'Declare the prop after the spread, or provide it as JSX children.',
	},
	{
		code: 'OCTANE_RENDERER_BOUNDARY_OWNER_MISMATCH',
		section: 'renderer-boundaries',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A renderer boundary declared for one owner renderer but used inside content that another renderer owns.',
		replacement:
			'Move the boundary into a region owned by its declared renderer, or use a boundary declared for the renderer that owns the content.',
	},
	{
		code: 'OCTANE_RENDERER_BOUNDARY_SERVER_UNSUPPORTED',
		section: 'renderer-boundaries',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A renderer boundary in a module compiled for the server whose client regions have no serialization or hydration support.',
		replacement:
			'Declare the boundary with `server: "omit-child"` over a client-only child renderer, or keep the module out of the server build.',
	},
	{
		code: 'OCTANE_RENDERER_BOUNDARY_SERVER_POLICY_MISMATCH',
		section: 'renderer-boundaries',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A boundary declared with `server: "omit-child"` whose child renderer is not `server: "client-only"`.',
		replacement: 'Make the child renderer `server: "client-only"`, or change the boundary policy.',
	},

	// Universal and Valdi renderers
	{
		code: 'OCTANE_RENDERER_VALIDATION',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'Source that the renderer rules reject: a forbidden static import or global, text or primitive text under a host that does not allow it, a tag or attribute the renderer does not allow, or a `module` block.',
		replacement:
			'Change the source to use what the renderer allows, or relax the renderer rule that rejects it.',
	},
	{
		code: 'OCTANE_RENDERER_SERVER_UNSUPPORTED',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A server or hydration compile of a module for a renderer that has no serialization or hydration capability, such as the Valdi writer.',
		replacement: 'Compile the module for the client only.',
	},
	{
		code: 'OCTANE_UNIVERSAL_UNSUPPORTED',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'Syntax the universal renderer compiler does not support: JSX in an unsupported position, a tag name or attribute form it cannot lower, a host spread, a non-named import from `octane`, or a runtime import with no universal implementation.',
		replacement:
			'Rewrite the template with the supported form the message names, such as explicit host props instead of a spread and named imports from `octane`.',
	},
	{
		code: 'OCTANE_UNIVERSAL_STYLE',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A scoped `<style>` that the renderer cannot take: a browser `<style>` element or stylesheet resource, or a renderer without the `scoped-styles` capability.',
		replacement:
			'Use a static raw CSS block, and give the renderer the `scoped-styles` capability and a `registerUniversalStyles` export.',
	},
	{
		code: 'OCTANE_UNIVERSAL_THEME_BOUNDARY',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects: 'A theme used across a renderer boundary without its CSS.',
		replacement:
			'Declare the theme inside the universal region, or in a module compiled for that renderer.',
	},
	{
		code: 'OCTANE_UNIVERSAL_SPECIALIZATION_MIX',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects: 'A top-level declaration that mixes specializations of different universal renderers.',
		replacement: 'Split the declaration so each part belongs to one renderer.',
	},
	{
		code: 'OCTANE_THREAD_FUNCTION',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A misplaced or invalid thread function: a thread directive that is not the first statement of a function body, in a method, getter, setter, or constructor, or without `universalRuntime.thread`; or a thread function that contains JSX, `new.target`, `arguments`, direct `eval`, a hook call, or another thread function.',
		replacement:
			'Place the directive first in a plain function or function-valued field, and keep the body to code that runs on that thread.',
	},
	{
		code: 'OCTANE_ACTIVITY_MODE',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An `Activity` in universal content whose `mode` is missing, spread, repeated, or not `"visible"` or `"hidden"`.',
		replacement: 'Declare `mode` once, as the literal `"visible"` or `"hidden"` or an expression.',
	},
	{
		code: 'OCTANE_VALDI_UNSUPPORTED',
		section: 'universal',
		severity: 'error',
		category: 'Bugs',
		detects: 'A feature the Valdi writer does not support yet.',
		replacement: 'Rewrite the code with a feature the Valdi writer supports, as the message names.',
	},

	// Server modules and client-only exports
	{
		code: 'OCTANE_SERVER_MODULE_DECLARATION',
		section: 'client-only',
		severity: 'error',
		category: 'Bugs',
		detects: 'A `module` block other than `module server` or `module worker`.',
		replacement: 'Use `module server` or `module worker`.',
	},
	{
		code: 'OCTANE_CLIENT_ONLY_EXPORT_ASSIGNMENT_UNSUPPORTED',
		section: 'client-only',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A TypeScript `export =` in a module that a client-only server stub must stand in for.',
		replacement: 'Use ESM default or named exports.',
	},
	{
		code: 'OCTANE_CLIENT_ONLY_EXPORT_STAR_UNSUPPORTED',
		section: 'client-only',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An `export *` in a module that a client-only server stub must stand in for. The stub cannot keep its exports without evaluating another module.',
		replacement: 'Replace it with explicit named re-exports.',
	},
	{
		code: 'OCTANE_CLIENT_ONLY_SOURCE_UNSUPPORTED',
		section: 'client-only',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A renderer rule that selects a file as `server: "client-only"` when the file is neither an Octane-compiled `.tsrx` module nor eligible raw `.tsx`.',
		replacement:
			'Narrow the renderer rule so it does not select the file, or move the code into an Octane-compiled `.tsrx` file.',
	},
	{
		code: 'OCTANE_CLIENT_ONLY_SERVER_USE',
		section: 'client-only',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A client-only export used by server code. At runtime, the server stub of that module throws this code when it is called.',
		replacement:
			'Use the export only in a boundary child region declared with `server: "omit-child"`.',
	},

	// Native signal reads
	{
		code: 'OCTANE_NATIVE_READ_TARGET',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'Native signal reads in code compiled for a renderer other than the DOM client and server.',
		replacement:
			'Keep native signal reads in DOM modules, and read signals explicitly in code for other renderers.',
	},
	{
		code: 'OCTANE_NATIVE_SIGNAL_IMPORT',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A native signal read during render in a module with no runtime import from `octane/signals`. A type-only import does not enable read tracking.',
		replacement: "Add `import 'octane/signals'` to the module.",
	},
	{
		code: 'OCTANE_NATIVE_SIGNAL_NAME',
		section: 'native-reads',
		severity: 'error',
		category: 'Maintainability',
		detects:
			'A native signal handle, or a function that exposes a handle or a live read, whose name does not end in `$`.',
		replacement: 'Rename it to end in `$`. Sampled values keep ordinary names.',
	},
	{
		code: 'OCTANE_NATIVE_MEMO_READ',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A live native signal read inside `useMemo` with an explicit dependency array, which does not track the read.',
		replacement:
			'Omit the array to track native reads, or sample the signal during render and pass that value in the array. Pass `null` to run on every render.',
		primitives: ['useMemo'],
	},
	{
		code: 'OCTANE_NATIVE_SIGNAL_HOOK',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects: 'A call to `useDerived$`, which does not exist.',
		replacement:
			'Create `derived$` on an explicitly owned `Scope` and pass the handle to the component.',
		primitives: ['derived$'],
	},
	{
		code: 'OCTANE_SIGNAL_ATTEMPT_READ',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A signal `.get()` after an `await` in a callback, through a helper the compiler cannot prove is bound to the current attempt.',
		replacement:
			'Pass the derived context `read` function to the helper explicitly, or move the `.get()` into the compiled callback.',
	},
	{
		code: 'OCTANE_SIGNAL_STYLE_OBJECT',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects: 'A signal handle passed as a whole `style` object when native reads are off.',
		replacement:
			'Bind fixed style properties, such as `style={{ color: color$ }}`, or use `.get()` for a one-way whole-style value.',
	},
	{
		code: 'OCTANE_NATIVE_PROJECTION_CONFLICT',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A native JSX signal projection whose fields overlap another writer of the same fields, or an unknown spread.',
		replacement: 'Remove the overlapping attribute or spread, or project each field once.',
	},
	{
		code: 'OCTANE_NATIVE_PROJECTION_READ',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A native JSX signal projection that uses a handle inside a callback, constructor, or tagged template.',
		replacement: 'Read the handle outside the callback, or call `.get()` explicitly.',
	},
	{
		code: 'OCTANE_NATIVE_ATTRIBUTE_SHORTHAND',
		section: 'native-reads',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A native JSX attribute shorthand on a descriptor-backed JSX value or a hoisted head element.',
		replacement:
			'Use an owned template element, or write the attribute with an explicit name and value.',
	},

	// TypeScript syntax
	{
		code: 'OCTANE_TS_ENUM_INITIALIZER_REQUIRED',
		section: 'typescript',
		severity: 'error',
		category: 'Bugs',
		detects:
			'An enum member with no initializer that follows a member that is not a constant number.',
		replacement: 'Give the member an explicit initializer.',
	},
	{
		code: 'OCTANE_TS_EXPORT_ASSIGNMENT_UNSUPPORTED',
		section: 'typescript',
		severity: 'error',
		category: 'Bugs',
		detects: 'An `export =` assignment, which cannot compile to an ES module.',
		replacement: 'Use `export default`.',
	},
	{
		code: 'OCTANE_TS_IMPORT_REQUIRE_UNSUPPORTED',
		section: 'typescript',
		severity: 'error',
		category: 'Bugs',
		detects: 'An `import x = require(…)` declaration, which cannot compile to an ES module.',
		replacement: 'Use an `import` declaration.',
	},
	{
		code: 'OCTANE_TS_NAMESPACE_EXPORT_UNSUPPORTED',
		section: 'typescript',
		severity: 'error',
		category: 'Bugs',
		detects: 'A namespace with an export list, a default export, or a destructured export.',
		replacement: 'Export each declaration itself, one name at a time.',
	},
	{
		code: 'OCTANE_TS_PARAMETER_PROPERTY_UNSUPPORTED',
		section: 'typescript',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A constructor parameter property that is not a plain identifier, or a derived class with parameter properties that does not call `super(…)` as a top-level constructor statement.',
		replacement:
			'Use a plain identifier, and call `super(…)` as a top-level statement of the constructor.',
	},

	// DOM bindings
	{
		code: 'OCTANE_DOM_BINDINGS',
		section: 'dom-bindings',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A DOM binding module or request that breaks the binding rules: an invalid binding export or shape query, a binding declaration after the output of its block, an unsupported `@try`, or a child component that is not a directly imported, named, pure binding view.',
		replacement:
			'Change the binding source to follow the rule the message names, or fix the binding request.',
	},

	// Tooling
	{
		code: 'OCTANE_PARSE_ERROR',
		section: 'tooling',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A file that `octane analyze` could not parse, reported at the position of the syntax error.',
		replacement: 'Fix the syntax error at the reported position.',
	},
	{
		code: 'OCTANE_COMPILE_ERROR',
		section: 'tooling',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A failure while compiling a file in `octane analyze` that carries no compiler code of its own and is not a parse error.',
		replacement: 'Read the message, which names the construct, and change it.',
	},
	{
		code: 'OCTANE_READ_ERROR',
		section: 'tooling',
		severity: 'error',
		category: 'Bugs',
		detects: 'A file that `octane analyze` could not read from disk.',
		replacement: 'Check that the file exists and that you can read it.',
	},
	{
		code: 'OCTANE_DEPRECATED_API',
		section: 'tooling',
		severity: 'warning',
		category: 'Maintainability',
		detects: 'A use of an API marked `@deprecated` in `octane` or an `@octanejs/*` package.',
		replacement: 'Use the replacement that the `@deprecated` tag text names.',
	},
];
