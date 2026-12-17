// Strong movability notes (#3479, Phase 2). Development timing measures a
// handler, effect or render as slow; this policy explains it. For each event
// handler, effect and `useMemo` callback, and the render body, of a component,
// it finds the largest synchronous region a `module worker` export could run:
// one that reads only values a structured clone copies, touches nothing that
// exists only on the page, and calls only same-module functions that pass the
// same test or a listed heavy package. The region's free variables become the
// export's parameters. Whether moving pays follows Phase 0's measurements
// (docs/main-thread-work-plan.md): copying object rows costs the page more than
// one pass or a sort over them, so only work that grows faster than its input,
// text and bytes pay to move. Nothing here reports a diagnostic or changes the
// parser tree; development builds hand the notes to the long-task warning.

// Timed call kinds, as the runtime's long-task warning numbers them.
export const HANDLER = 0;
export const EFFECT = 1;
export const RENDER = 3;

export const TRANSPARENT = new Set([
	'ChainExpression',
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSInstantiationExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);
export const FUNCTIONS = new Set([
	'ArrowFunctionExpression',
	'FunctionExpression',
	'FunctionDeclaration',
]);
const LOOPS = new Set([
	'ForStatement',
	'ForOfStatement',
	'ForInStatement',
	'WhileStatement',
	'DoWhileStatement',
]);
const SKIP_KEYS = new Set([
	'type',
	'start',
	'end',
	'loc',
	'range',
	'metadata',
	'comments',
	'typeAnnotation',
	'returnType',
	'typeParameters',
	'typeArguments',
]);
const EFFECT_HOOKS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
// Built-in hooks that run a callback the component passes in their own
// effect, which the runtime times as one of the component's effects.
const CALLBACK_EFFECT_HOOKS = new Set([
	'useImperativeHandle',
	'useLayoutSnapshot',
	'useSyncExternalStore',
	'useTrackedLayoutSnapshot',
]);
// Hooks whose whole result is render data, and those whose first tuple member is.
const VALUE_HOOKS = new Set([
	'useMemo',
	'useDebouncedValue',
	'useDeferredValue',
	'useId',
	'useSyncExternalStore',
]);
const TUPLE_VALUE_HOOKS = new Set([
	'useState',
	'useReducer',
	'useLinkedState',
	'useOptimistic',
	'useActionState',
	'useTransition',
]);
// Globals a worker has, by how the region may use them.
const WORKER_VALUES = new Set(['undefined', 'NaN', 'Infinity']);
const WORKER_FUNCTIONS = new Set([
	'Array',
	'BigInt',
	'Boolean',
	'Number',
	'String',
	'Symbol',
	'parseFloat',
	'parseInt',
	'isFinite',
	'isNaN',
	'encodeURIComponent',
	'decodeURIComponent',
	'encodeURI',
	'decodeURI',
	'atob',
	'btoa',
	'structuredClone',
]);
const BYTE_TYPES =
	/^(?:(?:Uint8|Uint8Clamped|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64|BigInt64|BigUint64)Array|ArrayBuffer|DataView|ImageData)$/;
const WORKER_CONSTRUCTORS = new Set([
	'Array',
	'Map',
	'Set',
	'Date',
	'RegExp',
	'Error',
	'TypeError',
	'RangeError',
	'TextEncoder',
	'TextDecoder',
	'URL',
	'URLSearchParams',
]);
const CLONEABLE = new Set([
	'Array',
	'Date',
	'Error',
	'Map',
	'RangeError',
	'RegExp',
	'Set',
	'TypeError',
]);
const STATIC_METHODS = new Map([
	['Math', null],
	['JSON', new Set(['parse', 'stringify'])],
	[
		'Number',
		new Set(['isFinite', 'isInteger', 'isNaN', 'isSafeInteger', 'parseFloat', 'parseInt']),
	],
	['String', new Set(['fromCharCode', 'fromCodePoint', 'raw'])],
	['Array', new Set(['from', 'isArray', 'of'])],
	['Object', new Set(['keys', 'values', 'entries', 'fromEntries', 'assign', 'freeze', 'is'])],
	['Date', new Set(['now', 'parse', 'UTC'])],
]);
// Methods of arrays, strings, maps, sets, numbers and regular expressions that
// leave their receiver as it was.
const READ_METHODS = new Set([
	'at',
	'charAt',
	'charCodeAt',
	'codePointAt',
	'concat',
	'endsWith',
	'entries',
	'every',
	'exec',
	'filter',
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'flat',
	'flatMap',
	'forEach',
	'get',
	'has',
	'includes',
	'indexOf',
	'join',
	'keys',
	'lastIndexOf',
	'localeCompare',
	'map',
	'match',
	'matchAll',
	'normalize',
	'padEnd',
	'padStart',
	'reduce',
	'reduceRight',
	'repeat',
	'replace',
	'replaceAll',
	'search',
	'slice',
	'some',
	'split',
	'startsWith',
	'substring',
	'test',
	'toFixed',
	'toLowerCase',
	'toReversed',
	'toSorted',
	'toSpliced',
	'toString',
	'toUpperCase',
	'trim',
	'trimEnd',
	'trimStart',
	'values',
	'with',
]);
const MUTATORS = new Set([
	'add',
	'clear',
	'copyWithin',
	'delete',
	'fill',
	'pop',
	'push',
	'reverse',
	'set',
	'shift',
	'sort',
	'splice',
	'unshift',
]);
// Calls that run a callback, or compare, once per element.
const ITERATORS = new Set([
	'every',
	'filter',
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'flatMap',
	'forEach',
	'map',
	'reduce',
	'reduceRight',
	'some',
]);
const NATIVE_SCANS = new Set(['includes', 'indexOf', 'lastIndexOf']);
const LOOKUPS = new Set([
	...NATIVE_SCANS,
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'some',
]);
const TEXT_METHODS = new Set(['match', 'matchAll', 'replace', 'replaceAll', 'search', 'split']);
const CHARACTER_READS = new Set(['charAt', 'charCodeAt', 'codePointAt']);
// Primitive event fields a handler can read before the call.
const EVENT_FIELDS = new Set([
	'altKey',
	'button',
	'buttons',
	'clientX',
	'clientY',
	'code',
	'ctrlKey',
	'data',
	'deltaMode',
	'deltaX',
	'deltaY',
	'detail',
	'inputType',
	'isComposing',
	'key',
	'metaKey',
	'movementX',
	'movementY',
	'offsetX',
	'offsetY',
	'pageX',
	'pageY',
	'pointerId',
	'pointerType',
	'pressure',
	'repeat',
	'screenX',
	'screenY',
	'shiftKey',
	'timeStamp',
	'type',
]);
const TARGET_FIELDS = new Set(['checked', 'selectedIndex', 'value', 'valueAsNumber']);
// The event and target fields that hold text.
const TEXT_EVENT_FIELDS = new Set(['code', 'data', 'inputType', 'key', 'type', 'value']);
// Packages that do synchronous CPU work on their input in every call. Imports
// are opaque to Strong, so a call into one of these is the only imported call a
// region may make.
const HEAVY_PACKAGES = [
	'@babel/standalone',
	'crypto-js',
	'diff',
	'exceljs',
	'fast-diff',
	'fflate',
	'flexsearch',
	'fuse.js',
	'highlight.js',
	'js-yaml',
	'jszip',
	'katex',
	'lunr',
	'markdown-it',
	'marked',
	'mathjs',
	'micromark',
	'minisearch',
	'pako',
	'papaparse',
	'prismjs',
	'shiki',
	'xlsx',
	'yaml',
];
// A region gives up past this many visited nodes, counting helper bodies at
// each call.
const BUDGET = 20000;
// One site's search for its best region gives up past this many visited
// nodes, summed over the windows of a run it scans.
const SEARCH_BUDGET = 10 * BUDGET;

export function unwrap(node) {
	while (node && TRANSPARENT.has(node.type)) node = node.expression;
	return node;
}

function lookup(scope, name) {
	for (let current = scope; current; current = current.parent) {
		const binding = current.bindings.get(name);
		if (binding !== undefined) return binding;
	}
	return null;
}

export function memberName(member) {
	if (member.computed !== true)
		return member.property?.type === 'Identifier' ? member.property.name : null;
	const property = unwrap(member.property);
	return property?.type === 'Literal' && typeof property.value === 'string' ? property.value : null;
}

export function* children(node) {
	for (const key in node) {
		if (SKIP_KEYS.has(key)) continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) if (item && typeof item.type === 'string') yield item;
		} else if (value && typeof value.type === 'string') yield value;
	}
}

function isLiteralNumber(node) {
	node = unwrap(node);
	return (
		(node?.type === 'Literal' && typeof node.value === 'number') ||
		(node?.type === 'UnaryExpression' && node.operator === '-' && isLiteralNumber(node.argument)) ||
		(node?.type === 'BinaryExpression' && isLiteralNumber(node.left) && isLiteralNumber(node.right))
	);
}

// `rows` or `props.rows`, as the source names a collection; null otherwise.
function pathText(node) {
	node = unwrap(node);
	if (node?.type === 'Identifier') return node.name;
	const object = node?.type === 'MemberExpression' ? unwrap(node.object) : null;
	const name = object?.type === 'Identifier' && node.computed !== true ? memberName(node) : null;
	return name === null ? null : `${object.name}.${name}`;
}

function list(names) {
	const quoted = names.map((name) => `\`${name}\``);
	return quoted.length < 3
		? quoted.join(' and ')
		: `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** Whether `node` awaits, outside the functions it holds. */
export function awaits(node) {
	if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))
		return true;
	if (FUNCTIONS.has(node.type)) return false;
	for (const child of children(node)) if (awaits(child)) return true;
	return false;
}

function lines(first, last) {
	return first === last ? `line ${first}` : `lines ${first}–${last}`;
}

const MOVE_OFFER = "The `octane_move_to_worker` tool in Octane's MCP server makes this move.";

/**
 * Notes per component: its declaration's line and column, and
 * `[kind, line, text]` for each handler (at its element's line), effect (at
 * its call's line) and render region that can move.
 * @param {object} config
 * @param {object} config.ast The authored module.
 * @param {object} config.analysis Shared lexical analysis from analyzeStrongHookBindings.
 * @param {Map<object, string>} config.callNames Canonical Octane names for authored calls.
 * @returns {{ line: number, column: number, notes: [number, number, string][] }[]}
 */
export function analyzeStrongWorkerNotes(config) {
	const result = [];
	for (const { component, sites, handlerLines, hooks } of analyzeStrongWorker(config).components) {
		const notes = [];
		// Where a worker helps, the warning offers the move (#3479 Phase 4).
		const note = (site) =>
			site.region !== null &&
			notes.push([site.kind, site.line, site.helps ? `${site.text} ${MOVE_OFFER}` : site.text]);
		// A development build locates a handler by its element's line, and an
		// effect by its component alone, so a note can name the slow call only
		// when no other handler shares the line, or no other effect can run.
		for (const site of sites) {
			if (site.kind === RENDER || (site.kind === HANDLER && handlerLines.get(site.line) === 1))
				note(site);
			else if (site.kind === EFFECT && hooks === 1) note(site);
		}
		// Every component, with notes or not: under HMR the next version of the
		// module replaces what an earlier one registered.
		result.push({ line: component.loc.start.line, column: component.loc.start.column, notes });
	}
	return result;
}

/**
 * Each component's handler, effect, `useMemo` and render sites, with the
 * region of each that can move, or null, and the verdict on moving it. The
 * move action (strong-worker-move.js) reads the scope facts it returns.
 * @param {object} config
 * @param {object} config.ast The authored module.
 * @param {object} config.analysis Shared lexical analysis from analyzeStrongHookBindings.
 * @param {Map<object, string>} config.callNames Canonical Octane names for authored calls.
 * @param {number} [config.searchBudget] The nodes one site's window search may visit before it
 *   narrows to windows of up to three statements. The search skips the windows that cannot
 *   move or have no work, so it reaches the budget only in a run whose windows mostly pass
 *   that test and still fail the scan. The development notes keep the default; the move action
 *   passes Infinity, since one explicit request can search every window.
 * @param {boolean} [config.checkWindows] Test hook: scan every window the search skips, and
 *   throw if one could move and has work.
 */
export function analyzeStrongWorker({
	ast,
	analysis,
	callNames,
	searchBudget = SEARCH_BUDGET,
	checkWindows = false,
}) {
	const { nodeScopes, functions } = analysis;
	// How each binding was declared: `param`, `var`, `function`, `import` or `loop`.
	const declarations = new Map();
	const functionScopes = new Map(functions.map((record) => [record.node, record.scope]));
	const loopLefts = new Map();

	function declare(pattern, scope, info) {
		pattern = unwrap(pattern);
		if (pattern?.type === 'Identifier') {
			const binding = scope && lookup(scope, pattern.name);
			if (binding) declarations.set(binding, { ...info, pos: pattern.start });
		} else if (pattern?.type === 'AssignmentPattern') {
			declare(pattern.left, scope, info);
		} else if (pattern?.type === 'RestElement') {
			declare(pattern.argument, scope, { ...info, path: null });
		} else if (pattern?.type === 'ArrayPattern') {
			pattern.elements.forEach((element, index) =>
				declare(element, scope, { ...info, path: info.path === undefined ? index : null }),
			);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? [])
				declare(property.type === 'RestElement' ? property.argument : property.value, scope, {
					...info,
					path: null,
				});
		} else if (pattern?.type === 'TSParameterProperty') {
			declare(pattern.parameter, scope, info);
		}
	}

	(function collect(node) {
		if (FUNCTIONS.has(node.type)) {
			const scope = functionScopes.get(node);
			node.params.forEach((param, index) =>
				declare(param, scope, { kind: 'param', fn: node, index }),
			);
			if (node.type === 'FunctionDeclaration' && node.id) {
				declare(node.id, nodeScopes.get(node), { kind: 'function', fn: node });
			}
		} else if (node.type === 'ImportDeclaration') {
			for (const specifier of node.specifiers ?? [])
				declare(specifier.local, nodeScopes.get(node), {
					kind: 'import',
					source: node.importKind === 'type' ? null : node.source.value,
				});
		} else if (node.type === 'VariableDeclaration') {
			const loop = loopLefts.get(node);
			for (const decl of node.declarations ?? []) {
				declare(
					decl.id,
					nodeScopes.get(decl),
					loop ? { kind: 'loop', loop } : { kind: 'var', init: unwrap(decl.init) },
				);
			}
		} else if (
			node.type === 'ForOfStatement' ||
			node.type === 'ForInStatement' ||
			node.type === 'JSXForExpression'
		) {
			if (node.left?.type === 'VariableDeclaration') loopLefts.set(node.left, node);
			if (node.index) declare(node.index, nodeScopes.get(node.body), { kind: 'loop', loop: null });
		}
		for (const child of children(node)) collect(child);
	})(ast);

	// undefined: not an analyzed reference; null: an unshadowed global.
	function bindingOf(identifier) {
		const scope = nodeScopes.get(identifier);
		return scope === undefined ? undefined : lookup(scope, identifier.name);
	}

	function heavyPackage(source) {
		return HEAVY_PACKAGES.find((name) => source === name || source.startsWith(`${name}/`)) ?? null;
	}

	// Each component function, with the module statement that declares it.
	const components = componentsOf();
	let site = null;
	let facts = null;
	// Source ranges whose declarations are local to the code being scanned:
	// the region, then each helper body it calls.
	let ranges = [];
	const activeHelpers = new Map();
	const classified = new Map();
	// The bindings classified since the window filter began, so it can drop them.
	let classifiedSince = null;

	function isLocal(binding) {
		const info = declarations.get(binding);
		// A function declaration's name falls inside its own range. Route a
		// recursive call through helper() so it checks the new arguments.
		if (info?.kind === 'function' && activeHelpers.has(info.fn)) return false;
		const pos = info?.pos;
		return pos !== undefined && ranges.some(([start, end]) => pos >= start && pos < end);
	}

	// What a binding declared outside the scanned code is to the region: an
	// `input` value it copies, a `helper` function, a module `constant`, a
	// `heavy` package, the handler's `event`, or null when it cannot move.
	function classify(binding) {
		const info = declarations.get(binding);
		if (info === undefined) return null;
		if (info.kind === 'param') {
			if (
				site.kind === HANDLER &&
				info.fn === site.fn &&
				info.index === 0 &&
				info.path === undefined
			)
				return { kind: 'event' };
			return components.has(info.fn) ? { kind: 'input' } : null;
		}
		if (classified.has(binding)) return classified.get(binding);
		classified.set(binding, null);
		classifiedSince?.push(binding);
		const result = classifyDeclaration(binding, info);
		classified.set(binding, result);
		return result;
	}

	function classifyDeclaration(binding, info) {
		if (info.kind === 'import') {
			const heavy = info.source && heavyPackage(info.source);
			return heavy ? { kind: 'heavy', name: heavy } : null;
		}
		const fn = declaredFunction(binding);
		if (fn !== null) return { kind: 'helper', fn };
		if (binding.reassigned) return null;
		if (info.kind === 'loop') {
			return info.loop === null || pure(info.loop.right) ? { kind: 'input' } : null;
		}
		if (info.kind !== 'var' || info.init == null) return null;
		const init = info.init;
		const hook = callNames.get(init);
		if (hook !== undefined)
			return VALUE_HOOKS.has(hook) || (TUPLE_VALUE_HOOKS.has(hook) && info.path === 0)
				? { kind: 'input' }
				: null;
		if (!pure(init)) return null;
		if (binding.scope.kind === 'module') return { kind: 'constant' };
		return cloneable(init) ? { kind: 'input' } : null;
	}

	// The function a binding names: a declaration, a function initializer, or
	// a `useCallback` callback; null otherwise.
	function declaredFunction(binding) {
		const info = declarations.get(binding);
		if (info?.kind === 'function') return info.fn;
		if (info?.kind !== 'var' || binding.reassigned || info.path !== undefined) return null;
		const init =
			info.init != null && callNames.get(info.init) === 'useCallback'
				? unwrap(info.init.arguments[0])
				: info.init;
		return FUNCTIONS.has(init?.type) ? init : null;
	}

	// Whether a structured clone can copy what `node` builds, as far as its
	// syntax shows: no functions, and only constructors of cloneable types.
	function cloneable(node) {
		node = unwrap(node);
		switch (node?.type) {
			case 'ArrowFunctionExpression':
			case 'FunctionExpression':
			case 'ClassExpression':
				return false;
			case 'ObjectExpression':
				return node.properties.every(
					(property) =>
						property.type === 'SpreadElement' ||
						(property.kind === 'init' && !property.method && cloneable(property.value)),
				);
			case 'ArrayExpression':
				return node.elements.every((element) => element == null || cloneable(element));
			case 'NewExpression':
				return (
					unwrap(node.callee)?.type === 'Identifier' &&
					(BYTE_TYPES.test(node.callee.name) || CLONEABLE.has(node.callee.name))
				);
			case 'ConditionalExpression':
				return cloneable(node.consequent) && cloneable(node.alternate);
			case 'LogicalExpression':
				return cloneable(node.left) && cloneable(node.right);
			default:
				return true;
		}
	}

	// Whether an initializer outside the region computes a value the region
	// may copy, without counting its work or inputs against the region.
	function pure(node) {
		const saved = facts;
		const savedRanges = ranges;
		facts = newFacts();
		ranges = [[node.start, node.end]];
		try {
			return scan(node);
		} finally {
			facts = saved;
			ranges = savedRanges;
		}
	}

	function newFacts() {
		return {
			inputs: new Map(),
			carried: new Map(),
			collections: new Set(),
			levels: [],
			perItem: new Set(),
			// The counters of the counted loops the scan is in.
			counters: new Set(),
			outer: null,
			depth: 0,
			maxDepth: 0,
			innerLookup: null,
			sort: false,
			text: false,
			bytes: false,
			json: false,
			counted: false,
			recursion: false,
			helperCalls: null,
			heavy: null,
			returns: false,
			jumps: 0,
			budget: BUDGET,
		};
	}

	// Record a read of a free value: `field` when the region reads only that
	// property of it, so the export takes the property instead of the object.
	// `node` is the read, which the move rewrites to the export's parameter.
	function input(key, name, field, node) {
		let entry = facts.inputs.get(key);
		if (entry === undefined) {
			entry = { name, fields: field && new Set([field]), nodes: new Set() };
			facts.inputs.set(key, entry);
		} else if (field === null) entry.fields = null;
		else entry.fields?.add(field);
		entry.nodes.add(node);
	}

	// The key `facts.collections` uses for an iterated value.
	function collectionKey(expression) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const binding = bindingOf(node);
			return binding ? `b${binding.id}` : null;
		}
		const object = node?.type === 'MemberExpression' ? unwrap(node.object) : null;
		const binding = object?.type === 'Identifier' ? bindingOf(object) : null;
		return binding && node.computed !== true ? `b${binding.id}.${memberName(node)}` : null;
	}

	function rootOf(node) {
		node = unwrap(node);
		while (node?.type === 'MemberExpression' || node?.type === 'CallExpression') {
			node = unwrap(node.type === 'MemberExpression' ? node.object : node.callee.object);
			if (node === undefined) return null;
		}
		return node?.type === 'Identifier' ? node : null;
	}

	// A loop level: a loop statement or an iterator call over `collection`. A
	// collection read off the enclosing level's item (`row.children`) adds work
	// in proportion to the data, not a level of nesting.
	function enterLevel(collection, kind) {
		const root = rootOf(collection);
		const binding = root && bindingOf(root);
		const key = binding && !isLocal(binding) ? collectionKey(collection) : null;
		if (key !== null) facts.collections.add(key);
		if (binding && perItem(binding)) return false;
		facts.depth++;
		if (facts.depth === 1) facts.outer = pathText(collection);
		if (facts.depth > facts.maxDepth) {
			facts.maxDepth = facts.depth;
			facts.innerLookup = LOOKUPS.has(kind) ? { kind, name: pathText(collection) } : null;
		} else if (facts.depth === facts.maxDepth && !LOOKUPS.has(kind)) {
			facts.innerLookup = null;
		}
		return true;
	}

	// A binding that holds one element per iteration of an enclosing level:
	// declared inside its body, or a helper parameter given such a value.
	function perItem(binding) {
		if (facts.perItem.has(binding)) return true;
		const pos = declarations.get(binding)?.pos;
		return pos !== undefined && facts.levels.some((level) => pos >= level.start && pos < level.end);
	}

	function scanLevel(collection, kind, body, start, end) {
		const entered = enterLevel(collection, kind);
		facts.levels.push({ start, end });
		try {
			return scan(body);
		} finally {
			facts.levels.pop();
			if (entered) facts.depth--;
		}
	}

	function isText(node, depth = 0) {
		node = unwrap(node);
		if (node?.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
			const name = memberName(node.callee);
			return name === 'split' || name === 'matchAll';
		}
		if (node?.type === 'MemberExpression') return TEXT_EVENT_FIELDS.has(eventRead(node)?.name);
		if (node?.type !== 'Identifier' || depth > 4) return false;
		const binding = bindingOf(node);
		const info = binding && declarations.get(binding);
		return info?.kind === 'var' && !binding.reassigned && isText(info.init, depth + 1);
	}

	function scan(node) {
		if (node == null) return true;
		if (Array.isArray(node)) return node.every(scan);
		if (--facts.budget < 0) return false;
		if (TRANSPARENT.has(node.type)) return scan(node.expression);
		if (node.type.startsWith('TS')) return true;
		switch (node.type) {
			case 'Literal':
			case 'TemplateElement':
			case 'EmptyStatement':
			case 'DebuggerStatement':
				return true;
			case 'Identifier':
				return reference(node);
			case 'MemberExpression':
				return member(node);
			case 'CallExpression':
			case 'NewExpression':
				return call(node);
			case 'TaggedTemplateExpression':
				return false;
			case 'AssignmentExpression':
				return write(node.left) && scan(node.right);
			case 'UpdateExpression':
				return write(node.argument);
			case 'UnaryExpression':
				return node.operator === 'delete' ? write(node.argument) : scan(node.argument);
			case 'Property':
				return (!node.computed || scan(node.key)) && scan(node.value);
			case 'VariableDeclarator':
				return pattern(node.id) && scan(node.init);
			case 'ArrowFunctionExpression':
			case 'FunctionExpression':
			case 'FunctionDeclaration':
				return fn(node);
			case 'ReturnStatement':
				facts.returns = true;
				return scan(node.argument);
			case 'BreakStatement':
			case 'ContinueStatement':
				return node.label == null && facts.jumps > 0;
			case 'SwitchStatement': {
				facts.jumps++;
				try {
					return scan(node.discriminant) && scan(node.cases);
				} finally {
					facts.jumps--;
				}
			}
			case 'CatchClause':
				return pattern(node.param) && scan(node.body);
			case 'ForStatement':
			case 'ForOfStatement':
			case 'ForInStatement':
			case 'WhileStatement':
			case 'DoWhileStatement':
				return loop(node);
			case 'AwaitExpression':
			case 'YieldExpression':
			case 'ThisExpression':
			case 'Super':
			case 'MetaProperty':
			case 'ImportExpression':
			case 'ClassDeclaration':
			case 'ClassExpression':
			case 'LabeledStatement':
			case 'WithStatement':
				return false;
			default:
				if (node.type.startsWith('JSX')) return false;
				for (const child of children(node)) if (!scan(child)) return false;
				return true;
		}
	}

	function reference(node) {
		const binding = bindingOf(node);
		if (binding === undefined) return false;
		if (binding === null) return WORKER_VALUES.has(node.name);
		if (isLocal(binding)) return true;
		const value = classify(binding);
		if (value?.kind === 'input') input(binding, node.name, null, node);
		else if (value?.kind === 'constant') facts.carried.set(node.name, binding);
		else return false;
		return true;
	}

	function pattern(node) {
		node = unwrap(node);
		if (node == null || node.type === 'Identifier') return true;
		if (node.type === 'AssignmentPattern') return pattern(node.left) && scan(node.right);
		if (node.type === 'RestElement') return pattern(node.argument);
		if (node.type === 'ArrayPattern') return node.elements.every(pattern);
		if (node.type === 'ObjectPattern')
			return node.properties.every((property) =>
				property.type === 'RestElement'
					? pattern(property.argument)
					: (!property.computed || scan(property.key)) && pattern(property.value),
			);
		return false;
	}

	// The region may write only what it declares: a write through anything
	// else changes the page's copy, which a worker never sees.
	function write(target) {
		target = unwrap(target);
		if (target?.type === 'Identifier') {
			const binding = bindingOf(target);
			return binding != null && isLocal(binding);
		}
		if (target?.type === 'MemberExpression') {
			const root = rootOf(target);
			const binding = root && bindingOf(root);
			return binding != null && isLocal(binding) && member(target);
		}
		if (target?.type === 'ArrayPattern' || target?.type === 'ObjectPattern') {
			const names = [];
			collectNames(target, names);
			return names.every(write) && pattern(target);
		}
		return false;
	}

	// A receiver that builds a new array, which a mutator may change in place.
	function fresh(node) {
		node = unwrap(node);
		if (node?.type === 'ArrayExpression') return true;
		if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return false;
		const name = memberName(node.callee);
		const object = unwrap(node.callee.object);
		return object?.type === 'Identifier' && object.name === 'Array'
			? name === 'from' || name === 'of'
			: ['concat', 'filter', 'flat', 'flatMap', 'map', 'slice', 'split', 'toSorted'].includes(name);
	}

	function collectNames(node, into) {
		node = unwrap(node);
		if (node?.type === 'Identifier' || node?.type === 'MemberExpression') into.push(node);
		else if (node?.type === 'AssignmentPattern') collectNames(node.left, into);
		else if (node?.type === 'RestElement') collectNames(node.argument, into);
		else if (node?.type === 'ArrayPattern')
			for (const item of node.elements) collectNames(item, into);
		else if (node?.type === 'ObjectPattern')
			for (const property of node.properties)
				collectNames(property.type === 'RestElement' ? property.argument : property.value, into);
	}

	// `event.key` or `event.target.value`, which the page reads before the call:
	// its path from the event and its field, or null.
	function eventRead(node) {
		const object = unwrap(node.object);
		const name = memberName(node);
		const path =
			object?.type === 'Identifier'
				? EVENT_FIELDS.has(name) && [object, name]
				: object?.type === 'MemberExpression' &&
					unwrap(object.object)?.type === 'Identifier' &&
					(memberName(object) === 'target' || memberName(object) === 'currentTarget') &&
					TARGET_FIELDS.has(name) && [unwrap(object.object), `${memberName(object)}.${name}`];
		const binding = path && bindingOf(path[0]);
		return binding && !isLocal(binding) && classify(binding)?.kind === 'event'
			? { path: `${path[0].name}.${path[1]}`, name }
			: null;
	}

	function readsCounter(node) {
		node = unwrap(node);
		return node?.type === 'BinaryExpression'
			? readsCounter(node.left) || readsCounter(node.right)
			: node?.type === 'Identifier' && facts.counters.has(bindingOf(node));
	}

	function member(node) {
		const object = unwrap(node.object);
		const name = memberName(node);
		const read = eventRead(node);
		if (read !== null) {
			input(read.path, name, null, node);
			return true;
		}
		if (object?.type === 'Identifier' && name !== null && node.computed !== true) {
			const binding = bindingOf(object);
			// Metadata can cross the boundary, but the function itself cannot.
			if ((name === 'name' || name === 'length') && activeHelpers.has(declaredFunction(binding)))
				return true;
			if (binding && !isLocal(binding) && classify(binding)?.kind === 'input') {
				input(binding, object.name, name, node);
				return true;
			}
		}
		// An input a counted loop indexes by its counter is walked, as one the
		// loop iterates is.
		if (node.computed === true && readsCounter(node.property)) {
			const root = rootOf(node.object);
			const binding = root && bindingOf(root);
			const key =
				binding && !isLocal(binding) && classify(binding)?.kind === 'input'
					? collectionKey(node.object)
					: null;
			if (key !== null) facts.collections.add(key);
		}
		return scan(node.object) && (!node.computed || scan(node.property));
	}

	// A recursive call may appear before or after a method is used. Match
	// each actual receiver with just the methods called on that parameter.
	function pageArgument(args, index, name, depth) {
		for (let i = 0; i <= index && i < args.length; i++)
			if (args[i].type === 'SpreadElement') return true;
		return pageMethod(args[index], name, depth + 1);
	}

	// A method name alone doesn't make its receiver a built-in. A page
	// callback named test, get or has can hide behind a local object.
	function pageMethod(object, name, depth = 0) {
		object = unwrap(object);
		if (depth > 4 || object?.type === 'SpreadElement') return true;
		if (object?.type === 'Identifier') {
			const binding = bindingOf(object);
			const info = declarations.get(binding);
			if (!info || info.path !== undefined) return false;
			if (binding.reassigned) return true;
			if (info.kind === 'param') {
				if (components.has(info.fn)) return true;
				const calls = facts.helperCalls?.get(info.fn);
				if (!calls) return false;
				const { index } = info;
				// Mark the pair first: a recursive call can pass this same receiver back.
				const methods = (calls.methods ??= []);
				if (methods.some((use) => use.index === index && use.name === name)) return false;
				methods.push({ index, name });
				return calls.args.some((args) => pageArgument(args, index, name, depth));
			}
			return info.kind === 'var' && pageMethod(info.init, name, depth + 1);
		}
		if (object?.type === 'ConditionalExpression')
			return (
				pageMethod(object.consequent, name, depth + 1) ||
				pageMethod(object.alternate, name, depth + 1)
			);
		if (object?.type === 'LogicalExpression')
			return pageMethod(object.left, name, depth + 1) || pageMethod(object.right, name, depth + 1);
		if (object?.type !== 'ObjectExpression') return false;
		return object.properties.some((property) => {
			if (property.type === 'SpreadElement' || property.computed) return true;
			const key = property.key.name ?? property.key.value;
			return key === name && (property.kind !== 'init' || !callable(property.value));
		});
	}

	function call(node) {
		const callee = unwrap(node.callee);
		const args = node.arguments ?? [];
		const isNew = node.type === 'NewExpression';
		if (callee?.type === 'Identifier') {
			const binding = bindingOf(callee);
			if (binding === null) {
				if (isNew && BYTE_TYPES.test(callee.name)) facts.bytes = true;
				else if (!(isNew ? WORKER_CONSTRUCTORS : WORKER_FUNCTIONS).has(callee.name)) return false;
				return scan(args);
			}
			if (binding === undefined) return false;
			if (isLocal(binding)) return localFunction(binding) && scan(args);
			const value = classify(binding);
			if (value?.kind === 'heavy') {
				facts.heavy ??= value.name;
				facts.carried.set(callee.name, binding);
				return scan(args);
			}
			return (
				!isNew &&
				value?.kind === 'helper' &&
				scan(args) &&
				helper(value.fn, callee.name, args, binding)
			);
		}
		if (FUNCTIONS.has(callee?.type)) return !isNew && scan(callee) && scan(args);
		if (callee?.type !== 'MemberExpression') return false;
		const name = memberName(callee);
		const object = unwrap(callee.object);
		if (name === null) return false;
		if (object?.type === 'Identifier') {
			const binding = bindingOf(object);
			if (binding === null && STATIC_METHODS.has(object.name)) {
				const methods = STATIC_METHODS.get(object.name);
				if (methods !== null && !methods.has(name)) return false;
				if (
					(object.name === 'JSON' || (object.name === 'Array' && name === 'from')) &&
					!safeSecondArgument(args)
				)
					return false;
				if (object.name === 'JSON') facts.json = true;
				if (object.name === 'Object' && name === 'assign' && !write(args[0])) return false;
				return scan(args);
			}
			const value = binding && !isLocal(binding) ? classify(binding) : null;
			if (value?.kind === 'heavy') {
				facts.heavy ??= value.name;
				facts.carried.set(object.name, binding);
				return scan(args);
			}
		}
		if (isNew || pageMethod(object, name)) return false;
		if (MUTATORS.has(name)) {
			if (fresh(callee.object) ? !scan(callee.object) : !write(callee.object)) return false;
			if (name === 'sort') {
				if (!callable(args[0])) return false;
				facts.sort = true;
			}
			return args.every(callbackArgument);
		}
		if (!READ_METHODS.has(name) || !scan(callee.object)) return false;
		if ((name === 'replace' || name === 'replaceAll') && !safeSecondArgument(args)) return false;
		if (name === 'toSorted') facts.sort = true;
		if (TEXT_METHODS.has(name) && facts.depth === 0) facts.text = true;
		if (CHARACTER_READS.has(name) && facts.depth > 0) facts.text = true;
		const iterates = ITERATORS.has(name) || NATIVE_SCANS.has(name);
		// The first argument of an iterator or comparator call is a function.
		const callback = (ITERATORS.has(name) || name === 'toSorted') && !callable(args[0]);
		if (callback) return false;
		if (!iterates || object?.type === 'ArrayExpression') return args.every(callbackArgument);
		// The receiver runs once; the callback per element.
		const entered = enterLevel(callee.object, name);
		facts.levels.push({ start: callee.end, end: node.end });
		try {
			return args.every(callbackArgument);
		} finally {
			facts.levels.pop();
			if (entered) facts.depth--;
		}
	}

	// A local name can alias a page callback. In a worker that callback returns
	// a promise, not a synchronous result for a predicate or comparator.
	function localFunction(binding) {
		if (binding.reassigned) return false;
		const info = declarations.get(binding);
		if (info?.kind === 'param' && info.path === undefined)
			return activeHelpers.get(info.fn)?.has(info.index) === true;
		return declaredFunction(binding) !== null;
	}

	// A predicate defined in the moved code stays synchronous. Optional
	// predicates may also be absent on one side of a conditional.
	function callbackInput(node) {
		node = unwrap(node);
		if (node?.type === 'ConditionalExpression')
			return callbackInput(node.consequent) && callbackInput(node.alternate);
		return (
			node != null &&
			(callable(node) ||
				(node.type === 'Identifier' && node.name === 'undefined' && bindingOf(node) === null))
		);
	}

	// Whether `node` is a function the region defines or a helper it can carry.
	function callable(node) {
		node = unwrap(node);
		if (node == null || FUNCTIONS.has(node.type)) return true;
		if (node.type !== 'Identifier') return false;
		const binding = bindingOf(node);
		if (binding == null) return false;
		if (isLocal(binding)) return localFunction(binding);
		const value = classify(binding);
		// A builtin can re-enter a helper without its trusted callback arguments.
		return value?.kind === 'helper' && activeHelpers.get(value.fn) == null;
	}

	// These builtins may invoke their second argument synchronously. A static
	// replacement string or JSON property list is data, not a page callback.
	// If the second argument might be a callback, require one that can move.
	function safeSecondArgument(args) {
		if (args[0]?.type === 'SpreadElement') return false;
		let arg = unwrap(args[1]);
		if (callable(arg)) return true;
		if (arg.type === 'Identifier') {
			const binding = bindingOf(arg);
			if (binding === null) return arg.name === 'undefined';
			const info = binding && declarations.get(binding);
			if (info?.kind !== 'var' || info.path !== undefined || binding.reassigned) return false;
			arg = unwrap(info.init);
		}
		return (
			arg?.type === 'Literal' ||
			arg?.type === 'TemplateLiteral' ||
			arg?.type === 'ArrayExpression' ||
			(arg?.type === 'MemberExpression' && eventRead(arg) !== null)
		);
	}

	// A function passed to a builtin runs inside the region; a same-module
	// helper passed by name is scanned like a call.
	function callbackArgument(argument) {
		const node = unwrap(argument);
		if (node?.type === 'Identifier') {
			const binding = bindingOf(node);
			const value = binding && !isLocal(binding) ? classify(binding) : null;
			if (value?.kind === 'helper') return helper(value.fn, node.name, null, binding);
		}
		return scan(argument);
	}

	function fn(node) {
		if (node.async || node.generator) return false;
		const savedJumps = facts.jumps;
		const savedReturns = facts.returns;
		facts.jumps = 0;
		try {
			return node.params.every(pattern) && scan(node.body);
		} finally {
			facts.jumps = savedJumps;
			facts.returns = savedReturns;
		}
	}

	// A same-module function the region calls moves with it. Its own
	// declarations are local to it; what it reads from the component joins the
	// region's inputs.
	// `args` are the call's arguments, or null when a builtin calls the helper
	// once per element.
	function helper(node, name, args, declared) {
		// Reuse a scan only if every callback it could rely on still moves.
		// An argument spread makes positions after it unknown.
		let callbacks = null;
		if (args !== null) {
			for (let i = 0; i < node.params.length && i < args.length; i++) {
				if (args[i].type === 'SpreadElement') break;
				if (node.params[i].type === 'Identifier' && callbackInput(args[i]))
					(callbacks ??= new Set()).add(i);
			}

			// Recheck earlier method uses when a later call supplies new arguments.
			const calls = (facts.helperCalls ??= new Map());
			const prior = calls.get(node);
			if (prior === undefined) calls.set(node, { args: [args], methods: null });
			else {
				prior.args.push(args);
				if (prior.methods?.some(({ index, name }) => pageArgument(args, index, name, 0)))
					return false;
			}
		}
		const active = activeHelpers.get(node);
		if (active !== undefined) {
			facts.recursion = true;
			if (active !== null) for (const index of active) if (!callbacks?.has(index)) return false;
			return true;
		}
		const scope = functionScopes.get(node);
		const items = [];
		node.params.forEach((param, index) => {
			const argument = args === null ? (index === 0 ? true : null) : args[index];
			const root = argument === true ? null : argument && rootOf(argument);
			const binding = root && bindingOf(root);
			if (param.type === 'Identifier' && (argument === true || (binding && perItem(binding))))
				items.push(lookup(scope, param.name));
		});
		for (const item of items) facts.perItem.add(item);
		activeHelpers.set(node, callbacks);
		ranges.push([node.start, node.end]);
		try {
			if (!fn(node)) return false;
		} finally {
			ranges.pop();
			activeHelpers.delete(node);
			for (const item of items) facts.perItem.delete(item);
		}
		facts.carried.set(name, declared);
		return true;
	}

	// The collection whose length bounds a loop: `rows` in `rows.length - 1`,
	// `Math.min(rows.length, limit)` or a local holding either; null otherwise.
	function boundCollection(bound, depth = 0) {
		bound = unwrap(bound);
		if (
			bound?.type === 'MemberExpression' &&
			(memberName(bound) === 'length' || memberName(bound) === 'size')
		)
			return bound.object;
		const parts =
			bound?.type === 'BinaryExpression'
				? [bound.left, bound.right]
				: bound?.type === 'CallExpression'
					? bound.arguments
					: [];
		for (const part of parts) {
			const collection = boundCollection(part, depth);
			if (collection !== null) return collection;
		}
		const binding = bound?.type === 'Identifier' && depth < 4 ? bindingOf(bound) : null;
		const info = binding && declarations.get(binding);
		return info?.kind === 'var' && !binding.reassigned
			? boundCollection(info.init, depth + 1)
			: null;
	}

	function loop(node) {
		facts.jumps++;
		try {
			if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
				if (
					node.await ||
					!scan(node.right) ||
					!pattern(node.left.declarations?.[0]?.id ?? node.left)
				)
					return false;
				if (node.left.type !== 'VariableDeclaration' && !write(node.left)) return false;
				if (isText(node.right)) facts.text = true;
				if (node.type === 'ForOfStatement' && unwrap(node.right)?.type === 'ArrayExpression')
					return scan(node.body);
				return scanLevel(node.right, 'for', node.body, node.start, node.end);
			}
			if (node.type === 'ForStatement') {
				if (!scan(node.init) || !scan(node.test) || !scan(node.update)) return false;
				const test = unwrap(node.test);
				const bound =
					test?.type === 'BinaryExpression' && /[<>]/.test(test.operator)
						? unwrap(test.right)
						: null;
				// A loop to a literal bound runs a fixed number of times.
				if (bound !== null && isLiteralNumber(bound)) return scan(node.body);
				const collection = bound === null ? null : boundCollection(bound);
				// A loop to a number the region reads computes; one to a length walks data.
				const counters =
					bound !== null && collection === null && node.init?.type === 'VariableDeclaration'
						? node.init.declarations.map((decl) => lookup(nodeScopes.get(decl), decl.id.name))
						: [];
				if (bound !== null && collection === null) facts.counted = true;
				if (collection !== null && isText(collection)) facts.text = true;
				for (const counter of counters) facts.counters.add(counter);
				try {
					return scanLevel(collection, 'for', node.body, node.start, node.end);
				} finally {
					for (const counter of counters) facts.counters.delete(counter);
				}
			}
			// A `while` loop over a regular expression's matches walks text.
			if (!scan(node.test)) return false;
			let exec = false;
			(function find(part) {
				if (part?.type === 'CallExpression' && memberName(unwrap(part.callee) ?? {}) === 'exec')
					exec = true;
				else if (part && !FUNCTIONS.has(part.type)) for (const child of children(part)) find(child);
			})(node.test);
			if (exec) facts.text = true;
			return scanLevel(null, 'while', node.body, node.start, node.end);
		} finally {
			facts.jumps--;
		}
	}

	function hasWork(result) {
		return (
			result.maxDepth > 0 ||
			result.sort ||
			result.bytes ||
			result.json ||
			result.heavy !== null ||
			result.recursion
		);
	}

	// The nodes the current site's window search may still visit, and the nodes
	// the last scanned region visited.
	let searchLeft = searchBudget;
	let scanned = 0;

	// Scan a candidate region, a run of statements or one expression, with the
	// declarations from `start` on local to it.
	function scanRegion(nodes, wholeBody, start = nodes[0].start) {
		facts = newFacts();
		ranges = [[start, nodes.at(-1).end]];
		const ok = nodes.every(scan) && (wholeBody || !facts.returns);
		const result = facts;
		facts = null;
		scanned = BUDGET - result.budget;
		return ok ? result : null;
	}

	// Whether a function's code, or any function it can reach, may have work:
	// a loop, an iterator, a sort, JSON, a typed array or a heavy package, or a
	// call cycle that makes a call recursive.
	const reaches = new Map();
	function functionFacts(fnNode) {
		let facts = reaches.get(fnNode);
		if (facts === undefined) {
			const into = { work: false, bindings: new Set() };
			for (const param of fnNode.params) syntaxPattern(param, into);
			syntax(fnNode.body, into);
			facts = { work: into.work, bindings: into.bindings, calls: new Set() };
			for (const binding of into.bindings) {
				const callee = declaredFunction(binding);
				if (callee !== null) facts.calls.add(callee);
			}
			reaches.set(fnNode, facts);
		}
		return facts;
	}

	const mayWork = new Map();
	function functionMayWork(fnNode) {
		const known = mayWork.get(fnNode);
		if (known !== undefined) return known;
		// Depth-first over the functions reachable from this one: any work in
		// one of them, or a cycle among them, may make a scan find work. Every
		// function on the path to such a find reaches it too, and a function
		// whose calls were all visited without a find reaches nothing.
		const state = new Map([[fnNode, 1]]);
		const frames = [{ calls: [...functionFacts(fnNode).calls], next: 0, fn: fnNode }];
		let answer = functionFacts(fnNode).work;
		while (!answer && frames.length > 0) {
			const frame = frames.at(-1);
			if (frame.next === frame.calls.length) {
				// Everything it reaches was visited and found nothing.
				state.set(frame.fn, 2);
				mayWork.set(frame.fn, false);
				frames.pop();
				continue;
			}
			const next = frame.calls[frame.next++];
			const seen = state.get(next);
			const cached = mayWork.get(next);
			if (seen === 1 || cached === true) answer = true;
			else if (seen === undefined && cached === undefined) {
				const facts = functionFacts(next);
				state.set(next, 1);
				frames.push({ calls: [...facts.calls], next: 0, fn: next });
				answer = facts.work;
			}
		}
		if (answer) for (const frame of frames) mayWork.set(frame.fn, true);
		return answer;
	}

	// The bindings whose declaration a classification of `binding` can read: the
	// function a function binding names, or the initializer of the rest.
	const edgeCache = new Map();
	function bindingEdges(binding) {
		let edges = edgeCache.get(binding);
		if (edges === undefined) {
			const info = declarations.get(binding);
			const callee = declaredFunction(binding);
			if (callee !== null) edges = functionFacts(callee).bindings;
			else {
				const into = { work: false, bindings: new Set() };
				if (info?.kind === 'var' && info.init != null) syntax(info.init, into);
				else if (info?.kind === 'loop' && info.loop) syntax(info.loop.right, into);
				edges = into.bindings;
			}
			edgeCache.set(binding, edges);
		}
		return edges;
	}

	// Whether `roots`, or any binding they lead to, is part of a cycle that holds
	// a binding that is not a function. Classifying such a binding scans its
	// initializer, which reaches the binding again, so the answer is cached
	// from inside the cycle, and what a later scan finds depends on which
	// scan came first. What the graph reaches from a binding does not change,
	// so each binding's answer is kept.
	const leadsToCycle = new Set();
	const leadsToNone = new Set();
	function hasVariableCycle(roots) {
		const order = new Map();
		const low = new Map();
		const open = new Set();
		const stack = [];
		const frames = [];
		const visit = (binding) => {
			order.set(binding, order.size);
			low.set(binding, order.get(binding));
			stack.push(binding);
			open.add(binding);
			frames.push({ binding, edges: [...bindingEdges(binding)], next: 0 });
		};
		const finish = (cyclic) => {
			if (cyclic) for (const { binding } of frames) leadsToCycle.add(binding);
			return cyclic;
		};
		for (const root of roots) {
			if (leadsToCycle.has(root)) return finish(true);
			if (order.has(root) || leadsToNone.has(root)) continue;
			visit(root);
			while (frames.length > 0) {
				const frame = frames.at(-1);
				const { binding } = frame;
				if (frame.next < frame.edges.length) {
					const next = frame.edges[frame.next++];
					if (leadsToCycle.has(next)) return finish(true);
					if (leadsToNone.has(next)) continue;
					if (!order.has(next)) visit(next);
					else if (open.has(next)) low.set(binding, Math.min(low.get(binding), order.get(next)));
					continue;
				}
				frames.pop();
				if (frames.length > 0) {
					const parent = frames.at(-1).binding;
					low.set(parent, Math.min(low.get(parent), low.get(binding)));
				}
				if (low.get(binding) !== order.get(binding)) continue;
				const group = [];
				let member;
				do {
					member = stack.pop();
					open.delete(member);
					group.push(member);
				} while (member !== binding);
				if (
					(group.length > 1 || bindingEdges(binding).has(binding)) &&
					group.some((item) => declaredFunction(item) === null)
				) {
					for (const item of group) leadsToCycle.add(item);
					return finish(true);
				}
				// Everything this group reaches was completed without a cycle.
				for (const item of group) leadsToNone.add(item);
			}
		}
		return finish(false);
	}

	// Everything in `node`, all of it, that could give a scan work: it sets
	// `into.work` for work in the code itself and collects each binding the
	// code refers to. It may find work a scan never reaches, never the reverse.
	function syntax(node, into) {
		if (node == null) return;
		if (node.type.startsWith('TS') && !TRANSPARENT.has(node.type)) return;
		switch (node.type) {
			case 'Identifier': {
				const binding = bindingOf(node);
				if (!binding) return;
				const info = declarations.get(binding);
				if (info?.kind === 'import' && info.source && heavyPackage(info.source) !== null)
					into.work = true;
				if (info !== undefined) into.bindings.add(binding);
				return;
			}
			case 'ForStatement':
			case 'ForOfStatement':
			case 'ForInStatement':
			case 'WhileStatement':
			case 'DoWhileStatement':
				into.work = true;
				break;
			case 'CallExpression':
			case 'NewExpression': {
				const callee = unwrap(node.callee);
				if (callee?.type === 'MemberExpression') {
					const name = memberName(callee);
					const object = unwrap(callee.object);
					if (
						ITERATORS.has(name) ||
						NATIVE_SCANS.has(name) ||
						name === 'sort' ||
						name === 'toSorted' ||
						(object?.type === 'Identifier' && object.name === 'JSON')
					)
						into.work = true;
				} else if (
					node.type === 'NewExpression' &&
					callee?.type === 'Identifier' &&
					BYTE_TYPES.test(callee.name)
				)
					into.work = true;
				break;
			}
			case 'VariableDeclarator':
				syntaxPattern(node.id, into);
				syntax(node.init, into);
				return;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				// A function's facts are worked out once, whatever it is nested in.
				const inner = functionFacts(node);
				if (inner.work) into.work = true;
				for (const binding of inner.bindings) into.bindings.add(binding);
				return;
			}
			case 'CatchClause':
				syntaxPattern(node.param, into);
				syntax(node.body, into);
				return;
			case 'MemberExpression':
				syntax(node.object, into);
				if (node.computed) syntax(node.property, into);
				return;
			case 'Property':
				if (node.computed) syntax(node.key, into);
				syntax(node.value, into);
				return;
			default:
		}
		for (const child of children(node)) syntax(child, into);
	}

	// The defaults and computed keys inside a binding pattern.
	function syntaxPattern(node, into) {
		node = unwrap(node);
		if (node == null) return;
		if (node.type === 'AssignmentPattern') {
			syntaxPattern(node.left, into);
			syntax(node.right, into);
		} else if (node.type === 'RestElement') syntaxPattern(node.argument, into);
		else if (node.type === 'ArrayPattern')
			for (const item of node.elements) syntaxPattern(item, into);
		else if (node.type === 'ObjectPattern')
			for (const property of node.properties) {
				if (property.type === 'RestElement') syntaxPattern(property.argument, into);
				else {
					if (property.computed) syntax(property.key, into);
					syntaxPattern(property.value, into);
				}
			}
	}

	// A necessary test for a window of `statements` to be worth scanning: a
	// window that fails it cannot be both movable and have work, and scanning
	// every other window decides the rest. It returns a function of a window's
	// first statement and end, or null when every window may pass.
	//
	// Classifying a binding is cached for the site, and a classification that
	// leads back to itself caches from wherever a scan entered it. The scans
	// of such code differ by the order they run in, so a list with it scans
	// every window. Only the statements that move on their own are examined,
	// since no window holds another.
	//
	// A window's scan depends on which statements it holds only through the
	// declarations in them, which are local to it, and through the single
	// `return` a window may not hold unless it is the whole body. So:
	// - A write to a binding, and a use of one that cannot move on its own
	//   (not an input, constant, helper or heavy package), needs the statement
	//   that declares it in the window. A binding declared outside the list
	//   can never be in a window.
	// - Work comes from the statements' own code, or from a helper whose
	//   declaration the window leaves out, since a declaration in the window
	//   is not entered at its calls.
	function windowFilterOf(statements, body, movable) {
		// A list with no cycle through a value classifies the same wherever a scan
		// starts, so what the filter classifies stays cached. A chain of bindings
		// too long for the stack leaves the search unfiltered, and drops what the
		// failed classification left in the cache.
		const added = [];
		classifiedSince = added;
		try {
			return buildWindowFilter(statements, body, movable);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			for (const binding of added) classified.delete(binding);
			return null;
		} finally {
			classifiedSince = null;
		}
	}

	function buildWindowFilter(statements, body, movable) {
		const count = statements.length;
		const indexOf = (pos) => {
			let low = 0;
			let high = count - 1;
			while (low <= high) {
				const mid = (low + high) >> 1;
				if (pos < statements[mid].start) high = mid - 1;
				else if (pos >= statements[mid].end) low = mid + 1;
				else return mid;
			}
			return -1;
		};
		const low = Array.from({ length: count }, (_, index) => index);
		const high = low.slice();
		const never = new Array(count).fill(false);
		const returns = new Array(count).fill(false);
		const work = new Array(count).fill(false);
		// Each use of a function that may have work, with the statement that
		// declares it: (user, declaring statement).
		const uses = [];

		// Statement `index` is movable only in a window that holds the statement
		// declaring `binding`, which must be local to it.
		const needs = (binding, index) => {
			const pos = declarations.get(binding)?.pos;
			if (pos === undefined) return;
			const declaring = indexOf(pos);
			if (declaring === index) return;
			if (declaring === -1) never[index] = true;
			else {
				low[index] = Math.min(low[index], declaring);
				high[index] = Math.max(high[index], declaring);
			}
		};
		// A binding outside the window moves only as a helper or heavy package, a
		// callee aside, or as an input or constant, read as a value.
		const reads = (identifier, index, callee) => {
			const binding = bindingOf(identifier);
			if (!binding) return;
			const pos = declarations.get(binding)?.pos;
			if (pos === undefined || indexOf(pos) === index) return;
			const kind = classify(binding)?.kind;
			if (kind === 'helper' || kind === 'heavy') return;
			if (!callee && kind !== undefined) return;
			needs(binding, index);
		};
		const writes = (target, index) => {
			target = unwrap(target);
			if (target?.type !== 'Identifier' && target?.type !== 'MemberExpression') return;
			const root = target.type === 'Identifier' ? target : rootOf(target);
			const binding = root && bindingOf(root);
			if (!binding) return;
			// A call on a heavy package's namespace is not a write.
			if (target.type === 'Identifier' && classify(binding)?.kind === 'heavy') return;
			needs(binding, index);
		};

		const visit = (node, index) => {
			if (node == null) return;
			if (TRANSPARENT.has(node.type)) return visit(node.expression, index);
			if (node.type.startsWith('TS')) return;
			switch (node.type) {
				case 'Identifier':
					return reads(node, index, false);
				case 'MemberExpression':
					visit(node.object, index);
					if (node.computed) visit(node.property, index);
					return;
				case 'CallExpression':
				case 'NewExpression': {
					const callee = unwrap(node.callee);
					if (callee?.type === 'Identifier') reads(callee, index, true);
					else {
						visit(callee, index);
						if (
							node.type === 'CallExpression' &&
							callee?.type === 'MemberExpression' &&
							MUTATORS.has(memberName(callee))
						) {
							const object = unwrap(callee.object);
							if (object?.type === 'Identifier' || object?.type === 'MemberExpression')
								writes(object, index);
						}
					}
					for (const argument of node.arguments ?? []) visit(argument, index);
					return;
				}
				case 'AssignmentExpression':
					writes(node.left, index);
					return visit(node.right, index);
				case 'UpdateExpression':
					return writes(node.argument, index);
				case 'UnaryExpression':
					if (node.operator === 'delete') return writes(node.argument, index);
					return visit(node.argument, index);
				case 'Property':
					if (node.computed) visit(node.key, index);
					return visit(node.value, index);
				case 'VariableDeclarator':
					return visit(node.init, index);
				case 'ArrowFunctionExpression':
				case 'FunctionExpression':
				case 'FunctionDeclaration':
					return visit(node.body, index);
				case 'CatchClause':
					return visit(node.body, index);
				case 'ForOfStatement':
				case 'ForInStatement':
					visit(node.right, index);
					return visit(node.body, index);
				case 'ReturnStatement':
					return visit(node.argument, index);
				case 'Literal':
				case 'TemplateElement':
				case 'ClassDeclaration':
				case 'ClassExpression':
				case 'LabeledStatement':
				case 'WithStatement':
				case 'TaggedTemplateExpression':
				case 'AwaitExpression':
				case 'YieldExpression':
				case 'ThisExpression':
				case 'Super':
				case 'MetaProperty':
				case 'ImportExpression':
					return;
				default:
					if (node.type.startsWith('JSX')) return;
					for (const child of children(node)) visit(child, index);
			}
		};
		// A `return` outside every nested function.
		const returning = (node) => {
			if (node == null || FUNCTIONS.has(node.type)) return false;
			if (node.type.startsWith('TS') && !TRANSPARENT.has(node.type)) return false;
			if (node.type === 'ReturnStatement') return true;
			for (const child of children(node)) if (returning(child)) return true;
			return false;
		};

		// Windows hold only statements that move on their own.
		const found = statements.map((statement, index) => {
			const into = { work: false, bindings: new Set() };
			if (movable[index]) syntax(statement, into);
			return into;
		});
		if (hasVariableCycle(new Set(found.flatMap((into) => [...into.bindings])))) return null;

		for (let index = 0; index < count; index++) {
			if (!movable[index]) continue;
			visit(statements[index], index);
			returns[index] = returning(statements[index]);
			work[index] = found[index].work;
			for (const binding of found[index].bindings) {
				const callee = declaredFunction(binding);
				if (callee === null || !functionMayWork(callee)) continue;
				const declaring = indexOf(declarations.get(binding).pos);
				if (declaring === -1) work[index] = true;
				else if (declaring !== index) uses.push([index, declaring]);
			}
		}

		// Range minimum and maximum over the statements' reach, for windows as long
		// as the longest run of statements that move.
		let longest = 0;
		for (let index = 0, run = 0; index < count; index++) {
			run = movable[index] ? run + 1 : 0;
			longest = Math.max(longest, run);
		}
		const levels = [{ low, high }];
		for (let span = 1; span * 2 <= longest; span *= 2) {
			const last = levels.at(-1);
			const next = { low: [], high: [] };
			for (let index = 0; index + span * 2 <= count; index++) {
				next.low.push(Math.min(last.low[index], last.low[index + span]));
				next.high.push(Math.max(last.high[index], last.high[index + span]));
			}
			levels.push(next);
		}
		const prefix = (flags) => {
			const sums = [0];
			for (const flag of flags) sums.push(sums.at(-1) + (flag ? 1 : 0));
			return sums;
		};
		const blocked = prefix(never);
		const returned = prefix(returns);
		const nextWork = new Array(count + 1).fill(Infinity);
		for (let index = count - 1; index >= 0; index--)
			nextWork[index] = work[index] ? index : nextWork[index + 1];
		// The first user at or after `start` of a function declared before it, and
		// the last user before `end` of one declared at or after it. Each index
		// takes the first range to reach it, in the order that makes that the best.
		const firstUse = new Array(count + 1).fill(Infinity);
		const lastUse = new Array(count + 1).fill(-1);
		const sweep = (ranges, assign) => {
			const next = Array.from({ length: count + 2 }, (_, index) => index);
			const find = (index) => {
				while (next[index] !== index) {
					next[index] = next[next[index]];
					index = next[index];
				}
				return index;
			};
			for (const [low, high, user] of ranges)
				for (let at = find(low); at <= high; at = find(at)) {
					assign(at, user);
					next[at] = at + 1;
				}
		};
		sweep(
			uses
				.filter(([user, declaring]) => declaring < user)
				.sort((a, b) => a[0] - b[0])
				.map(([user, declaring]) => [declaring + 1, user, user]),
			(at, user) => (firstUse[at] = user),
		);
		sweep(
			uses
				.filter(([user, declaring]) => declaring > user)
				.sort((a, b) => b[0] - a[0])
				.map(([user, declaring]) => [user + 1, declaring, user]),
			(at, user) => (lastUse[at] = user),
		);

		return (start, end) => {
			if (blocked[end] !== blocked[start]) return false;
			if (returned[end] !== returned[start] && !(body && start === 0 && end === count))
				return false;
			const size = end - start;
			const level = 31 - Math.clz32(size);
			const row = levels[level];
			const other = end - (1 << level);
			if (Math.min(row.low[start], row.low[other]) < start) return false;
			if (Math.max(row.high[start], row.high[other]) >= end) return false;
			return nextWork[start] < end || firstUse[start] < end || lastUse[end] >= start;
		};
	}

	// The largest movable region among `statements`, descending into the
	// branches of a statement that cannot move even with the statements before
	// it. A loop that cannot move is not entered: a worker call per iteration
	// costs more. `anchor` is null for a list of statements, or the statement
	// a list of expressions belongs to; `braced` is whether that statement's
	// list is a block's body. A region records the statement the move puts the
	// worker call before.
	function bestRegion(statements, body, anchor = null, braced = true) {
		let best = null;
		// Deeper loop nesting first, then the larger span.
		const consider = (candidate) => {
			if (
				candidate !== null &&
				(best === null ||
					candidate.result.maxDepth > best.result.maxDepth ||
					(candidate.result.maxDepth === best.result.maxDepth && candidate.span > best.span))
			)
				best = candidate;
		};
		let windowFilter = null;
		let filtered = false;
		const movable = statements.map((statement) => {
			const result = scanRegion([statement], true, statements[0].start);
			return result !== null;
		});
		for (let first = 0; first < statements.length;) {
			if (!movable[first]) {
				for (const part of branches(statements[first])) {
					consider(
						part.list
							? bestRegion(part.nodes, false, null, part.braced)
							: bestRegion(part.nodes, false, anchor ?? statements[first], braced),
					);
				}
				first++;
				continue;
			}
			let end = first;
			while (end + 1 < statements.length && movable[end + 1]) end++;
			// The longest window of the run that moves and has work worth moving. A
			// shorter window can have work a longer one lacks, since a declaration it
			// leaves out makes a call reach the helper's body, so each window scans on
			// its own. Scanning all of them costs the cube of the run's length, so a
			// window that cannot both move and have work is not scanned (see
			// windowFilterOf), which leaves the answer as it was. The site's search
			// budget stays as a bound for the windows that pass: past it, a run
			// scans only its whole length and windows of up to three statements.
			if (end > first && !filtered) {
				filtered = true;
				windowFilter = windowFilterOf(statements, body, movable);
			}
			if (checkWindows && windowFilter !== null) {
				for (let size = end - first + 1; size > 0; size--)
					for (let start = first; start + size - 1 <= end; start++) {
						if (windowFilter(start, start + size)) continue;
						const wholeBody = body && start === 0 && start + size === statements.length;
						const result = scanRegion(statements.slice(start, start + size), wholeBody);
						if (result !== null && hasWork(result))
							throw new Error('window filter skipped a movable window');
					}
			}
			search: for (let size = end - first + 1; size > 0; size--) {
				if (searchLeft <= 0 && size > 3 && size < end - first + 1) size = 3;
				for (let start = first; start + size - 1 <= end; start++) {
					if (windowFilter !== null && !windowFilter(start, start + size)) continue;
					const nodes = statements.slice(start, start + size);
					const wholeBody = body && start === 0 && start + size === statements.length;
					const result = scanRegion(nodes, wholeBody);
					searchLeft -= scanned;
					if (result === null || !hasWork(result)) continue;
					consider({
						nodes,
						result,
						wholeBody,
						span: nodes.at(-1).end - nodes[0].start,
						statement: anchor ?? nodes[0],
						braced,
					});
					break search;
				}
			}
			first = end + 1;
		}
		return best;
	}

	// Smaller candidates inside a statement that cannot move: the branches of
	// an `if`, `try` or block, which are lists of statements, and the
	// arguments and initializers it computes.
	function branches(statement) {
		const node = unwrap(statement);
		const list = (nodes, braced = true) => ({ nodes, list: true, braced });
		const value = (expression) => ({ nodes: [expression], list: false, braced: true });
		switch (node?.type) {
			case 'BlockStatement':
				return [list(node.body)];
			case 'IfStatement':
				return [node.consequent, node.alternate]
					.filter(Boolean)
					.map((branch) =>
						branch.type === 'BlockStatement' ? list(branch.body) : list([branch], false),
					)
					.concat([value(node.test)]);
			case 'TryStatement':
				return [node.block.body, node.handler?.body.body, node.finalizer?.body]
					.filter(Boolean)
					.map((body) => list(body));
			case 'ExpressionStatement':
				return branches(node.expression);
			case 'ReturnStatement':
				return node.argument ? [value(node.argument), ...branches(node.argument)] : [];
			case 'VariableDeclaration':
				return node.declarations.filter((decl) => decl.init).map((decl) => value(decl.init));
			case 'CallExpression':
				return node.arguments
					.filter((argument) => argument.type !== 'SpreadElement' && !FUNCTIONS.has(argument.type))
					.map(value);
			case 'AssignmentExpression':
				return [value(node.right)];
			default:
				return [];
		}
	}

	function describe(region, siteName, fnNode) {
		const first = region.nodes[0].loc.start.line;
		const last = region.nodes.at(-1).loc.end.line;
		if (region.wholeBody && siteName) {
			return `The ${siteName} at ${lines(fnNode.loc.start.line, fnNode.loc.end.line)}`;
		}
		const only = region.nodes.length === 1 ? unwrap(region.nodes[0]) : null;
		const what = LOOPS.has(only?.type) ? 'loop' : 'code';
		return `The ${what} at ${lines(first, last)}${siteName ? ` in the ${siteName}` : ''}`;
	}

	// The verdict on a region: the advice the long-task warning gives, and
	// whether moving it would free the page. It also records the region's
	// `inputs`, each with the reads it stands for, and `params`, the
	// export's parameter for each.
	function note(region, siteName, fnNode, kind) {
		const result = region.result;
		// One parameter per value read, or per property read of an object
		// read only through its properties.
		const inputs = [];
		for (const [key, entry] of result.inputs) {
			const { name, fields } = entry;
			if (typeof key === 'string') {
				inputs.push({ text: key, name, collection: false, binding: null, field: null, entry });
			} else if (fields === null) {
				const id = `b${key.id}`;
				const collection = [...result.collections].some(
					(item) => item === id || item.startsWith(`${id}.`),
				);
				inputs.push({ text: name, name, collection, binding: key, field: null, entry });
			} else {
				for (const field of fields)
					inputs.push({
						text: `${name}.${field}`,
						name: field,
						collection: result.collections.has(`b${key.id}.${field}`),
						binding: key,
						field,
						entry,
					});
			}
		}
		const names = inputs.map((item) => item.text);
		const params = [];
		for (const item of inputs) {
			let param = item.name;
			for (let n = 2; params.includes(param); n++) param = `${item.name}${n}`;
			params.push(param);
		}
		region.inputs = inputs;
		region.params = params;
		const reads = names.length === 0 ? 'reads no component values' : `reads only ${list(names)}`;
		const carried = [...result.carried]
			.filter(
				([name, binding]) => !names.includes(name) && declarations.get(binding).kind !== 'import',
			)
			.map(([name]) => name);
		const withPart = carried.length > 0 ? `, with ${list(carried)},` : '';
		const read =
			kind === RENDER ? `, read with \`use()\`${siteName ? ' in place of `useMemo`' : ''}` : '';
		const takes = params.length === 0 ? 'no arguments' : `\`(${params.join(', ')})\``;
		const exportText = `a \`module worker\` export that takes ${takes}${read}`;
		const subject = describe(region, siteName, fnNode);
		const collections = inputs.filter((item) => item.collection).map((item) => item.text);
		const queries = inputs.filter((item) => !item.collection).map((item) => item.text);
		const win = (reason) => ({
			text: `${subject} ${reads}, and can move${withPart} to ${exportText}. A worker helps here: ${reason}.`,
			helps: true,
		});
		const lose = (reason) => {
			const keep =
				collections.length > 0 && queries.length > 0
					? ` Keep ${list(collections)} in the worker instead, in the module state of a block that is not \`pooled\`, so each call sends only ${list(queries)}.`
					: ' Make the work cheaper or split it up.';
			return {
				text: `${subject} ${reads}, and could move${withPart} to ${exportText}, but a worker would not help: ${reason}.${keep}`,
				helps: false,
			};
		};
		if (result.bytes)
			return win(
				'pass the buffers with `transfer()` from `octane/worker` so they move instead of being copied',
			);
		if (result.heavy !== null)
			return win(`\`${result.heavy}\` does its work on text, which costs little to copy`);
		if (result.text) return win('text costs little to copy, so the work outweighs the copy');
		if (result.maxDepth >= 2 && result.innerLookup !== null) {
			const scanned = result.innerLookup.name ? `\`${result.innerLookup.name}\`` : 'a collection';
			const outer = result.outer ? ` of \`${result.outer}\`` : '';
			const index = `${subject} scans ${scanned} once for each item${outer}, so its work grows with the product of their sizes. Index it once in a \`Set\` or \`Map\` before the loop, which makes the work one pass.`;
			return NATIVE_SCANS.has(result.innerLookup.kind)
				? { text: index, helps: false }
				: {
						text: `${index} Otherwise it can move${withPart} to ${exportText}, where the work outweighs the copy.`,
						helps: true,
					};
		}
		if (result.maxDepth >= 2)
			return win('the work grows faster than its input, so it outweighs the copy');
		if ((result.counted || result.recursion) && result.collections.size === 0)
			return win('its input is a number, so the work outweighs the copy');
		if (result.json && result.maxDepth === 0 && !result.sort)
			return lose(
				'copying the result back costs about as much as `JSON.parse` or `JSON.stringify` itself',
			);
		if (result.sort)
			return lose('copying object rows to a worker costs the page more than sorting them');
		return lose('copying object rows to a worker costs the page more than one pass over them');
	}

	function bodyStatements(node) {
		const body = node.body;
		return body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock' ? body.body : [body];
	}

	// A handler, effect, `useMemo` or render site: the timed call kind, the
	// line the warning names, the function, the node whose range selects it,
	// the name a local function is referred to by, and its region and verdict.
	function analyzeSite(kind, fnNode, siteName, line, anchor, reference) {
		let statements = bodyStatements(fnNode);
		// An async function's dispatch ends at its first await.
		if (fnNode.async) {
			const index = statements.findIndex(awaits);
			if (index !== -1) statements = statements.slice(0, index);
		}
		site = { kind, fn: fnNode };
		classified.clear();
		searchLeft = searchBudget;
		const block = fnNode.body.type === 'BlockStatement' || fnNode.body.type === 'JSXCodeBlock';
		const region =
			statements.length === 0 ? null : bestRegion(statements, !fnNode.async, null, block);
		site = null;
		const verdict = region === null ? null : note(region, siteName, fnNode, kind);
		return {
			kind,
			line,
			fn: fnNode,
			name: siteName,
			anchor,
			reference,
			region,
			text: verdict?.text ?? null,
			helps: verdict?.helps ?? false,
		};
	}

	function componentsOf() {
		const found = new Map();
		for (const statement of ast.body ?? []) {
			const declaration =
				statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
					? statement.declaration
					: statement;
			if (
				declaration?.type === 'FunctionDeclaration' &&
				/^[A-Z]/.test(declaration.id?.name ?? '')
			) {
				found.set(declaration, statement);
			} else if (declaration?.type === 'VariableDeclaration') {
				for (const decl of declaration.declarations ?? []) {
					if (!/^[A-Z]/.test(decl.id?.name ?? '')) continue;
					let init = unwrap(decl.init);
					if (init?.type === 'CallExpression' && callNames.get(init) === 'memo')
						init = unwrap(init.arguments[0]);
					if (FUNCTIONS.has(init?.type)) found.set(init, statement);
				}
			}
		}
		return found;
	}

	// The function a handler attribute or effect names: inline, or a local
	// function or `useCallback` it refers to.
	function functionOf(expression) {
		const node = unwrap(expression);
		if (FUNCTIONS.has(node?.type)) return node;
		const binding = node?.type === 'Identifier' ? bindingOf(node) : null;
		return binding ? declaredFunction(binding) : null;
	}

	const named = (expression) => {
		const node = unwrap(expression);
		return node?.type === 'Identifier' ? node : null;
	};
	const result = [];
	for (const [component, statement] of components) {
		const sites = [];
		// Handler attributes, and spreads that may carry some, per element line.
		const handlerLines = new Map();
		// Effect calls, built-in hook calls that run an effect, and custom hook
		// calls that may run effects of their own.
		let hooks = 0;
		const visit = (node, nested) => {
			const tag = node.type === 'JSXElement' ? node.openingElement.name : null;
			if (tag?.type === 'JSXIdentifier' && /^[a-z]/.test(tag.name)) {
				const line = node.loc.start.line;
				for (const attribute of node.openingElement.attributes) {
					const name = attribute.name?.type === 'JSXIdentifier' ? attribute.name.name : '';
					if (attribute.type !== 'JSXSpreadAttribute' && !/^on[A-Z]/.test(name)) continue;
					handlerLines.set(line, (handlerLines.get(line) ?? 0) + 1);
					const expression =
						attribute.value?.type === 'JSXExpressionContainer' ? attribute.value.expression : null;
					const handler = expression && functionOf(expression);
					if (handler)
						sites.push(
							analyzeSite(
								HANDLER,
								handler,
								`\`${name}\` handler`,
								line,
								node.openingElement,
								named(expression),
							),
						);
				}
			} else if (node.type === 'CallExpression' && !nested) {
				const hook = callNames.get(node);
				const callee = unwrap(node.callee);
				const name = callee?.type === 'MemberExpression' ? memberName(callee) : callee?.name;
				if (
					EFFECT_HOOKS.has(hook) ||
					CALLBACK_EFFECT_HOOKS.has(hook) ||
					(hook === undefined && /^use[A-Z0-9]/.test(name ?? ''))
				)
					hooks++;
				const callback =
					EFFECT_HOOKS.has(hook) || hook === 'useMemo' ? functionOf(node.arguments[0]) : null;
				const kind = hook === 'useMemo' ? RENDER : EFFECT;
				if (callback)
					sites.push(
						analyzeSite(
							kind,
							callback,
							`\`${hook}\` callback`,
							node.loc.start.line,
							node,
							named(node.arguments[0]),
						),
					);
			}
			for (const child of children(node)) visit(child, nested || FUNCTIONS.has(child.type));
		};
		visit(component.body, false);
		sites.push(analyzeSite(RENDER, component, null, component.loc.start.line, statement, null));
		result.push({ component, sites, handlerLines, hooks });
	}
	return {
		components: result,
		bindingOf,
		declarations,
		declaredFunction,
		resolve: (node, name) => lookup(nodeScopes.get(node), name),
	};
}
