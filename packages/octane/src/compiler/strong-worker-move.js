// The "Move to module worker" action (#3479, Phase 4). The author runs it on
// a handler, effect, `useMemo` or render region that the movability analysis
// (strong-worker.js) finds a worker would help with. The region becomes an
// export of the file's `module worker` block, which takes the region's free
// values as parameters, and its place reads the export's result.
//
// It is not one of Strong's automatic fixes (strong-fixes.js), which change
// nothing but the replacement they name: a worker call is asynchronous, so the
// code after it runs later. The rewrite keeps what that would break:
//
// - A handler becomes async. It reads the event fields it still needs before
//   the call, and calls `preventDefault()` and `stopPropagation()` there too,
//   since neither has an effect once it awaits and `currentTarget` is null by
//   then. A call that a later event has replaced ignores its result, so
//   results that resolve out of order never land.
// - An effect runs the rest of its body after the call, aborts the call from
//   its cleanup, and ignores the result once aborted.
// - A `useMemo` callback, or a region of the render, reads the result with
//   `use()`. The compiler memoizes `use()` arguments, so a render with the
//   same arguments reuses the call.
//
// Edits are offsets into the authored source, as strong-fixes.js produces
// them, and the parser tree is only read.

import { importEdit } from './strong-fixes.js';
import {
	analyzeStrongWorker,
	awaits,
	children,
	EFFECT,
	FUNCTIONS,
	HANDLER,
	memberName,
	RENDER,
	TRANSPARENT,
	unwrap,
} from './strong-worker.js';

const STATEMENT = /(?:Statement|Declaration)$/;
// Calls that decide what the browser does with the event.
const DECISIONS = new Set(['preventDefault', 'stopPropagation', 'stopImmediatePropagation']);
const TARGETS = new Set(['currentTarget', 'target']);
// Globals whose value scrolling or resizing the page changes while a worker
// call runs. The objects that name the page, such as `document`, stay the same
// objects, and the clock reads after the work either way.
const ENVIRONMENT = new Set([
	'scrollX',
	'scrollY',
	'pageXOffset',
	'pageYOffset',
	'innerWidth',
	'innerHeight',
	'devicePixelRatio',
]);
// The global objects those values are also read from, as `window.scrollY`.
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self']);
// The event and target fields a region may read that are not numbers.
const EVENT_TYPES = new Map([
	...['altKey', 'checked', 'ctrlKey', 'isComposing', 'metaKey', 'repeat', 'shiftKey'].map(
		(field) => [field, 'boolean'],
	),
	...['code', 'inputType', 'key', 'pointerType', 'type', 'value'].map((field) => [field, 'string']),
	['data', 'string | null'],
]);

/**
 * The move for the handler, effect, `useMemo` callback or render region at
 * `offset`: Phase 2's verdict on it, with the edits that perform it where a
 * worker helps and the code allows it. Null when nothing there can move.
 *
 * @param {object} config
 * @param {any} config.ast The authored module.
 * @param {string} config.source
 * @param {any} config.analysis Shared lexical analysis from analyzeStrongHookBindings.
 * @param {Map<any, string>} config.callNames Canonical Octane names for authored calls.
 * @param {number} config.offset
 * @param {string} [config.name] The export's name, in place of a derived one.
 * @returns {{ message: string, edits?: { start: number, end: number, text: string }[] } | null}
 */
export function moveToWorker({ ast, source, analysis, callNames, offset, name }) {
	const worker = analyzeStrongWorker({ ast, analysis, callNames, searchBudget: Infinity });
	let found = null;
	let span = Infinity;
	let tied = [];
	for (const entry of worker.components) {
		for (const site of entry.sites) {
			// A render site is chosen by its declaration's head or its region, so
			// a position elsewhere in the component's markup moves nothing.
			const ranges =
				site.fn === entry.component
					? [[site.anchor.start, site.fn.body.start], ...(site.region ? [regionRange(site)] : [])]
					: [
							[site.fn.start, site.fn.end],
							[site.anchor.start, site.anchor.end],
						];
			for (const [start, end] of ranges) {
				if (offset < start || offset > end || end - start > span) continue;
				if (end - start < span) tied = [];
				if (!tied.some((item) => item.site === site)) tied.push({ site, entry });
				span = end - start;
				found = { site, entry };
			}
		}
	}
	// A site without a region has nothing to move, so it does not compete for
	// the position: a handler beside a slow one on the same element (the
	// warning names the element) still leaves one move to offer.
	const movable = tied.filter((item) => item.site.region !== null);
	if (movable.length > 1) {
		return {
			message: `The ${movable.map((item) => item.site.name).join(' and ')} share this position. Point inside the one to move: at its function, or its call for an effect.`,
		};
	}
	if (movable.length === 1) found = movable[0];
	if (found === null || found.site.region === null) return null;
	const { site } = found;
	if (!site.helps) return { message: site.text };
	const move = createMove(ast, source, callNames, worker, found, name);
	return typeof move === 'string'
		? { message: `${site.text} ${move}` }
		: { message: site.text, edits: move };
}

const regionRange = (site) => [site.region.nodes[0].start, site.region.nodes.at(-1).end];

// The edits that perform the move, or the reason the code does not allow it.
function createMove(ast, source, callNames, worker, { site, entry }, requested) {
	const { bindingOf, declarations, declaredFunction, resolve } = worker;
	const { kind, fn, region } = site;
	const { nodes, wholeBody, statement, braced, inputs, result } = region;
	const first = nodes[0];
	const last = nodes.at(-1);
	// A region that is one expression: the call goes before its statement.
	const expression = !STATEMENT.test(first.type);
	const memo = kind === RENDER && site.name !== null;
	const block = fn.body.type === 'BlockStatement' || fn.body.type === 'JSXCodeBlock';
	const unit = /\n([ \t]+)\S/.exec(source)?.[1].replace(/^\t.*/, '\t') ?? '\t';
	const { parents, uses, names, quasis } = indexModule(ast, bindingOf, declarations);
	const usesOf = (binding) => uses.get(binding) ?? [];
	// Where the code that runs after the call starts.
	const cut = expression ? statement.start : first.start;

	if (site.reference && usesOf(bindingOf(site.reference)).length > 1)
		return `\`${site.reference.name}\` is used elsewhere too, and moving its work would make each use wait for the worker.`;
	if (memo && !wholeBody)
		return 'Only a `useMemo` callback that moves whole can become a `use()` call. Move the rest of the callback out of it first.';

	// An effect runs the body statement holding the region, and what follows,
	// after the call.
	let top = null;
	if (kind === EFFECT) {
		const effect = callNames.get(site.anchor);
		if (effect !== 'useEffect')
			return `\`${effect}\` finishes before the browser paints, and a worker call resolves after that. Move the work into a \`useEffect\` first.`;
		top = block ? fn.body.body.find((node) => node.start <= cut && cut < node.end) : null;
		if (top == null || returnsFrom(fn.body, top.start))
			return 'The effect returns its cleanup after this code, so it would return it only once the worker call resolves. Return the cleanup before it.';
	}

	// A handler reads its event before the call: a member read rooted at it.
	const event = kind === HANDLER && fn.params[0]?.type === 'Identifier' ? fn.params[0] : null;
	const eventBinding = event && resolve(fn.body, event.name);
	const isEventRead = (node) => {
		let root = node;
		while (root.type === 'MemberExpression') root = root.object;
		return eventBinding !== null && root.type === 'Identifier' && bindingOf(root) === eventBinding;
	};

	// A region inside a statement: what the statement evaluates before it
	// would wait for the call, so it may only name values the call cannot
	// change: the function's own names, which nothing else runs while it
	// waits, a name nothing assigns, or an event read taken before the call.
	if (expression) {
		const settled = (node) => {
			if (node.type !== 'Identifier') return isEventRead(node);
			const binding = bindingOf(node);
			if (binding === null && ENVIRONMENT.has(node.name)) return false;
			const at = binding ? declarations.get(binding)?.pos : undefined;
			if (at !== undefined && at >= fn.start && at < fn.end) return true;
			return !usesOf(binding).some((use) => isWrite(use, parents.get(use)));
		};
		const before = earlier(statement, first, last, settled);
		if (before)
			return `Line ${before.loc.start.line} evaluates \`${source.slice(before.start, before.end)}\` before this code, so it would then wait for the worker call. Give it a statement of its own first.`;
	}

	// The region's declarations that the code after it reads.
	const outputs = [];
	const outputBindings = [];
	let reassigned = false;
	if (!expression) {
		for (const node of nodes) {
			// A declared name resolves from its declarator's scope.
			const ids = [];
			if (node.type === 'VariableDeclaration')
				for (const decl of node.declarations) patternIds(decl.id, ids, decl);
			else if (node.type === 'FunctionDeclaration' && node.id) ids.push([node.id, node]);
			for (const [id, at] of ids) {
				const binding = resolve(at, id.name);
				const after = usesOf(binding).filter((use) => use.start >= last.end);
				if (after.length === 0) continue;
				if (declaredFunction(binding) !== null)
					return `\`${id.name}\` is a function, which a worker cannot send back.`;
				outputs.push(id.name);
				outputBindings.push(binding);
				reassigned ||= after.some((use) => isWrite(use, parents.get(use)));
			}
		}
	}

	// A handler's statements after the region, in the order they run. Those
	// that use its result, directly or through a name one of them sets, wait
	// for the call. Those that do not, written right after the region, run
	// before it waits, so every event runs them, in order.
	const valued = expression && (block || statement !== first);
	const after = [];
	const dependent = new Set();
	const early = [];
	// The early statement that can leave the handler, which stops the early ones.
	let exit = null;
	if (kind === HANDLER) {
		if (valued) after.push(statement);
		for (let node = expression ? statement : last; node !== fn.body;) {
			const parent = parents.get(node);
			const list = statementList(parent);
			if (list) after.push(...list.slice(list.indexOf(node) + 1));
			node = parent;
		}
		const tainted = new Set(outputBindings);
		for (const node of after) {
			const inside = (at) => at >= node.start && at < node.end;
			const reads = (binding) => usesOf(binding).some((use) => inside(use.start));
			if (!(valued && node === statement) && ![...tainted].some(reads)) continue;
			dependent.add(node);
			for (const [binding, info] of declarations) if (inside(info.pos)) tainted.add(binding);
			for (const [binding, list] of uses)
				if (list.some((use) => inside(use.start) && isWrite(use, parents.get(use))))
					tainted.add(binding);
		}
		const siblings = braced ? statementList(parents.get(expression ? statement : last)) : null;
		// Code that leaves the handler by any way but a bare `return` stays where
		// it is: the call would go unawaited, outside a `try` that held the code.
		// A bare `return` awaits the call first.
		for (const node of after) {
			if (dependent.has(node) || !siblings?.includes(node)) break;
			if (leaves(node)) {
				exit = node;
				break;
			}
			early.push(node);
		}
	}
	const runsEarly = (use) => early.some((node) => use.start >= node.start && use.end <= node.end);

	// The statements that wait for the call read what they read once it
	// resolves, so they may not read what can change in the meantime. Code
	// after an `await` the handler already had, as a statement of its own at
	// the top, runs late already.
	if (kind === HANDLER) {
		const waiting = block
			? fn.body.body.find(
					(node) =>
						(node.type === 'ExpressionStatement' &&
							unwrap(node.expression).type === 'AwaitExpression') ||
						(node.type === 'VariableDeclaration' &&
							node.declarations.some(
								(decl) => decl.init && unwrap(decl.init).type === 'AwaitExpression',
							)),
				)
			: undefined;
		const late = waiting === undefined ? Infinity : waiting.end;
		const own = (binding) => {
			const at = binding ? declarations.get(binding)?.pos : undefined;
			return at !== undefined && at >= fn.start && at < fn.end;
		};
		// Whether `node` is assigned to, directly or inside a pattern.
		const assigned = (node) => {
			let at = node;
			let up = parents.get(at);
			while (
				up &&
				(up.type === 'ArrayPattern' ||
					up.type === 'ObjectPattern' ||
					up.type === 'RestElement' ||
					(up.type === 'AssignmentPattern' && up.left === at) ||
					(up.type === 'Property' && up.value === at && parents.get(up)?.type === 'ObjectPattern'))
			) {
				at = up;
				up = parents.get(at);
			}
			return (
				isWrite(at, up) ||
				((up?.type === 'ForOfStatement' || up?.type === 'ForInStatement') && up.left === at)
			);
		};
		// Whether `object` is a read of something that cannot change while the
		// call runs: the component's props, or an object literal the handler
		// declares, each named as a whole and never reassigned.
		const settledObject = (object) => {
			const binding = object?.type === 'Identifier' ? bindingOf(object) : undefined;
			const info = binding ? declarations.get(binding) : undefined;
			return (
				info !== undefined &&
				info.path === undefined &&
				!binding.reassigned &&
				((info.kind === 'param' && info.fn === entry.component) ||
					(info.kind === 'var' && own(binding) && info.init?.type === 'ObjectExpression'))
			);
		};
		// Whether what a destructuring reads `current` from is settled. A `for…of`
		// header reads it from each item, settled when the items are object
		// literals; a `for…in` header destructures a key, which has none.
		const settledSource = (node) => {
			if (node.type === 'AssignmentExpression') return settledObject(unwrap(node.right));
			if (node.init != null) return settledObject(unwrap(node.init));
			const head = parents.get(parents.get(node));
			return head?.type !== 'ForOfStatement' || settledItems(head.right);
		};
		const settledItems = (right) => {
			const items = unwrap(right);
			return (
				items.type === 'ArrayExpression' &&
				items.elements.every((item) => item !== null && unwrap(item).type === 'ObjectExpression')
			);
		};
		// Whether `object` is a global object, named so or held in a name
		// declared with one and never reassigned.
		const globalObject = (object, depth = 0) => {
			if (object?.type !== 'Identifier' || depth > 8) return false;
			const binding = bindingOf(object);
			if (binding === null) return GLOBAL_OBJECTS.has(object.name);
			const info = binding ? declarations.get(binding) : undefined;
			return (
				info?.kind === 'var' &&
				info.path === undefined &&
				!binding.reassigned &&
				globalObject(info.init, depth + 1)
			);
		};
		// The first node in `node` that reads a value another event can change:
		// a ref's `current`, a name something assigns, the scroll position or
		// the viewport. A function it holds is read only if the code calls it here, as
		// an argument or on the spot; one it stores is not.
		const changing = (node) => {
			const parent = parents.get(node);
			const stored =
				parent?.type === 'AssignmentExpression' && parent.left === node && parent.operator === '=';
			if (FUNCTIONS.has(node.type)) {
				let held = node;
				let holder = parent;
				// Through a cast, or a choice between functions. A function an `&&`
				// or a conditional only tests is never what it passes on.
				while (
					holder &&
					(TRANSPARENT.has(holder.type) ||
						(holder.type === 'LogicalExpression' &&
							(holder.operator !== '&&' || holder.right === held)) ||
						(holder.type === 'ConditionalExpression' && holder.test !== held))
				) {
					held = holder;
					holder = parents.get(holder);
				}
				// `fn.call(…)` and `fn.apply(…)` call it on the spot too.
				const via =
					holder?.type === 'MemberExpression' &&
					holder.object === held &&
					(memberName(holder) === 'call' || memberName(holder) === 'apply')
						? parents.get(holder)
						: null;
				const called =
					(via?.type === 'CallExpression' && via.callee === holder) ||
					((holder?.type === 'CallExpression' || holder?.type === 'NewExpression') &&
						(holder.callee === held || holder.arguments.includes(held)));
				if (!called) return null;
				// The names a parameter declares are not reads, unless it takes a
				// `current` out of its argument; its defaults are.
				const param = node.params.find((param) => destructuresCurrent(param, () => false));
				if (param) return param;
				for (const child of [...node.params.flatMap(defaults), node.body]) {
					const found = changing(child);
					if (found) return found;
				}
				return null;
			}
			if (node.type === 'MemberExpression') {
				const property = propertyName(node);
				const object = unwrap(node.object);
				if (property === 'current' && !stored && !settledObject(object)) return node;
				if (ENVIRONMENT.has(property) && globalObject(object)) return node;
			} else if (
				node.type === 'ForOfStatement' &&
				node.left.type !== 'VariableDeclaration' &&
				destructuresCurrent(node.left, () => settledItems(node.right))
			) {
				return node.left;
			} else if (
				(node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression') &&
				destructuresCurrent(node.type === 'VariableDeclarator' ? node.id : node.left, () =>
					settledSource(node),
				)
			) {
				return node;
			} else if (
				node.type === 'Identifier' &&
				isReference(parent, keyOf(parent, node)) &&
				!stored
			) {
				const binding = bindingOf(node);
				if (binding === null || binding === undefined) {
					if (ENVIRONMENT.has(node.name)) return node;
				} else if (
					!own(binding) &&
					declarations.get(binding)?.kind !== 'import' &&
					usesOf(binding).some(assigned)
				)
					return node;
			}
			for (const child of children(node)) {
				const found = changing(child);
				if (found) return found;
			}
			return null;
		};
		for (const node of after) {
			if (!dependent.has(node) || node.start >= late) continue;
			const read = changing(node);
			if (read && read.start >= last.end)
				return `Line ${read.loc.start.line} reads \`${source.slice(read.start, read.end)}\` after the call, so it would read it once the worker call resolves, not when the event happened, and it may have changed by then. Read it into a \`const\` above this code first.`;
		}
	}

	// The handler's later reads of its event move before the call.
	const hoisted = [];
	const captured = new Map();
	const eventEdits = [];
	if (event !== null) {
		// The browser is done with the event once the handler first suspends,
		// so later uses stay where they are. A statement that suspends only at
		// its end, `await f(…)` or `const x = await f(…)`, reads all it passes
		// first; any other, such as an `if` that awaits or an `await` inside
		// what is awaited, keeps all of its uses.
		const suspends = block ? fn.body.body.find(awaits) : undefined;
		const only =
			suspends?.type === 'VariableDeclaration' && suspends.declarations.length === 1
				? suspends.declarations[0]
				: null;
		const awaited =
			suspends?.type === 'ExpressionStatement'
				? unwrap(suspends.expression)
				: only?.id.type === 'Identifier' && only.init
					? unwrap(only.init)
					: null;
		const late =
			suspends === undefined
				? Infinity
				: awaited?.type === 'AwaitExpression' && !awaits(awaited.argument)
					? suspends.end
					: suspends.start;
		const atTop = block && fn.body.body.includes(statement);
		for (const use of usesOf(eventBinding)) {
			if (
				use.start < cut ||
				use.start >= late ||
				(use.start >= first.start && use.end <= last.end) ||
				runsEarly(use)
			)
				continue;
			const member = parents.get(use);
			if (member?.type !== 'MemberExpression' || member.object !== use || member.computed)
				return `The handler passes \`${event.name}\` on after this code, which would then run once the worker call resolves, after the browser has finished with the event. Read what it needs from the event first.`;
			const property = member.property.name;
			const call = parents.get(member);
			if (call?.type !== 'CallExpression' || call.callee !== member) {
				// A field of the target is read now too, as the handler would have
				// read it: by the time the call resolves, an input may hold more.
				const field =
					TARGETS.has(property) &&
					call?.type === 'MemberExpression' &&
					!call.computed &&
					call.object === member &&
					!isWrite(call, parents.get(call)) &&
					parents.get(call)?.callee !== call
						? call
						: member;
				const text = source.slice(field.start, field.end);
				if (!captured.has(text)) captured.set(text, unique(names, field.property.name));
				eventEdits.push({ start: field.start, end: field.end, text: captured.get(text) });
				continue;
			}
			const node = parents.get(call);
			if (
				!DECISIONS.has(property) ||
				!atTop ||
				node?.type !== 'ExpressionStatement' ||
				parents.get(node) !== fn.body
			)
				return `\`${event.name}.${property}()\` at line ${call.loc.start.line} runs after this code, which would then run once the worker call resolves, after the browser has finished with the event. Decide it before this code.`;
			hoisted.push(node);
		}
	}

	// The code that moves: the region, and the helpers, constants and
	// imports it carries.
	const carried = carriedDeclarations(result.carried, worker, parents, uses, ast, callNames);
	const moved = [regionRange(site), ...carried.map((item) => [item.node.start, item.node.end])];

	// Each read of an input becomes the export's parameter, named as the
	// warning names it, apart from the names the moved code uses.
	const reads = [];
	inputs.forEach((input, index) => {
		for (const node of input.entry.nodes) {
			if (input.binding === null || input.field !== null) {
				if (input.field === null || memberName(node) === input.field) reads.push({ index, node });
			} else {
				const id = node.type === 'MemberExpression' ? unwrap(node.object) : node;
				const parent = parents.get(id);
				reads.push({ index, node: id, shorthand: parent?.type === 'Property' && parent.shorthand });
			}
		}
	});
	const taken = new Set();
	const skipped = new Set(reads.map((read) => read.node));
	for (const [start, end] of moved) collectNames(ast, start, end, skipped, taken);
	const params = [];
	for (const input of inputs) {
		let param = input.name;
		for (let n = 2; params.includes(param) || taken.has(param); n++) param = `${input.name}${n}`;
		params.push(param);
	}
	const rewrites = [];
	for (const { index, node, shorthand } of reads) {
		const param = params[index];
		if (shorthand)
			rewrites.push({ start: node.start, end: node.end, text: `${node.name}: ${param}` });
		else if (node.type !== 'Identifier' || node.name !== param)
			rewrites.push({ start: node.start, end: node.end, text: param });
	}

	let name = requested;
	if (name !== undefined) {
		if (!IDENTIFIER.test(name) || RESERVED.has(name))
			return `\`${name}\` is not a name a function can have.`;
		// The move imports `use` or `useRef` onto the page for its call, and
		// `WorkerCallContext` into the block for an effect.
		const imported = kind === HANDLER ? 'useRef' : kind === RENDER ? 'use' : 'WorkerCallContext';
		if (name === imported || names.has(name))
			return `\`${name}\` is not a name the module leaves free.`;
		names.add(name);
	} else {
		const declarator = memo ? parents.get(site.anchor) : null;
		const base =
			declarator?.type === 'VariableDeclarator' && declarator.id.type === 'Identifier'
				? `compute${capitalize(declarator.id.name)}`
				: outputs.length === 1
					? `compute${capitalize(outputs[0])}`
					: `${componentName(entry.component, parents).replace(/^./, (c) => c.toLowerCase())}${
							kind === HANDLER
								? (/`on(\w+)`/.exec(site.name)?.[1] ?? 'Event')
								: kind === EFFECT
									? 'Effect'
									: 'Render'
						}`;
		name = unique(names, base);
	}

	// The block: the module's `module worker`, or a new one after its imports.
	const workerBlock = ast.body.find(
		(node) =>
			node.type === 'TSModuleDeclaration' &&
			node.kind === 'module' &&
			node.declare !== true &&
			node.id?.name === 'worker',
	);
	const blockBody = workerBlock?.body.body ?? [];
	const blockIndent = blockBody.length > 0 ? indentAt(source, blockBody[0].start) : unit;
	const bodyIndent = blockIndent + unit;
	// Moved code, with its reads renamed and its lines indented to `to`.
	const excerpt = (node, to) =>
		splice(source, node.start, node.end, [
			...rewrites.filter((edit) => edit.start >= node.start && edit.end <= node.end),
			...indentEdits(source, node.start, node.end, indentAt(source, node.start), to, quasis),
		]);

	const blockImports = [];
	const blockItems = [];
	const prelude = [];
	for (const item of carried) {
		let text;
		if (item.kind === 'import') {
			const { specifier, declaration } = item;
			const from = source.slice(declaration.source.start, declaration.source.end);
			text =
				specifier.type === 'ImportDefaultSpecifier'
					? `import ${specifier.local.name} from ${from};`
					: specifier.type === 'ImportNamespaceSpecifier'
						? `import * as ${specifier.local.name} from ${from};`
						: `import { ${source.slice(specifier.start, specifier.end)} } from ${from};`;
		} else {
			// A helper declared in the component reads its values, so it moves
			// into the export; one declared in the module moves into the block.
			const local = item.binding.scope.kind !== 'module';
			const indent = local ? bodyIndent : blockIndent;
			text =
				item.callback !== null
					? `const ${item.binding.name} = ${excerpt(item.callback, indent)};`
					: item.node.type === 'FunctionDeclaration'
						? excerpt(item.node, indent)
						: `${item.statement.kind} ${excerpt(item.node, indent)};`;
			if (local) {
				prelude.push(text);
				continue;
			}
		}
		const existing = blockBody.find((node) => declares(node, item.binding.name));
		if (existing !== undefined) {
			if (source.slice(existing.start, existing.end) === text) continue;
			return `The \`module worker\` block already declares \`${item.binding.name}\`.`;
		}
		(item.kind === 'import' ? blockImports : blockItems).push(text);
	}

	// An effect passes its abort signal to the export, which takes it as its
	// `WorkerCallContext`.
	const controller = kind === EFFECT ? unique(names, 'controller') : null;
	const signature = params.map((param, index) => {
		const type = paramType(inputs[index], declarations, callNames, source);
		return type ? `${param}: ${type}` : param;
	});
	if (controller !== null) {
		let type = contextType(blockBody);
		if (type === null) {
			type = 'WorkerCallContext';
			if (names.has(type)) return 'The module already names `WorkerCallContext`.';
			blockImports.push("import type { WorkerCallContext } from 'octane/worker';");
		}
		let context = 'context';
		for (let n = 2; params.includes(context) || taken.has(context); n++) context = `context${n}`;
		signature.push(`${context}: ${type}`);
	}

	const lines = [...prelude];
	if (expression) lines.push(`return ${excerpt(first, bodyIndent)};`);
	else {
		lines.push(excerpt({ start: first.start, end: last.end }, bodyIndent));
		if (outputs.length === 1) lines.push(`return ${outputs[0]};`);
		else if (outputs.length > 1) lines.push(`return { ${outputs.join(', ')} };`);
	}
	blockItems.push(
		`export function ${name}(${signature.join(', ')}) {\n${lines
			.map((line) => bodyIndent + line)
			.join('\n')}\n${blockIndent}}`,
	);

	// The call site.
	const edits = [];
	const pageLines = [];
	// Import specifiers to drop, by declaration.
	const specifiers = new Map();
	const drop = (specifier) => {
		const declaration = parents.get(specifier);
		specifiers.set(declaration, [...(specifiers.get(declaration) ?? []), specifier]);
	};
	const addImport = (imported, request) => {
		const edit = importEdit(ast, imported, request);
		if (edit === undefined) pageLines.push(`import { ${imported} } from '${request}';`);
		else if (edit !== null) edits.push(edit);
	};
	// Octane's `use` or `useRef`, unless the call site's scope names another.
	// It takes the place of a `replacing` import nothing else reads.
	const hook = (hookName, replacing = null) => {
		const binding = resolve(fn, hookName);
		const info = binding && declarations.get(binding);
		if (binding && !(info?.kind === 'import' && info.source === 'octane'))
			return `\`${hookName}\` names something other than Octane's hook here.`;
		if (replacing === null) addImport(hookName, 'octane');
		else if (binding) drop(replacing);
		else edits.push({ start: replacing.start, end: replacing.end, text: hookName });
		return null;
	};
	addImport(name, 'worker');
	const args = inputs.map((input) => input.text);
	if (controller !== null) args.push(`{ signal: ${controller}.signal }`);
	const call = `${name}(${args.join(', ')})`;

	if (memo) {
		const callee = site.anchor.callee;
		const memoBinding = callee.type === 'Identifier' ? bindingOf(callee) : null;
		const problem = hook(
			'use',
			memoBinding && usesOf(memoBinding).length === 1
				? (importSpecifier(ast, declarations.get(memoBinding)) ?? null)
				: null,
		);
		if (problem) return problem;
		edits.push({ start: site.anchor.start, end: site.anchor.end, text: `use(${call})` });
		if (site.reference) {
			const declared = declaredStatement(bindingOf(site.reference), declarations, parents);
			if (declared) edits.push(removal(source, declared));
		}
	} else {
		// The region's value is bound before its statement, unless the region
		// is an arrow's whole expression body.
		const value = valued ? unique(names, 'value') : null;
		const declare = value
			? `const ${value} = `
			: outputs.length === 0
				? ''
				: `${reassigned ? 'let' : 'const'} ${outputs.length === 1 ? outputs[0] : `{ ${outputs.join(', ')} }`} = `;
		const callLines = [];
		if (kind === RENDER) {
			const problem = hook('use');
			if (problem) return problem;
			callLines.push(`${declare}use(${call});`);
		} else if (kind === HANDLER) {
			for (const node of hoisted) {
				callLines.push(source.slice(node.start, node.end));
				edits.push(removal(source, node));
			}
			for (const [read, local] of captured) callLines.push(`const ${local} = ${read};`);
			// The rest waits for the call, and only the latest call's result lands:
			// a call a later event has replaced skips it.
			const rest = after.filter((node) => !early.includes(node) && !hoisted.includes(node));
			const waits = rest.find((node) => !dependent.has(node));
			if (exit !== null)
				return `Line ${exit.loc.start.line} can leave the handler before the call is awaited, so the handler would not see the call fail. Move it above this code first.`;
			if (waits) {
				const using = rest.find((node) => dependent.has(node) && node.start < waits.start);
				return using
					? `Line ${waits.loc.start.line} does not use the worker's result, but follows line ${using.loc.start.line}, which does, so a call that a later event replaces would skip it. Move it above line ${using.loc.start.line} first.`
					: `Line ${waits.loc.start.line} does not use the worker's result, but would wait for it. Move it above this code first.`;
			}
			let count = null;
			let check = null;
			if (rest.length > 0) {
				const component = entry.component;
				if (!Array.isArray(component.body.body))
					return 'The component has no block body to keep track of the latest call in. Give it one first.';
				if (fn.start < component.start || fn.end > component.end)
					return `The handler is declared outside \`${componentName(component, parents)}\`, which keeps track of its latest call. Declare it in the component first.`;
				const problem = hook('useRef');
				if (problem) return problem;
				const ref = unique(names, `${name}Call`);
				const latest = unique(names, 'call');
				// A template body without setup statements holds only its output.
				const head = component.body.body[0] ?? component.body.render;
				edits.push({
					start: head.start,
					end: head.start,
					text: `const ${ref} = useRef(0);\n${indentAt(source, head.start)}`,
				});
				count = `const ${latest} = ++${ref}.current;`;
				check = `if (${latest} !== ${ref}.current) return;`;
			}
			const pending = early.length > 0 ? unique(names, 'pending') : null;
			if (pending) {
				callLines.push(`const ${pending} = ${call};`);
				for (const node of early) {
					const returns = bareReturns(node).map((item) => ({
						start: item.start,
						end: item.end,
						text: `return await ${pending};`,
					}));
					callLines.push(splice(source, node.start, node.end, returns));
					edits.push(removal(source, node));
				}
			}
			// The call counts once the early code has run, so the latest call is
			// the one whose later code the handler ran last before the move,
			// even when early code awaits, and an event that returns early
			// replaces no earlier call.
			if (count) callLines.push(count);
			callLines.push(`${declare}await ${pending ?? call};`);
			if (check) callLines.push(check);
			if (!fn.async) edits.push({ start: fn.start, end: fn.start, text: 'async ' });
		} else {
			callLines.push(`${declare}await ${call};`, `if (${controller}.signal.aborted) return;`);
		}
		edits.push(...eventEdits);

		// An effect's statements move into an async function, one level in.
		const extra = kind === EFFECT ? unit : '';
		const anchor = expression ? statement : first;
		const end = expression ? statement.end : last.end;
		const indent = indentAt(source, anchor.start) + extra;
		if (expression) edits.push({ start: first.start, end: first.end, text: value ?? '' });
		if (braced) {
			const text = callLines.join(`\n${indent}`);
			if (expression)
				edits.push({ start: statement.start, end: statement.start, text: `${text}\n${indent}` });
			else edits.push({ start: first.start, end: last.end, text });
		} else {
			// A statement in an unbraced branch, or an arrow's expression body,
			// becomes a block holding the call and what follows it.
			const inner = indent + unit;
			fold(
				source,
				edits,
				anchor.start,
				end,
				(text) => {
					const rest =
						value === null ? '' : `\n${inner}${text}${STATEMENT.test(statement.type) ? '' : ';'}`;
					return `{\n${inner}${callLines.join(`\n${inner}`)}${rest}\n${indent}}`;
				},
				indentEdits(source, anchor.start, end, indentAt(source, anchor.start), inner, quasis),
			);
		}
		if (kind === EFFECT) {
			// The abort's rejection is expected. Any other failure stays a
			// rejection, which is how the platform reports an async error: no
			// boundary can catch it once the effect has returned, and
			// `reportError` is missing where components are tested (jsdom).
			const bodyEnd = fn.body.body.at(-1).end;
			const outer = indentAt(source, top.start);
			fold(
				source,
				edits,
				top.start,
				bodyEnd,
				(text) =>
					`const ${controller} = new AbortController();\n${outer}(async () => {\n${outer}${unit}${text}\n${outer}})().catch((error) => {\n${outer}${unit}if (!${controller}.signal.aborted) throw error;\n${outer}});\n${outer}return () => ${controller}.abort();`,
				indentEdits(source, top.start, bodyEnd, '', unit, quasis),
			);
		}
	}

	// Originals that nothing left on the page reads.
	const removable = new Set(carried.filter((item) => item.removable));
	for (let changed = true; changed;) {
		changed = false;
		const kept = [
			regionRange(site),
			...[...removable].map((item) => [item.node.start, item.node.end]),
		];
		for (const item of removable) {
			if (
				usesOf(item.binding).some(
					(use) => !kept.some(([start, end]) => use.start >= start && use.end <= end),
				)
			) {
				removable.delete(item);
				changed = true;
			}
		}
	}
	for (const item of removable) {
		if (item.kind !== 'import') edits.push(removal(source, item.statement));
		else drop(item.specifier);
	}
	const removed = new Set();
	for (const [declaration, dropped] of specifiers) {
		const named = declaration.specifiers.filter(
			(specifier) => specifier.type === 'ImportSpecifier',
		);
		const kept = named.filter((specifier) => !dropped.includes(specifier));
		if (dropped.length === declaration.specifiers.length) {
			edits.push(removal(source, declaration));
			removed.add(declaration);
		} else if (kept.length > 0 && kept.length < named.length)
			edits.push({
				start: named[0].start,
				end: named.at(-1).end,
				text: kept.map((specifier) => source.slice(specifier.start, specifier.end)).join(', '),
			});
	}

	// The block's new code, and the page's new imports.
	const items = blockItems.map((text) => blockIndent + text);
	if (workerBlock) {
		const opening = workerBlock.body.start + 1;
		if (blockImports.length > 0) {
			const last = blockBody.filter((node) => node.type === 'ImportDeclaration').at(-1);
			const text = blockImports.map((text) => `\n${blockIndent}${text}`).join('');
			// The first imports are set apart from the code after them.
			edits.push({
				start: last?.end ?? opening,
				end: last?.end ?? opening,
				text: last ? text : `${text}\n`,
			});
		}
		const at = blockBody.at(-1)?.end ?? opening;
		edits.push({
			start: at,
			end: at,
			text:
				blockBody.length > 0
					? `\n\n${items.join('\n\n')}`
					: `\n${items.join('\n\n')}\n${indentAt(source, workerBlock.start)}`,
		});
	} else {
		const imports = blockImports.map((text) => blockIndent + text).join('\n');
		pageLines.push(
			'',
			`module worker {\n${[...(imports ? [imports] : []), ...items].join('\n\n')}\n}`,
		);
	}
	if (pageLines.length > 0) {
		const at = pageImportsEnd(ast, removed);
		const text = pageLines.join('\n');
		edits.push(
			at === 0
				? { start: 0, end: 0, text: `${text}\n\n` }
				: { start: at, end: at, text: `\n${text}` },
		);
	}
	// New lines follow the file's line ending, so a CRLF file stays CRLF.
	if (source.indexOf('\r\n') !== -1 && source.indexOf('\r\n') === source.indexOf('\n') - 1) {
		for (const edit of edits) edit.text = edit.text.replace(/(?<!\r)\n/g, '\r\n');
	}
	return normalize(edits);
}

// ASCII only: the worker proxy module cannot export any other name.
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// Words an export cannot be named: keywords, the strict-mode and module
// reserved words, and the global values a module declaration would shadow.
const RESERVED = new Set(
	(
		'break case catch class const continue debugger default delete do else enum export extends ' +
		'false finally for function if import in instanceof new null return super switch this throw ' +
		'true try typeof var void while with yield let static implements interface package private ' +
		'protected public await eval arguments undefined NaN Infinity'
	).split(' '),
);

const capitalize = (name) => name[0].toUpperCase() + name.slice(1);

function lineStart(source, pos) {
	return source.lastIndexOf('\n', pos - 1) + 1;
}

function indentAt(source, pos) {
	return /^[ \t]*/.exec(source.slice(lineStart(source, pos)))[0];
}

function unique(names, base) {
	let name = base;
	for (let n = 2; names.has(name); n++) name = `${base}${n}`;
	names.add(name);
	return name;
}

/**
 * One walk of the module: each node's parent, the reads of each binding
 * (excluding its declaration), every identifier name, and the template
 * literal text whose lines keep their indentation.
 */
function indexModule(ast, bindingOf, declarations) {
	const parents = new Map();
	const uses = new Map();
	const names = new Set();
	const quasis = [];
	(function walk(node, parent, key) {
		parents.set(node, parent);
		// Type syntax names no values.
		if (node.type.startsWith('TS') && !TS_VALUES.has(node.type)) return;
		if (node.type === 'TemplateElement') quasis.push([node.start, node.end]);
		else if (node.type === 'JSXIdentifier' && parent.type !== 'JSXAttribute') names.add(node.name);
		else if (node.type === 'Identifier' && key === 'local' && IMPORTS.has(parent.type))
			names.add(node.name);
		else if (node.type === 'Identifier' && isReference(parent, key)) {
			names.add(node.name);
			const binding = bindingOf(node);
			if (binding && declarations.get(binding)?.pos !== node.start) {
				const list = uses.get(binding);
				if (list === undefined) uses.set(binding, [node]);
				else list.push(node);
			}
		}
		for (const childKey in node) {
			const value = node[childKey];
			if (Array.isArray(value)) {
				for (const item of value)
					if (item && typeof item.type === 'string' && isWalked(childKey))
						walk(item, node, childKey);
			} else if (value && typeof value.type === 'string' && isWalked(childKey))
				walk(value, node, childKey);
		}
	})(ast, null, null);
	return { parents, uses, names, quasis };
}

const IMPORTS = new Set(['ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier']);
const TS_VALUES = new Set([
	'TSAsExpression',
	'TSInstantiationExpression',
	'TSModuleBlock',
	'TSModuleDeclaration',
	'TSNonNullExpression',
	'TSParameterProperty',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);
const UNWALKED = new Set([
	'loc',
	'range',
	'metadata',
	'comments',
	'typeAnnotation',
	'returnType',
	'typeParameters',
	'typeArguments',
]);
const isWalked = (key) => !UNWALKED.has(key);

// The property of `parent` that holds `node`.
function keyOf(parent, node) {
	for (const key in parent) {
		const value = parent[key];
		if (value === node || (Array.isArray(value) && value.includes(node))) return key;
	}
	return null;
}

function isReference(parent, key) {
	switch (parent?.type) {
		case 'MemberExpression':
			return key === 'object' || parent.computed === true;
		case 'Property':
		case 'MethodDefinition':
		case 'PropertyDefinition':
			return key !== 'key' || parent.computed === true;
		case 'ImportSpecifier':
		case 'ImportDefaultSpecifier':
		case 'ImportNamespaceSpecifier':
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
			return false;
		case 'ExportSpecifier':
			return key === 'local';
		default:
			return parent != null;
	}
}

// The identifiers a pattern declares, each with `at`.
function patternIds(pattern, into, at) {
	pattern = unwrap(pattern);
	if (pattern?.type === 'Identifier') into.push([pattern, at]);
	else if (pattern?.type === 'AssignmentPattern') patternIds(pattern.left, into, at);
	else if (pattern?.type === 'RestElement') patternIds(pattern.argument, into, at);
	else if (pattern?.type === 'ArrayPattern')
		for (const item of pattern.elements) patternIds(item, into, at);
	else if (pattern?.type === 'ObjectPattern')
		for (const property of pattern.properties)
			patternIds(property.type === 'RestElement' ? property.argument : property.value, into, at);
}

// The statements `node` holds in order, or null.
function statementList(node) {
	const list = node.type === 'SwitchCase' ? node.consequent : node.body;
	return Array.isArray(list) ? list : null;
}

// The first node in `node` that runs before the region from `first` to `last`
// and does more than name a value, or null. `settled` says which names and
// reads keep their value until the call.
function earlier(node, first, last, settled) {
	for (const child of children(node)) {
		if (child.end <= first.start) {
			if (!inert(child, node, settled)) return child;
		} else if (child !== first && child.start <= first.start && child.end >= last.end) {
			const found = earlier(child, first, last, settled);
			if (found) return found;
		}
	}
	return null;
}

function inert(node, parent, settled) {
	// What `=` stores into is not read. A pattern is evaluated only once the
	// value is computed; a member target, cast or not, evaluates its object
	// and key first.
	if (parent.type === 'AssignmentExpression' && parent.left === node && parent.operator === '=') {
		const target = unwrap(node);
		if (target.type === 'MemberExpression')
			return (
				inert(target.object, target, settled) &&
				(!target.computed || inert(target.property, target, settled))
			);
		return ['Identifier', 'ArrayPattern', 'ObjectPattern'].includes(target.type);
	}
	if (settled(node)) return true;
	switch (node.type) {
		case 'Literal':
		case 'ThisExpression':
		case 'Super':
			return true;
		case 'TemplateLiteral':
			return node.expressions.length === 0;
		case 'MemberExpression':
			// The method a call looks up.
			return (
				!node.computed &&
				parent.type === 'CallExpression' &&
				parent.callee === node &&
				inert(node.object, node, settled)
			);
		default:
			// A pattern binds once its value is computed.
			return parent.type === 'VariableDeclarator' && parent.id === node;
	}
}

function isWrite(node, parent) {
	return (
		(parent?.type === 'AssignmentExpression' && parent.left === node) ||
		parent?.type === 'UpdateExpression'
	);
}

// The name a member reads, also from a constant template literal.
function propertyName(member) {
	const name = memberName(member);
	if (name !== null || member.computed !== true) return name;
	const key = unwrap(member.property);
	return key?.type === 'TemplateLiteral' && key.expressions.length === 0
		? (key.quasis[0].value.cooked ?? null)
		: null;
}

// Whether a destructuring `pattern` reads a `current` that may be a ref's: at
// its top level unless what it destructures is `settled()`, and in a nested
// pattern always, since only the top of the value is known.
function destructuresCurrent(pattern, settled) {
	switch (pattern?.type) {
		case 'AssignmentPattern':
			return destructuresCurrent(pattern.left, settled);
		case 'ArrayPattern':
			return pattern.elements.some((element) => destructuresCurrent(element, () => false));
		case 'ObjectPattern':
			return pattern.properties.some(
				(property) =>
					property.type === 'Property' &&
					((currentKey(property) && !settled()) ||
						destructuresCurrent(property.value, () => false)),
			);
		default:
			return false;
	}
}

// Whether a pattern property may be named `current`: so named or quoted, or
// computed from anything but another literal.
function currentKey(property) {
	const key = unwrap(property.key);
	if (property.computed) return key.type !== 'Literal' || key.value === 'current';
	return (key.type === 'Identifier' ? key.name : key.value) === 'current';
}

// The default values in a parameter pattern, at any depth: each runs when the
// function is called.
function defaults(pattern) {
	switch (pattern?.type) {
		case 'AssignmentPattern':
			return [pattern.right, ...defaults(pattern.left)];
		case 'ObjectPattern':
			return pattern.properties.flatMap((property) =>
				defaults(property.type === 'RestElement' ? property.argument : property.value),
			);
		case 'ArrayPattern':
			return pattern.elements.flatMap(defaults);
		case 'RestElement':
			return defaults(pattern.argument);
		default:
			return [];
	}
}

// The `return;` statements in `node`, outside the functions it holds.
function bareReturns(node) {
	if (node.type === 'ReturnStatement') return node.argument === null ? [node] : [];
	if (FUNCTIONS.has(node.type)) return [];
	return [...children(node)].flatMap(bareReturns);
}

// Whether running `node` can leave the function, or the loop, switch or label
// that holds it, before it finishes, by anything but a bare `return`: a
// `return` with a value, a `throw`, or a `break` or `continue` that aims
// outside `node`. The functions it holds are not run by it.
function leaves(node, breakable = 0, loops = 0, labels = [], inTry = false) {
	switch (node.type) {
		case 'ReturnStatement':
			// A bare `return` inside a `try` the code holds would await the call
			// within that `try`, which the original did not.
			return node.argument !== null || inTry;
		case 'ThrowStatement':
			return true;
		case 'BreakStatement':
			return node.label ? !labels.includes(node.label.name) : breakable === 0;
		case 'ContinueStatement':
			return node.label ? !labels.includes(node.label.name) : loops === 0;
		case 'ArrowFunctionExpression':
		case 'FunctionExpression':
		case 'FunctionDeclaration':
			return false;
		case 'LabeledStatement':
			labels = [...labels, node.label.name];
			break;
		case 'ForStatement':
		case 'ForInStatement':
		case 'ForOfStatement':
		case 'WhileStatement':
		case 'DoWhileStatement':
			breakable++;
			loops++;
			break;
		case 'SwitchStatement':
			breakable++;
			break;
		case 'TryStatement':
			inTry = true;
			break;
	}
	for (const child of children(node))
		if (leaves(child, breakable, loops, labels, inTry)) return true;
	return false;
}

// Whether `node` holds a `return` at or after `start`, outside the functions
// it holds.
function returnsFrom(node, start) {
	if (node.type === 'ReturnStatement' && node.start >= start) return true;
	for (const child of children(node)) {
		if (
			child.type === 'ArrowFunctionExpression' ||
			child.type === 'FunctionExpression' ||
			child.type === 'FunctionDeclaration'
		)
			continue;
		if (returnsFrom(child, start)) return true;
	}
	return false;
}

// Identifier names in [start, end), outside the `skipped` nodes.
function collectNames(node, start, end, skipped, into) {
	if (skipped.has(node) || node.end <= start || node.start >= end) return;
	if (node.type === 'Identifier') into.add(node.name);
	for (const child of children(node)) collectNames(child, start, end, skipped, into);
}

function componentName(component, parents) {
	if (component.id) return component.id.name;
	for (let node = parents.get(component); node; node = parents.get(node))
		if (node.type === 'VariableDeclarator') return node.id.name;
	return 'component';
}

// The statement that declares `binding`, a function or a one-name variable.
function declaredStatement(binding, declarations, parents) {
	const info = declarations.get(binding);
	if (info.kind === 'function') return info.fn;
	let node = parents.get(info.init);
	while (node && node.type !== 'VariableDeclarator') node = parents.get(node);
	const statement = node && parents.get(node);
	return statement?.declarations.length === 1 ? statement : null;
}

/**
 * What moves with the region: each helper, module constant and package
 * import it reads, in source order, with the module constants and helpers
 * those read in turn.
 */
function carriedDeclarations(carried, worker, parents, uses, ast, callNames) {
	const { declarations, declaredFunction } = worker;
	const items = [];
	const seen = new Set();
	const add = (binding) => {
		if (seen.has(binding)) return;
		seen.add(binding);
		const info = declarations.get(binding);
		if (info.kind === 'import') {
			const specifier = importSpecifier(ast, info);
			if (specifier)
				items.push({
					kind: 'import',
					binding,
					node: specifier,
					specifier,
					declaration: parents.get(specifier),
					removable: true,
				});
			return;
		}
		let node;
		let statement;
		let callback = null;
		if (info.kind === 'function') node = statement = info.fn;
		else {
			node = parents.get(info.init);
			while (node.type !== 'VariableDeclarator') node = parents.get(node);
			statement = parents.get(node);
			if (callNames.get(info.init) === 'useCallback') callback = declaredFunction(binding);
		}
		const single = statement.type === 'FunctionDeclaration' || statement.declarations.length === 1;
		items.push({
			kind: info.kind,
			binding,
			node,
			statement,
			callback,
			removable: single && !parents.get(statement).type.startsWith('Export'),
		});
		for (const [other, list] of uses) {
			const kind = declarations.get(other)?.kind;
			if (
				other.scope.kind === 'module' &&
				(kind === 'var' || kind === 'function' || kind === 'import') &&
				list.some((use) => use.start >= node.start && use.end <= node.end)
			)
				add(other);
		}
	};
	for (const binding of carried.values()) add(binding);
	return items.sort((a, b) => a.node.start - b.node.start);
}

// The import specifier that declares a binding, from its declaration info.
function importSpecifier(ast, info) {
	if (info?.kind !== 'import') return undefined;
	for (const declaration of ast.body) {
		if (declaration.type !== 'ImportDeclaration') continue;
		const specifier = declaration.specifiers.find((item) => item.local.start === info.pos);
		if (specifier) return specifier;
	}
	return undefined;
}

function declares(node, name) {
	const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
	if (declaration?.type === 'ImportDeclaration')
		return declaration.specifiers.some((specifier) => specifier.local.name === name);
	if (declaration?.type === 'FunctionDeclaration') return declaration.id?.name === name;
	if (declaration?.type !== 'VariableDeclaration') return false;
	const ids = [];
	for (const decl of declaration.declarations) patternIds(decl.id, ids, decl);
	return ids.some(([id]) => id.name === name);
}

// The block's local name for `WorkerCallContext`, or null without an import.
function contextType(blockBody) {
	for (const node of blockBody) {
		if (node.type !== 'ImportDeclaration' || node.source.value !== 'octane/worker') continue;
		for (const specifier of node.specifiers)
			if (
				specifier.type === 'ImportSpecifier' &&
				(specifier.imported.name ?? specifier.imported.value) === 'WorkerCallContext'
			)
				return specifier.local.name;
	}
	return null;
}

/**
 * The parameter's type where the source states it: a prop's from the
 * component's props type, an event field's, or a `useState` value's from its
 * type argument or a literal initial value. Null leaves it to the author.
 */
function paramType(input, declarations, callNames, source) {
	if (input.binding === null) return EVENT_TYPES.get(input.name) ?? 'number';
	const info = declarations.get(input.binding);
	if (info.kind === 'param') {
		const param = info.fn.params[0];
		const pattern = param.type === 'AssignmentPattern' ? param.left : param;
		const annotation = pattern.typeAnnotation?.typeAnnotation;
		if (!annotation) return null;
		const keys = input.field === null ? [] : [input.field];
		if (info.path !== undefined) {
			const property = pattern.properties?.find((item) => {
				const value = item.value?.type === 'AssignmentPattern' ? item.value.left : item.value;
				return value?.type === 'Identifier' && value.start === info.pos;
			});
			const key = property?.computed ? null : (property?.key.name ?? property?.key.value);
			if (typeof key !== 'string') return null;
			keys.unshift(key);
		}
		let text = source.slice(annotation.start, annotation.end);
		if (keys.length === 0) return text;
		const member =
			annotation.type === 'TSTypeLiteral'
				? annotation.members.find(
						(item) =>
							item.type === 'TSPropertySignature' &&
							!item.computed &&
							(item.key.name ?? item.key.value) === keys[0],
					)
				: null;
		if (member?.typeAnnotation) {
			if (member.optional && keys.length > 1) return null;
			const type = member.typeAnnotation.typeAnnotation;
			text = source.slice(type.start, type.end) + (member.optional ? ' | undefined' : '');
			keys.shift();
			if (keys.length > 0 && type.type !== 'TSTypeReference') text = `(${text})`;
		} else if (annotation.type !== 'TSTypeReference') text = `(${text})`;
		return text + keys.map((key) => `[${JSON.stringify(key)}]`).join('');
	}
	if (info.kind === 'var' && info.path === 0 && callNames.get(info.init) === 'useState') {
		const type = (info.init.typeArguments ?? info.init.typeParameters)?.params?.[0];
		if (type) return source.slice(type.start, type.end);
		const initial = unwrap(info.init.arguments[0]);
		if (
			initial?.type === 'Literal' &&
			['number', 'string', 'boolean'].includes(typeof initial.value)
		)
			return typeof initial.value;
	}
	return null;
}

// Where new page imports go: after the module's last import the move keeps,
// or its directives, or at its start.
function pageImportsEnd(ast, removed) {
	let end = 0;
	let prologue = true;
	for (const node of ast.body) {
		if (node.type === 'ImportDeclaration') {
			if (!removed.has(node)) end = node.end;
		} else if (prologue && node.directive) end = Math.max(end, node.end);
		else prologue = false;
	}
	return end;
}

// Remove `node`, with its line when nothing else is on it, and one of the
// blank lines around it when it sat between two.
function removal(source, node) {
	let start = node.start;
	let end = node.end;
	const from = lineStart(source, start);
	const lineEnd = source.indexOf('\n', end);
	if (
		/^[ \t]*$/.test(source.slice(from, start)) &&
		/^[ \t]*\r?$/.test(source.slice(end, lineEnd === -1 ? source.length : lineEnd))
	) {
		start = from;
		end = lineEnd === -1 ? source.length : lineEnd + 1;
		const blank = source.startsWith('\r\n', end) ? 2 : source[end] === '\n' ? 1 : 0;
		if (
			blank > 0 &&
			(start < 2 || /(?:^|\n)\r?\n$/.test(source.slice(Math.max(0, start - 3), start)))
		)
			end += blank;
	}
	return { start, end, text: '' };
}

// Merge inserts at one offset, in the order they were made, and order the
// edits, which must leave each other's ranges alone.
function normalize(edits) {
	const merged = [];
	for (const edit of edits) {
		const same =
			edit.start === edit.end &&
			merged.find((item) => item.start === edit.start && item.end === edit.start);
		if (same) same.text += edit.text;
		else merged.push({ ...edit });
	}
	merged.sort((a, b) => a.start - b.start || a.end - b.end);
	for (let index = 1; index < merged.length; index++) {
		if (merged[index].start < merged[index - 1].end)
			throw new Error('Octane: moving code to a `module worker` produced overlapping edits.');
	}
	return merged;
}

// Replace the edits in [start, end) with one: `wrap` of the text they make
// there, with `extra` edits applied too.
function fold(source, edits, start, end, wrap, extra) {
	const within = edits.filter((edit) => edit.start >= start && edit.end <= end);
	const text = wrap(splice(source, start, end, [...within, ...extra]));
	const kept = edits.filter((edit) => !within.includes(edit));
	edits.length = 0;
	edits.push(...kept, { start, end, text });
}

// The source in [start, end) with `edits` applied; an edit inside an
// earlier one's range is dropped.
function splice(source, start, end, edits) {
	let text = '';
	let at = start;
	for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
		if (edit.start < at) continue;
		text += source.slice(at, edit.start) + edit.text;
		at = edit.end;
	}
	return text + source.slice(at, end);
}

// Edits that move each line after the first in [start, end) from indentation
// `from` to `to`. A blank line, or one inside a template literal, keeps its
// text.
function indentEdits(source, start, end, from, to, quasis) {
	const edits = [];
	for (
		let at = source.indexOf('\n', start);
		at !== -1 && at < end;
		at = source.indexOf('\n', at + 1)
	) {
		const line = at + 1;
		const lineEnd = source.indexOf('\n', line);
		const text = source.slice(line, lineEnd === -1 ? source.length : lineEnd);
		if (
			!text.startsWith(from) ||
			!/\S/.test(text) ||
			quasis.some(([qs, qe]) => line > qs && line < qe)
		)
			continue;
		edits.push({ start: line, end: line + from.length, text: to });
	}
	return edits;
}
