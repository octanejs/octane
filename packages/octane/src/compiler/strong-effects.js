// Strong effect lifecycle proofs. The Strong visitor owns execution phases and
// state provenance; this policy owns the questions it asks about effect setup:
// which platform calls run their callback before the next paint, whether an
// asynchronous state update is cancelled or ignored by the returned cleanup,
// whether a platform resource acquired in setup is released, and which refs hold
// an element attached by an intrinsic element's `ref`. Identity comes from the
// shared lexical analysis, never from spelling. Nothing here annotates the
// parser tree or changes emitted code.

import { REF_HOOKS } from './hook-names.js';

export const STRONG_EFFECT_DATA_FETCH = 'OCTANE_STRONG_EFFECT_DATA_FETCH';
export const STRONG_EFFECT_HIDDEN_DEPENDENCY = 'OCTANE_STRONG_EFFECT_HIDDEN_DEPENDENCY';
export const STRONG_EFFECT_RESOURCE_LEAK = 'OCTANE_STRONG_EFFECT_RESOURCE_LEAK';

const TRANSPARENT = new Set([
	'ChainExpression',
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSInstantiationExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const SKIP_KEYS = new Set([
	'type',
	'start',
	'end',
	'loc',
	'range',
	'parent',
	'metadata',
	'comments',
	'tokens',
	'tsrx_tokens',
	'tsrx_keyword_tokens',
	'typeAnnotation',
	'returnType',
	'typeParameters',
]);
const CONTINUATIONS = new Set(['then', 'catch', 'finally']);
// Schedulers whose callback runs once, at a time setup chose, with no event of
// its own.
const DEFERRALS = new Set([
	'queueMicrotask',
	'setTimeout',
	'requestAnimationFrame',
	'requestIdleCallback',
]);
// `window`, `self` and `globalThis` name one object in a browser.
const GLOBAL_OBJECTS = new Set(['window', 'self', 'globalThis']);
const EVENT_TARGET_GLOBALS = new Set([
	...GLOBAL_OBJECTS,
	'document',
	'navigator',
	'screen',
	'visualViewport',
]);
const OBSERVERS = new Set([
	'ResizeObserver',
	'IntersectionObserver',
	'MutationObserver',
	'PerformanceObserver',
]);
const CLOSABLES = new Set(['WebSocket', 'EventSource', 'BroadcastChannel']);
const UNKNOWN = Symbol('unknown');

const HIDDEN_MESSAGE =
	'Strong mode does not allow effect setup to read a reassigned module variable. The variable hides the value from dependency inference and is shared by every instance. Keep the value in state, a prop, or context and read its snapshot, or move the non-reactive read into a useEffectEvent callback. Octane never double-invokes effects, so didInit guards are unnecessary.';
const FETCH_MESSAGES = {
	missing:
		'Strong mode requires cleanup for a state update that runs after an await or promise callback in an effect. Read asynchronous render data with use() or a query binding. For external synchronization, pass an AbortController signal to the request and abort it in the returned cleanup, or set a flag in the cleanup and check it before this update.',
	async:
		'Strong mode requires cleanup for a state update that runs after an await in an effect, but an async effect callback returns a promise instead of cleanup. Read asynchronous render data with use() or a query binding, or start the async work inside a synchronous effect whose returned cleanup aborts it or sets a flag checked before this update.',
	ineffective:
		'Strong mode requires the effect cleanup to cancel or ignore this asynchronous state update, but the returned cleanup does neither. Abort an AbortController whose signal is passed to the request, or set a flag in the cleanup and check it before this update, after the last await.',
};
// A layout snapshot measurement is checked like effect setup, but its return
// value is the snapshot, so the cleanup advice above does not apply to it.
const SNAPSHOT_MESSAGES = {
	fetch:
		'Strong mode does not allow a layout snapshot measurement to update state after an await or promise callback. Its return value is the snapshot, so it cannot return cleanup that cancels the update. Read asynchronous render data with use() or a query binding, or start the request in an effect whose returned cleanup aborts it.',
	leak: "Strong mode does not allow a layout snapshot measurement to acquire this platform resource. Its return value is the snapshot, not cleanup, so nothing can release it. Acquire the resource in an effect and release it in that effect's returned cleanup.",
};
const HANDLE_STORES = new Set(['=', '&&=', '??=', '||=']);
const LEAK_MESSAGES = {
	overwritten:
		'Strong mode found a loop that can overwrite a live resource handle. Release the previous resource before replacing its handle and release the final one in the returned cleanup.',
	listener:
		'Strong mode requires effect cleanup to remove this event listener. Keep the handler in a variable and pass it to removeEventListener in the returned cleanup, with the same capture option, or pass an AbortController signal in the listener options and abort it in cleanup.',
	property:
		'Strong mode requires effect cleanup to remove this event handler property. Assign null to it in the returned cleanup, or use addEventListener with a matching removeEventListener.',
	interval:
		'Strong mode requires effect cleanup to stop this interval. Keep the ID returned by setInterval and call clearInterval(id) in the returned cleanup.',
	loop: 'Strong mode requires effect cleanup to stop this self-rescheduling timer. Store every timer ID in one variable and cancel it with clearTimeout or cancelAnimationFrame in the returned cleanup.',
	observer:
		'Strong mode requires effect cleanup to disconnect this observer. Keep the observer in a variable and call disconnect() in the returned cleanup.',
	closable:
		'Strong mode requires effect cleanup to close this connection. Keep it in a variable and call close() in the returned cleanup.',
	watch:
		'Strong mode requires effect cleanup to stop this geolocation watch. Keep the ID returned by watchPosition and call navigator.geolocation.clearWatch(id) in the returned cleanup.',
};

function unwrap(node) {
	while (node && TRANSPARENT.has(node.type)) node = node.expression;
	return node;
}

function memberName(member) {
	if (member.computed !== true)
		return member.property?.type === 'Identifier' ? member.property.name : null;
	const property = unwrap(member.property);
	return property?.type === 'Literal' && typeof property.value === 'string' ? property.value : null;
}

function lookup(scope, name) {
	for (let current = scope; current; current = current.parent) {
		const binding = current.bindings.get(name);
		if (binding !== undefined) return binding;
	}
	return null;
}

function functionScopeOf(scope) {
	let current = scope;
	while (current && current.kind !== 'function' && current.kind !== 'module')
		current = current.parent;
	return current;
}

/**
 * @param {object} config
 * @param {object} config.analysis Shared lexical analysis from analyzeStrongHookBindings.
 * @param {(node: object, present?: (target: object) => boolean) => boolean} config.optionalChainCanSkip
 * @param {Map<object, string>} config.callNames Canonical Octane names for authored calls.
 * @param {(code: string, node: object, message: string) => void} config.report
 */
export function createStrongEffectPolicy({
	ast,
	analysis,
	callNames,
	optionalChainCanSkip,
	report,
}) {
	const { nodeScopes, declarators, functions } = analysis;
	let declaratorInfo = null;
	let functionNodes = null;
	let references = null;
	let flow = { segment: 0, controllers: null };
	let guards = null;
	let segments = 0;
	// Arguments of the local calls being visited, so a signal passed to a helper
	// parameter still identifies its AbortController.
	let frames = null;
	let cleanupSites = null;
	let parameterLists = null;
	const scans = new WeakMap();
	const activeScans = new Set();

	function parametersOf(fn) {
		if (parameterLists === null) {
			parameterLists = new Map();
			for (const record of functions) parameterLists.set(record.node, record.parameters ?? []);
		}
		return parameterLists.get(fn) ?? [];
	}

	function frameArgument(binding) {
		for (let frame = frames; frame !== null; frame = frame.next) {
			const index = frame.parameters.indexOf(binding);
			if (index !== -1) {
				const argument = frame.args?.[index];
				return argument?.type === 'SpreadElement' ? null : (argument ?? null);
			}
		}
		return null;
	}

	// undefined: not an analyzed reference; null: an unshadowed global.
	function bindingOf(identifier) {
		const scope = nodeScopes.get(identifier);
		return scope === undefined ? undefined : lookup(scope, identifier.name);
	}

	function declarator(binding) {
		if (declaratorInfo === null) {
			declaratorInfo = new Map();
			const collect = (pattern, decl, kind, path) => {
				if (pattern?.type === 'Identifier') {
					const scope = nodeScopes.get(decl);
					const binding = scope && lookup(scope, pattern.name);
					if (binding) declaratorInfo.set(binding, { decl, kind, path, pattern });
				} else if (pattern?.type === 'ObjectPattern' && path.length === 0) {
					for (const property of pattern.properties ?? []) {
						if (property.type !== 'Property') continue;
						const key = property.computed
							? unwrap(property.key)?.type === 'Literal'
								? unwrap(property.key).value
								: null
							: property.key?.name;
						if (typeof key === 'string') collect(property.value, decl, kind, [key]);
					}
				}
			};
			for (const { decl, kind } of declarators) collect(decl.id, decl, kind, []);
		}
		return declaratorInfo.get(binding) ?? null;
	}

	// The initializer of a binding that always holds it: const, or never reassigned.
	function stableInit(binding) {
		if (binding == null || binding.reassigned) return null;
		const info = declarator(binding);
		return info === null || info.path.length !== 0 ? null : unwrap(info.decl.init);
	}

	function stableInitOf(expression) {
		const node = unwrap(expression);
		return node?.type === 'Identifier' ? stableInit(bindingOf(node)) : null;
	}

	function functionOf(expression, depth = 0) {
		const node = unwrap(expression);
		if (FUNCTIONS.has(node?.type)) return node;
		if (node?.type !== 'Identifier' || depth > 8) return null;
		const binding = bindingOf(node);
		if (binding == null || binding.reassigned) return null;
		if (functionNodes === null) {
			functionNodes = new Map();
			for (const record of functions) {
				if (record.binding) functionNodes.set(record.binding, record.node);
			}
		}
		return functionNodes.get(binding) ?? functionOf(stableInit(binding), depth + 1);
	}

	// A canonical source key for a receiver, handle, or handler. Stable aliases
	// resolve to what they alias, so `const el = ref.current` names `ref.current`.
	function keyOf(expression, checkInit = false, depth = 0) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const binding = bindingOf(node);
			if (binding === undefined) return null;
			if (binding === null) return GLOBAL_OBJECTS.has(node.name) ? 'g:window' : `g:${node.name}`;
			if (checkInit && !varInitialized(binding, node)) return null;
			// A helper parameter names the argument of the call being visited.
			const argument = !binding.reassigned && depth < 8 ? frameArgument(binding) : null;
			if (argument !== null) {
				const key = keyOf(argument, checkInit, depth + 1);
				if (key !== null) return key;
			}
			if (!binding.reassigned && depth < 8) {
				const info = declarator(binding);
				const init = info === null ? null : unwrap(info.decl.init);
				if (init?.type === 'Identifier' || init?.type === 'MemberExpression') {
					const base = keyOf(init, checkInit, depth + 1);
					if (base !== null) return info.path.length === 0 ? base : memberKey(base, info.path[0]);
				}
			}
			return `b${binding.id}`;
		}
		if (node?.type === 'MemberExpression') {
			const property = memberName(node);
			const object = property === null ? null : keyOf(node.object, checkInit, depth);
			return object === null ? null : memberKey(object, property);
		}
		return null;
	}

	// A property of the global object names the global itself, whether it is
	// read as `window.name` or destructured as `const { name } = window`.
	function memberKey(object, property) {
		if (object === 'g:window') return GLOBAL_OBJECTS.has(property) ? object : `g:${property}`;
		return `${object}.${property}`;
	}

	function staticValue(expression, depth = 0, checkInit = false) {
		const node = unwrap(expression);
		if (node?.type === 'Literal') return node.value;
		if (node?.type === 'Identifier') {
			const binding = bindingOf(node);
			if (node.name === 'undefined' && binding === null) return undefined;
			if (depth >= 8 || binding == null) return UNKNOWN;
			if (checkInit && !varInitialized(binding, node)) return UNKNOWN;
			// A helper parameter holds the argument of the call being visited.
			return staticValue(frameArgument(binding) ?? stableInit(binding), depth + 1, checkInit);
		}
		if (node?.type === 'UnaryExpression') {
			if (node.operator === 'void') return undefined;
			const argument = staticValue(node.argument, depth, checkInit);
			if (argument === UNKNOWN) return UNKNOWN;
			if (node.operator === '!') return !argument;
			if (node.operator === '-' && typeof argument === 'number') return -argument;
			if (node.operator === '+' && typeof argument === 'number') return argument;
		}
		return UNKNOWN;
	}

	// The operand a conditional or logical expression evaluates to when its
	// test or left operand is a known value, as in `null && pending`.
	function selected(node) {
		if (node.type === 'ConditionalExpression') {
			const test = staticValue(node.test);
			return test === UNKNOWN ? null : test ? node.consequent : node.alternate;
		}
		const left = staticValue(node.left);
		if (left === UNKNOWN) return null;
		const keepsLeft =
			node.operator === '??' ? left != null : node.operator === '&&' ? !left : Boolean(left);
		return keepsLeft ? node.left : node.right;
	}

	// Some value a conditional or logical expression can evaluate to passes `check`.
	function someResult(node, check, depth) {
		const only = selected(node);
		if (only !== null) return check(only, depth);
		return node.type === 'ConditionalExpression'
			? check(node.consequent, depth) || check(node.alternate, depth)
			: check(node.left, depth) || check(node.right, depth);
	}

	// Awaiting the value may resume in a microtask, before the next paint: some
	// value it can evaluate to is a non-thenable or an already settled promise.
	function maySettle(expression, depth = 0) {
		const node = unwrap(expression);
		if (node == null) return true;
		switch (node.type) {
			case 'Literal':
			case 'TemplateLiteral':
			case 'UnaryExpression':
			case 'UpdateExpression':
			case 'BinaryExpression':
			case 'ArrowFunctionExpression':
			case 'FunctionExpression':
			case 'ClassExpression':
			case 'ArrayExpression':
			// Awaiting unwraps thenables, so an await result is never one.
			case 'AwaitExpression':
				return true;
			case 'ObjectExpression':
				return (node.properties ?? []).every(
					(property) =>
						property.type === 'Property' &&
						property.computed !== true &&
						(property.key?.name ?? property.key?.value) !== 'then',
				);
			case 'Identifier': {
				const binding = bindingOf(node);
				if (node.name === 'undefined' && binding === null) return true;
				if (binding != null && !varInitialized(binding, node)) return true;
				const init = depth < 8 ? stableInitOf(node) : null;
				return init !== null && maySettle(init, depth + 1);
			}
			case 'SequenceExpression':
				return maySettle(node.expressions?.at(-1), depth);
			case 'ConditionalExpression':
				return someResult(node, maySettle, depth);
			case 'LogicalExpression':
				// A falsy left operand of `&&` is the value, and it is never a thenable.
				return (
					(node.operator === '&&' && selected(node) === null) || someResult(node, maySettle, depth)
				);
			case 'CallExpression':
				return settledPromise(node);
			default:
				return false;
		}
	}

	// Where a `var` declarator has run on every path: the rest of the statement
	// list that holds it, the body of a loop whose head declares it, or the rest
	// of a `for` statement whose initializer does. Module code finishes before
	// any component runs. Elsewhere a hoisted `var` may still be undefined.
	let varRegions = null;
	function varInitialized(binding, reference) {
		const info = declarator(binding);
		if (info?.kind !== 'var') return true;
		if (varRegions === null) {
			varRegions = new Map();
			const mark = (statement, start, end) => {
				// `export var` declares in the module like a bare `var`.
				const declaration =
					statement?.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
				if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'var') return;
				for (const decl of declaration.declarations ?? []) {
					varRegions.set(decl, [start ?? decl.end, end]);
				}
			};
			const visit = (node, enclosingEnd) => {
				if (node == null || typeof node !== 'object') return;
				if (Array.isArray(node)) {
					for (const child of node) visit(child);
					return;
				}
				const list =
					node.type === 'SwitchCase'
						? node.consequent
						: Array.isArray(node.body)
							? node.body
							: null;
				if (list !== null) {
					// A bare block in a statement list must complete before its
					// siblings run. Don't extend through an if, loop or label.
					const end = enclosingEnd ?? node.end;
					for (const statement of list) {
						mark(statement, node.type === 'Program' ? node.start : null, end);
						visit(statement, statement.type === 'BlockStatement' ? end : undefined);
					}
				}
				if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
					mark(node.left, node.body?.start, node.body?.end);
				} else if (node.type === 'ForStatement') {
					mark(node.init, null, node.end);
				}
				for (const key in node) {
					if (node[key] !== list && !SKIP_KEYS.has(key) && !key.startsWith('_octane'))
						visit(node[key]);
				}
			};
			visit(ast);
		}
		const region = varRegions.get(info.decl);
		// A closure reads an outer var when invoked. Use the setup exit or
		// helper call in the owning function, regardless of declaration order.
		// Reads that copied a value in that same function keep their own site.
		if (cleanupSites && functionScopeOf(nodeScopes.get(reference)) !== binding.scope) {
			for (let site = cleanupSites; site; site = site.next) {
				if (functionScopeOf(nodeScopes.get(site.node)) === binding.scope) {
					reference = site.node;
					break;
				}
			}
		}
		return region !== undefined && reference.start >= region[0] && reference.end <= region[1];
	}

	// A promise that may settle without waiting on anything else.
	function maySettlePromise(expression, depth = 0) {
		const node = unwrap(expression);
		switch (node?.type) {
			case 'Identifier':
				return depth < 8 && maySettlePromise(stableInitOf(node), depth + 1);
			case 'SequenceExpression':
				return maySettlePromise(node.expressions?.at(-1), depth);
			case 'ConditionalExpression':
			case 'LogicalExpression':
				return someResult(node, maySettlePromise, depth);
			case 'CallExpression':
				return settledPromise(node);
			default:
				return false;
		}
	}

	function settledPromise(node) {
		const callee = unwrap(node.callee);
		if (callee?.type !== 'MemberExpression' || keyOf(callee.object) !== 'g:Promise') return false;
		const method = memberName(callee);
		return method === 'reject' || (method === 'resolve' && maySettle(node.arguments?.[0]));
	}

	function globalFunction(callee) {
		const node = unwrap(callee);
		const key = keyOf(node);
		return key?.startsWith('g:') && !key.includes('.') ? key.slice(2) : null;
	}

	function browserGlobal(expression) {
		const node = unwrap(expression);
		return node?.type === 'Identifier' && GLOBAL_OBJECTS.has(node.name) && bindingOf(node) === null;
	}

	// Only the receiver is bound. Extra call arguments can be ignored or forwarded
	// as data; they are not additional callbacks invoked by the scheduler.
	function boundScheduler(callee, args, depth = 0) {
		if (callee?.type === 'Identifier' && depth < 8) {
			const binding = bindingOf(callee);
			const init = stableInit(binding);
			if (init == null || init.end > callee.start || !varInitialized(binding, callee)) return null;
			return boundScheduler(init, args, depth + 1);
		}
		if (callee?.type !== 'CallExpression' || callee.optional || callee.arguments.length !== 1)
			return null;
		const method = unwrap(callee.callee);
		if (
			method?.type !== 'MemberExpression' ||
			method.optional ||
			memberName(method) !== 'bind' ||
			!browserGlobal(callee.arguments[0])
		)
			return null;
		const target = unwrap(method.object);
		const name =
			target.type === 'MemberExpression' && !target.optional && browserGlobal(target.object)
				? memberName(target)
				: target.type === 'Identifier' && bindingOf(target) === null
					? target.name
					: null;
		if (args[0]?.type === 'SpreadElement') return null;
		if ((name === 'queueMicrotask' || name === 'requestAnimationFrame') && args.length === 1)
			return name;
		if ((name === 'setTimeout' || name === 'requestIdleCallback') && args.length <= 2) return name;
		return null;
	}

	function signalController(expression, depth = 0) {
		const node = unwrap(expression);
		if (depth > 8) return null;
		if (node?.type === 'MemberExpression') {
			if (memberName(node) !== 'signal') return null;
			const object = unwrap(node.object);
			return object?.type === 'Identifier' ? controllerOf(bindingOf(object)) : null;
		}
		if (node?.type !== 'Identifier') return null;
		const binding = bindingOf(node);
		if (binding == null || binding.reassigned) return null;
		const argument = frameArgument(binding);
		if (argument !== null) return signalController(argument, depth + 1);
		const info = declarator(binding);
		const init = info === null ? null : unwrap(info.decl.init);
		if (info?.path.length === 1 && info.path[0] === 'signal' && init?.type === 'Identifier') {
			return controllerOf(bindingOf(init));
		}
		return info?.path.length === 0 ? signalController(init, depth + 1) : null;
	}

	// The AbortController a binding holds: one created by `new AbortController()`,
	// reached through stable aliases and the arguments of the helpers being visited.
	function controllerOf(binding, depth = 0) {
		if (binding == null || binding.reassigned || depth > 8) return null;
		const argument = frameArgument(binding);
		const source = unwrap(argument ?? stableInit(binding));
		if (source?.type === 'Identifier') return controllerOf(bindingOf(source), depth + 1);
		return argument === null &&
			source?.type === 'NewExpression' &&
			globalFunction(source.callee) === 'AbortController'
			? binding
			: null;
	}

	function signalsIn(node, into) {
		if (node == null || typeof node !== 'object') return into;
		if (Array.isArray(node)) {
			for (const child of node) into = signalsIn(child, into);
			return into;
		}
		if (FUNCTIONS.has(node.type)) return into;
		// A request can read the signal of a controller passed to it.
		const controller =
			signalController(node) ?? (node.type === 'Identifier' ? controllerOf(bindingOf(node)) : null);
		if (controller !== null) (into ??= new Set()).add(controller);
		for (const key in node) {
			if (SKIP_KEYS.has(key) || key.startsWith('_octane')) continue;
			// Member names and object keys are not references, as in `props.controller`.
			if (node.computed !== true && (key === 'property' || key === 'key')) continue;
			into = signalsIn(node[key], into);
		}
		return into;
	}

	// Controllers whose abort rejects the promise a continuation follows: the
	// request's own signal, or the signal of the request whose result it reads,
	// as in `(await fetch(url, { signal })).json()`. A value that may come from
	// either side of a conditional or logical expression keeps the shared ones.
	function requestControllers(expression, depth = 0) {
		const node = unwrap(expression);
		if (node == null || depth > 8) return null;
		switch (node.type) {
			case 'AwaitExpression':
				return requestControllers(node.argument, depth + 1);
			case 'SequenceExpression':
				return requestControllers(node.expressions?.at(-1), depth + 1);
			case 'ConditionalExpression':
			case 'LogicalExpression': {
				// A known test or left operand leaves only the operand it selects.
				const only = selected(node);
				if (only !== null) return requestControllers(only, depth + 1);
				return node.type === 'ConditionalExpression'
					? sharedControllers(
							requestControllers(node.consequent, depth + 1),
							requestControllers(node.alternate, depth + 1),
						)
					: sharedControllers(
							requestControllers(node.left, depth + 1),
							requestControllers(node.right, depth + 1),
						);
			}
			case 'Identifier': {
				const init = stableInitOf(node);
				return init === null ? null : requestControllers(init, depth + 1);
			}
			case 'CallExpression':
			case 'NewExpression': {
				const callee = unwrap(node.callee);
				const member = callee?.type === 'MemberExpression';
				// A .then chain follows the promise at its head.
				if (node.type === 'CallExpression' && member && CONTINUATIONS.has(memberName(callee))) {
					return requestControllers(callee.object, depth + 1);
				}
				let controllers = signalsIn(node.arguments, null);
				const receiver = member ? requestControllers(callee.object, depth + 1) : null;
				if (receiver !== null)
					for (const controller of receiver) (controllers ??= new Set()).add(controller);
				return controllers;
			}
			default:
				return null;
		}
	}

	function sharedControllers(left, right) {
		if (left === null || right === null) return null;
		let controllers = null;
		for (const controller of left) {
			if (right.has(controller)) (controllers ??= new Set()).add(controller);
		}
		return controllers;
	}

	// Paths that meet keep only the proofs they share. If any path yielded, the
	// joined code runs in a new segment, so earlier guards no longer hold.
	function joinFlow(left, right) {
		if (left === right) return left;
		// null is an impossible or completed path. Unlike an empty list
		// (undefined), it cannot invalidate the sibling's acquisitions.
		let resources = left.resources === null ? right.resources : left.resources;
		let other = right.resources === null ? left.resources : right.resources;
		while (resources && other && resources !== other) {
			if (resources.index > other.index) resources = resources.previous;
			else other = other.previous;
		}
		return {
			resources: resources === other ? resources : undefined,
			unreachableEntry: left.unreachableEntry && right.unreachableEntry,
			possible: left.possible === right.possible ? left.possible : undefined,
			afterExit: left.afterExit === right.afterExit ? left.afterExit : undefined,
			segment: left.segment === right.segment ? left.segment : ++segments,
			controllers: sharedControllers(left.controllers, right.controllers),
		};
	}

	// A branch-specific acquisition must not prove that any other handle
	// exists. Keep the tails lost at a conditional join as separate obligations.
	function joinBranches(left, right, test, before) {
		const joined = joinFlow(left, right);
		if (left === right) return joined;
		if (test && left.afterExit !== right.afterExit && joined.segment === before.segment) {
			// The common prefix still holds. Facts added by an inner return
			// apply only if the acquisition or exit identifies the outer arm.
			joined.afterExit = {
				token: { fork: test, yes: left.afterExit, no: right.afterExit, common: before.afterExit },
				next: before.afterExit,
			};
		}
		if (left.possible === right.possible && left.resources === right.resources) return joined;
		const possible = new Set();
		for (const branch of [left, right]) {
			if (branch.resources === null) continue;
			for (const r of branch.possible ?? []) possible.add(r);
			for (let r = branch.resources; r && r !== joined.resources; r = r.previous)
				possible.add({
					acquisition: r.acquisition,
					guards: withGuards(r.guards, branch.afterExit),
					conditional: branch.resources,
				});
		}
		if (possible.size) joined.possible = possible;
		return joined;
	}

	// Entry facts are for resource coverage only. They do not protect
	// asynchronous writes or imply that a later iteration will run.
	function firstIteration(node) {
		if (node.type === 'DoWhileStatement') return { runs: true };
		const list = unwrap(node.right);
		const empty = (value) => value?.type === 'ArrayExpression' && !value.elements.length;
		if (empty(list)) return { runs: false };
		if (
			node.type === 'ForOfStatement' &&
			list?.type === 'ArrayExpression' &&
			list.elements.some((item) => item?.type !== 'SpreadElement')
		)
			return { runs: true };
		let test = node.test;
		let truthy = true;
		if (list?.type === 'ConditionalExpression') {
			const yes = empty(list.consequent);
			const no = empty(list.alternate);
			if (yes && no) return { runs: false };
			if (yes || no) {
				test = list.test;
				truthy = no;
			}
		}
		const value = staticValue(test, 0, true);
		if (value !== UNKNOWN && Boolean(value) !== truthy) return { runs: false };
		if (!list && (!test || value !== UNKNOWN)) return { runs: true };
		return { test, truthy };
	}

	function contains(outer, inner) {
		return outer && inner && outer.start <= inner.start && inner.end <= outer.end;
	}

	function atMostOne(list, byValue) {
		list = unwrap(list);
		if (list?.type === 'Literal' && typeof list.value === 'string')
			return (
				list.value.length <= 1 ||
				(byValue && list.value.length === 2 && list.value.codePointAt(0) > 0xffff)
			);
		if (list?.type === 'ConditionalExpression')
			return atMostOne(list.consequent, byValue) && atMostOne(list.alternate, byValue);
		const entries = list?.elements ?? list?.properties;
		return entries && entries.length <= 1 && entries[0]?.type !== 'SpreadElement';
	}

	// Array forEach skips holes, unlike for-of. Don't infer a bound
	// from a mutable array alias or from an unknown spread.
	function eachCount(list) {
		list = unwrap(list);
		if (list.type === 'ConditionalExpression')
			return Math.max(eachCount(list.consequent), eachCount(list.alternate));
		if (list.type === 'CallExpression' || list.type === 'NewExpression') {
			const args = list.arguments;
			if (keyOf(list.callee) === 'g:Array.of')
				return args.some((arg) => arg.type === 'SpreadElement') ? Infinity : args.length;
			if (
				globalFunction(list.callee) === 'Array' &&
				args.length <= 1 &&
				args[0]?.type !== 'SpreadElement'
			)
				return !args.length || typeof staticValue(args[0]) === 'number' ? 0 : 1;
		}
		if (list.type !== 'ArrayExpression') return Infinity;
		let count = 0;
		for (const item of list.elements) {
			if (item?.type === 'SpreadElement') {
				const inner = unwrap(item.argument);
				if (inner.type !== 'ArrayExpression' || !atMostOne(inner)) return Infinity;
				count += inner.elements.length;
			} else if (item) count++;
			if (count > 1) return Infinity;
		}
		return count;
	}

	function eachCounter(fn, list, source) {
		// Map and Set pass a key in the position of the array index.
		if (source?.type === 'NewExpression' && ['Map', 'Set'].includes(globalFunction(source.callee)))
			return null;
		const binding = parametersOf(fn)[1];
		if (!binding || binding.reassigned) return null;
		const items = list.elements;
		const literal = items && !items.some((item) => item?.type === 'SpreadElement');
		const first = literal ? items.findIndex(Boolean) : 0;
		const last = literal ? items.findLastIndex(Boolean) : Infinity;
		return { index: true, binding, first, delta: 1, last };
	}

	// Only count a simple unit stride. Other tests may admit another iteration.
	function loopCounter(node, test) {
		if (test?.type !== 'BinaryExpression') return null;
		const update = unwrap(node.update);
		const step = unwrap(
			update?.expressions?.find((expr) => unwrap(expr)?.type === 'UpdateExpression') ??
				update ??
				test.left,
		);
		if (step?.type !== 'UpdateExpression') return null;
		const delta = step.operator === '++' ? 1 : -1;
		if (!(delta > 0 ? ['<', '<='] : ['>', '>=']).includes(test.operator)) return null;
		const binding = bindingOf(step.argument);
		if (!binding || (node.update && bindingOf(unwrap(test.left)) !== binding)) return null;
		const write = analysis.writes.get(binding);
		if (write?.end !== step.end || write.deferred || write.sites) return null;
		const start = staticValue(declarator(binding)?.decl.init, 0, true);
		const bound = staticValue(test.right, 0, true);
		if (!Number.isSafeInteger(start)) return null;
		const first = start + (!node.update && node.type !== 'DoWhileStatement' ? delta : 0);
		const last = Number.isSafeInteger(bound)
			? bound +
				(!node.update && !step.prefix ? delta : 0) -
				(test.operator.length === 1 ? delta : 0)
			: delta * Infinity;
		return { binding, first, last, delta };
	}

	// The iteration losing a handle cannot be the last. The iteration
	// replacing it cannot be the first. Only use comparisons true or false
	// throughout the corresponding range.
	function counterCondition(test, counter, replay) {
		const node = unwrap(test);
		if (counter.index && replay && bindingOf(aliasedValue(node)) === counter.binding) return true;
		if (counter.index && node.type === 'UnaryExpression' && node.operator === '!') {
			const value = counterCondition(node.argument, counter, replay);
			return value === UNKNOWN ? UNKNOWN : !value;
		}
		if (node.type === 'LogicalExpression' && node.operator !== '??') {
			const decisive = node.operator === '||';
			const a = counterCondition(node.left, counter, replay);
			const b = counterCondition(node.right, counter, replay);
			if (a === decisive || b === decisive) return decisive;
			return a === b ? a : UNKNOWN;
		}
		if (
			node.type !== 'BinaryExpression' ||
			bindingOf(counter.index ? aliasedValue(node.left) : unwrap(node.left)) !== counter.binding
		)
			return UNKNOWN;
		const value = staticValue(node.right, 0, true);
		if (!Number.isSafeInteger(value)) return UNKNOWN;
		const first = counter.first + (replay ? counter.delta : 0);
		const last = counter.last - (replay ? 0 : counter.delta);
		const min = Math.min(first, last);
		const max = Math.max(first, last);
		switch (node.operator) {
			case '===':
			case '!==':
				if (min !== max && value >= min && value <= max) return UNKNOWN;
				return (value === min) === (node.operator === '===');
			case '<':
				return max < value ? true : min >= value ? false : UNKNOWN;
			case '>':
				return min > value ? true : max <= value ? false : UNKNOWN;
			case '<=':
				return max <= value ? true : min > value ? false : UNKNOWN;
			case '>=':
				return min >= value ? true : max < value ? false : UNKNOWN;
			default:
				return UNKNOWN;
		}
	}

	// A particular index, or a unique value in a literal iterable, can't
	// select the same arm again. Duplicate values still can.
	function uniqueMatch(subject, test, repeat) {
		const binding = bindingOf(unwrap(subject));
		const value = staticValue(test, 0, true);
		if (!binding || value === UNKNOWN) return false;
		if (repeat.counter?.binding === binding) return true;
		const node = repeat.target.node;
		const list = unwrap(repeat.target.each ?? node.right);
		if (
			list?.type !== 'ArrayExpression' ||
			binding.reassigned ||
			(repeat.target.each
				? parametersOf(node)[0] !== binding
				: node.type !== 'ForOfStatement' ||
					!node.left.declarations ||
					declarator(binding)?.decl !== node.left.declarations[0])
		)
			return false;
		let found = false;
		for (const item of list.elements) {
			const candidate = staticValue(item, 0, true);
			if (candidate === UNKNOWN || (candidate === value && found)) return false;
			found ||= candidate === value;
		}
		return found;
	}

	function uniqueArm(test, truthy, repeat) {
		test = unwrap(test);
		if (test.operator === (truthy ? '&&' : '||'))
			return uniqueArm(test.left, truthy, repeat) || uniqueArm(test.right, truthy, repeat);
		return (
			test.operator === (truthy ? '===' : '!==') &&
			(uniqueMatch(test.left, test.right, repeat) || uniqueMatch(test.right, test.left, repeat))
		);
	}

	// Locate an acquisition at the call that ran it, or at the operation
	// itself when walking the innermost helper.
	function acquisitionSite(acquisition, caller) {
		let site = acquisition.node;
		for (let f = acquisition.frames; f && f.call !== caller; f = f.next) site = f.call;
		return site;
	}

	function checkOverwrites(record, target) {
		const { node } = target;
		const acquisitions =
			target.each && target.first
				? record.acquisitions.concat(target.acquisitions)
				: (target.acquisitions ?? record.acquisitions);
		let head = keyOf(node.left);
		if (node.left?.kind === 'var') {
			const decl = node.left.declarations[0];
			const scope = nodeScopes.get(decl);
			const binding = scope && decl.id.type === 'Identifier' && lookup(scope, decl.id.name);
			if (binding) head = `b${binding.id}`;
		}
		const list = unwrap(target.each ?? node.right);
		const source = target.each && aliasedValue(list);
		if (source?.type === 'ObjectExpression') return;
		const count = target.each && eachCount(list);
		if (count === 0) return;
		if (list?.properties?.length === 0 || list?.value === '' || firstIteration(node).runs === false)
			return;
		let test = unwrap(node.test);
		while (test?.type === 'SequenceExpression') test = unwrap(test.expressions.at(-1));
		const counter = target.each ? eachCounter(node, list, source) : loopCounter(node, test);
		const distance = counter && (counter.last - counter.first) * counter.delta;
		if (counter && distance < 0 && node.type !== 'DoWhileStatement') return;
		const once =
			count === 1 ||
			atMostOne(list, node.type === 'ForOfStatement') ||
			!staticValue(test, 0, true) ||
			(counter && distance <= 0);
		const sameHead =
			node.type === 'ForOfStatement' && list?.elements?.every((item) => keyOf(item) === head);
		let effect = record.callback?.kind === 'callback' ? record.callback.node : null;
		if (target.each && target.first && record.callback?.kind === 'callback-choice') {
			const site = acquisitionSite({ node: target.call, frames }, null);
			effect = record.callback.values.find((choice) => contains(choice.node, site))?.node;
		}
		let writes = target.first && effect ? scan(node).replaced : null;
		if (target.first && effect && target.callbacks) {
			writes = new Set(writes);
			for (const choices of target.callbacks.values())
				for (const fn of choices)
					if (fn) for (const key of scan(fn).replaced ?? []) writes.add(key);
		}
		for (let i = head || writes ? 0 : target.first; i < acquisitions.length; i++) {
			const acquisition = acquisitions[i];
			const prior = i < target.first;
			const origin = acquisitionSite(acquisition, prior ? null : frames?.call);
			const replaces = !sameHead && head === acquisition.handle;
			if (
				!acquisition.handle ||
				acquisition.kind === 'property' ||
				acquisition.overwritten ||
				(prior
					? !effect ||
						(effect !== record.callback.node && !contains(effect, origin)) ||
						(!replaces && !writes?.has(acquisition.handle))
					: !contains(node, origin))
			)
				continue;
			const setup = scan(prior ? effect : node);
			const resources = {
				acquisition,
				conditional: { acquisition },
				setup,
				acquisitions,
				liveHandle: acquisition.handle,
			};
			const repeat = {
				effect,
				target,
				counter: prior || once ? null : counter,
				once,
				prior,
				head: prior ? replaces : head === acquisition.handle,
			};
			if (
				!covers(
					acquisition,
					setup,
					record,
					resources,
					acquisition.guards,
					node,
					undefined,
					repeat,
					origin,
				)
			)
				acquisition.overwritten = true;
			if (target.each && !prior && acquisition.overwritten)
				report(STRONG_EFFECT_RESOURCE_LEAK, acquisition.node, LEAK_MESSAGES.overwritten);
		}
	}

	function containsAwait(node) {
		if (node == null || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some(containsAwait);
		if (FUNCTIONS.has(node.type)) return false;
		if (
			node.type === 'AwaitExpression' ||
			(node.type === 'ForOfStatement' && node.await === true)
		) {
			return true;
		}
		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane') && containsAwait(node[key]))
				return true;
		}
		return false;
	}

	// A composed signal is live only while every constituent is live. Record each
	// known controller so cleanup can abort any one of them to guard the write.
	function liveSignalGuards(guard, tokens) {
		const node = aliasedValue(guard.object);
		const callee = node?.type === 'CallExpression' && !node.optional ? unwrap(node.callee) : null;
		const inputs =
			!guard.optional &&
			callee?.type === 'MemberExpression' &&
			!callee.optional &&
			memberName(callee) === 'any' &&
			keyOf(callee.object) === 'g:AbortSignal'
				? unwrap(node.arguments?.[0])
				: null;
		for (const signal of inputs?.type === 'ArrayExpression' ? inputs.elements : [node]) {
			const controller = signalController(signal);
			if (controller !== null) (tokens ??= []).push({ controller, segment: flow.segment });
		}
		return tokens;
	}

	function guardTokens(test, truthy, tokens) {
		const node = unwrap(test);
		if (node?.type === 'UnaryExpression' && node.operator === '!') {
			return guardTokens(node.argument, !truthy, tokens);
		}
		if (node?.type === 'LogicalExpression') {
			if ((node.operator === '&&' && truthy) || (node.operator === '||' && !truthy)) {
				tokens = guardTokens(node.left, truthy, tokens);
				return guardTokens(node.right, truthy, tokens);
			}
			return tokens;
		}
		if (node?.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
			const left = staticValue(node.left);
			const literal = typeof left === 'boolean' ? left : staticValue(node.right);
			const equal = node.operator === '===' || node.operator === '==';
			if (typeof literal !== 'boolean') {
				const subject = unwrap(left === UNKNOWN ? node.left : node.right);
				const value = left === UNKNOWN ? literal : left;
				const loose = node.operator === '==' || node.operator === '!=';
				const other = value === UNKNOWN ? stableKey(node.right) : null;
				if (value === UNKNOWN && !other) return tokens;
				const key = keyOf(subject, true);
				const local = subject.type === 'Identifier' ? bindingOf(subject) : null;
				if (key === null || local?.reassigned) return tokens;
				(tokens ??= []).push({
					comparison: key,
					local,
					otherBinding: other && bindingOf(unwrap(node.right)),
					other,
					value: loose && value == null ? null : value,
					loose,
					matches: equal === truthy,
				});
				// Presence proves an optional operand runs, without proving
				// truthiness. Strict comparisons exclude just one nullish value.
				if (equal !== truthy && value == null) {
					tokens.push({
						presence: key,
						local,
						notNull: loose || value === null,
						defined: loose || value === undefined,
						segment: flow.segment,
					});
				}
				return tokens;
			}
			const subject = typeof left === 'boolean' ? node.right : node.left;
			const first = tokens?.length ?? 0;
			tokens = guardTokens(subject, equal === truthy ? literal : !literal, tokens);
			const comparison = stableKey(subject);
			if (comparison && (node.operator === '===' || node.operator === '!==')) {
				// A non-boolean label may be truthy without being strictly true.
				for (let i = first; i < (tokens?.length ?? 0); i++) tokens[i].booleanTest = true;
				(tokens ??= []).push({
					comparison,
					value: literal,
					matches: equal === truthy,
					loose: false,
				});
			}
			return tokens;
		}
		if (node?.type === 'Identifier') {
			const binding = bindingOf(node);
			if (binding) (tokens ??= []).push({ binding, ref: node, truthy, segment: flow.segment });
		} else if (!truthy && node?.type === 'MemberExpression' && memberName(node) === 'aborted') {
			return liveSignalGuards(node, tokens);
		} else if (node?.type === 'MemberExpression') {
			const key = keyOf(node);
			if (key !== null) (tokens ??= []).push({ key, truthy, segment: flow.segment });
		}
		return tokens;
	}

	function writtenGuard(key, live) {
		return key && (live?.setup?.properties.has(key) || live?.cleanup?.properties.has(key));
	}

	function stableKey(node) {
		return bindingOf(unwrap(node))?.reassigned ? null : keyOf(node, true);
	}

	// Direct entry uses strict equality. Default (or no match) excludes
	// every label, including those after default. A duplicate can only fall in.
	function switchEntries(node, record) {
		const entries = new Map();
		const seen = new Set();
		const misses = [];
		const input = staticValue(node.discriminant, 0, true);
		const written = (key) =>
			key?.includes('.') &&
			record?.callback?.kind === 'callback' &&
			scan(record.callback.node).properties.has(key);
		let fallback = null;
		for (const branch of node.cases) {
			if (!branch.test) {
				fallback = branch;
				continue;
			}
			const value = staticValue(branch.test, 0, true);
			if (value !== UNKNOWN && seen.has(value)) continue;
			if (input !== UNKNOWN && seen.has(input)) continue;
			if (value !== UNKNOWN) seen.add(value);
			const subject = input === UNKNOWN ? node.discriminant : branch.test;
			const literal = input === UNKNOWN ? value : input;
			const key = stableKey(subject);
			const other = literal === UNKNOWN ? stableKey(branch.test) : null;
			const tokens = [];
			if (key !== null && (literal !== UNKNOWN || other) && !written(key) && !written(other)) {
				const match = {
					comparison: key,
					value: literal,
					other,
					matches: true,
					loose: false,
					label: true,
				};
				tokens.push(match);
				misses.push({ ...match, matches: false });
				if (literal !== UNKNOWN) {
					guardTokens(subject, Boolean(literal), tokens);
					if (typeof literal !== 'boolean')
						for (let i = 1; i < tokens.length; i++) tokens[i].nonBoolean = true;
				}
			}
			if (input === UNKNOWN || value === UNKNOWN || input === value)
				entries.set(branch, { node, branch, tokens });
		}
		if (input === UNKNOWN || !seen.has(input))
			entries.set(fallback, { node, branch: fallback, tokens: misses });
		return entries;
	}

	function casePath(path, cases) {
		return { token: { cases }, next: path };
	}

	function everyCase(cases, excludes) {
		for (let arm = cases; arm; arm = arm.next) if (!excludes(arm)) return false;
		return true;
	}

	function caseGuards(arm) {
		if (arm.guards) return arm.guards;
		let path = null;
		for (const token of arm.tokens) path = { token, next: path };
		return (arm.guards = path);
	}

	function conflictingComparisons(a, b) {
		if (a.other || b.other)
			return a.other === b.other && a.loose === b.loose && a.matches !== b.matches;
		if (a.loose === b.loose && a.value === b.value) return a.matches !== b.matches;
		if (!a.loose && !b.loose) return a.matches && b.matches;
		const loose = a.loose ? a : b;
		const exact = a.loose ? b : a;
		return (
			loose.value === null &&
			!exact.loose &&
			exact.matches &&
			(exact.value == null) !== loose.matches
		);
	}

	function contradicts(tokens, known, live) {
		if (!tokens?.length) return false;
		for (let g = known; g; g = g.next) {
			if (g.token.cases) {
				// Earlier guards can rule out some entries to a shared arm.
				const tests = g.token.cases.next ? [...tokens] : tokens;
				if (tests !== tokens)
					for (let p = known; p; p = p.next)
						if (p.token.comparison || p.token.binding || p.token.key) tests.push(p.token);
				if (everyCase(g.token.cases, (arm) => contradicts(tests, caseGuards(arm), live)))
					return true;
				continue;
			}
			for (const token of tokens) {
				if (token.binding && g.token.assigned === token.binding && g.token.truthy !== token.truthy)
					return true;
				if (token.controller || token.presence || token.binding?.reassigned) continue;
				if ((token.booleanTest && g.token.nonBoolean) || (token.nonBoolean && g.token.booleanTest))
					continue;
				// Don't carry a property test across a visible write in setup or cleanup.
				if (writtenGuard(token.key ?? token.comparison, live) || writtenGuard(token.other, live))
					continue;
				if (token.comparison) {
					if (
						token.other &&
						token.other === g.token.comparison &&
						token.comparison === g.token.other &&
						token.loose === g.token.loose &&
						token.matches !== g.token.matches
					)
						return true;
					if (
						(live?.conditional || g.token.label || token.label) &&
						g.token.comparison === token.comparison &&
						conflictingComparisons(g.token, token)
					)
						return true;
					continue;
				}
				if (
					live?.conditional &&
					g.token.ref &&
					token.ref &&
					!g.token.binding.reassigned &&
					g.token.truthy !== token.truthy
				) {
					const key = keyOf(token.ref, true);
					if (key !== null && key === keyOf(g.token.ref, true)) {
						if (!writtenGuard(key, live)) return true;
						// Two aliases may still share one captured read.
						const source = aliasedValue(token.ref, true);
						if (source && source === aliasedValue(g.token.ref, true)) return true;
					}
				}
				if (
					g.token.binding === token.binding &&
					g.token.key === token.key &&
					// Only a stable binding keeps its setup value across cleanup.
					(g.token.segment === token.segment || (live && token.binding)) &&
					g.token.truthy !== token.truthy
				)
					return true;
			}
		}
		return false;
	}

	function excludedCase(arm, known, live) {
		for (let g = known; g; g = g.next) {
			if (
				g.token.cases?.node === arm.node &&
				everyCase(g.token.cases, (other) => other.branch !== arm.branch)
			)
				return true;
		}
		return contradicts(arm.tokens, known, live);
	}

	function nullableChoice(node) {
		if (node?.type !== 'ConditionalExpression') return null;
		if (staticValue(node.alternate) == null)
			return { test: node.test, truthy: true, value: unwrap(node.consequent) };
		if (staticValue(node.consequent) == null)
			return { test: node.test, truthy: false, value: unwrap(node.alternate) };
		return null;
	}

	// A repeated guard or a check for an absent handle can make an apparent
	// exit impossible. Narrow only the resource proof, never the async guards.
	function excludesResources(
		test,
		truthy,
		tokens = guardTokens(test, truthy, null),
		known = guards,
		live = null,
	) {
		if (contradicts(tokens, known, live)) return true;
		let node = unwrap(test);
		while (node?.type === 'UnaryExpression' && node.operator === '!') {
			node = unwrap(node.argument);
			truthy = !truthy;
		}
		if (live && node?.type === 'LogicalExpression' && node.operator !== '??') {
			for (let g = known; g; g = g.next) {
				if (
					g.token.cases?.next &&
					everyCase(g.token.cases, (arm) =>
						excludesResources(node, truthy, undefined, caseGuards(arm), live),
					)
				)
					return true;
			}
			const excluded = (part) => excludesResources(part, truthy, undefined, known, live);
			return (node.operator === '&&') === truthy
				? excluded(node.left) || excluded(node.right)
				: excluded(node.left) && excluded(node.right);
		}
		// Two nullable handles can be controlled by the same (or opposite)
		// predicate. Infer the other handle only from a known acquisition.
		if (live?.conditional && node?.type === 'Identifier') {
			const choice = nullableChoice(aliasedValue(node, true));
			if (
				choice &&
				live.acquisitions.some((a) => a.node === choice.value) &&
				contradicts(guardTokens(choice.test, truthy === choice.truthy, null), known, live)
			)
				return true;
		}
		if (node?.type === 'BinaryExpression' && ['==', '===', '!=', '!=='].includes(node.operator)) {
			const equal = node.operator === '==' || node.operator === '===';
			if (staticValue(node.right) == null) node = unwrap(node.left);
			else if (staticValue(node.left) == null) node = unwrap(node.right);
			else return false;
			if (equal) truthy = !truthy;
		}
		if (!truthy && live?.liveHandle && keyOf(node) === live.liveHandle) return true;
		if (truthy || node?.type !== 'Identifier') return false;
		// A conditional initializer does not name the call itself. On the
		// path that takes that arm, the owning variable holds its result.
		if (live?.conditional) {
			const key = keyOf(node, true);
			const write = analysis.writes.get(bindingOf(node));
			for (let r = live.conditional; key !== null && r; r = r.previous) {
				if (
					r.acquisition.kind !== 'property' &&
					r.acquisition.handle === key &&
					(!write || (!write.deferred && write.end <= r.acquisition.node.end))
				)
					return true;
			}
		}
		if (bindingOf(node)?.reassigned) return false;
		const source = aliasedValue(node, live !== null);
		if (source === null) return false;
		const key = keyOf(node, live !== null);
		for (let r = live ?? flow.resources; r; r = r.previous) {
			if (r.acquisition.handle != null && r.acquisition.node === source) return true;
			if (key !== null && r.acquisition.target === key) return true;
		}
		return false;
	}

	function pushGuard(test, truthy) {
		const saved = guards;
		const tokens = guardTokens(test, truthy, null);
		if (flow.resources && excludesResources(test, truthy, tokens, exitGuards()))
			flow = { ...flow, resources: null, possible: undefined };
		// Check these predicates once at the exit against each acquisition.
		if (flow.possible) guards = { token: { test, truthy }, next: guards };
		if (tokens !== null) for (const token of tokens) guards = { token, next: guards };
		return saved;
	}

	// Statements after `if (test) return;` run only when the test was false.
	function statementGuard(statement, exits) {
		if (statement?.type !== 'IfStatement') return;
		const consequentExits = exits(statement.consequent);
		const alternateExits = statement.alternate != null && exits(statement.alternate);
		if (consequentExits === alternateExits) return;
		const saved = pushGuard(statement.test, !consequentExits);
		// A fallthrough can outlive this block's lexical guard stack.
		if (flow.resources || flow.possible || flow.afterExit)
			flow = { ...flow, afterExit: withGuards(flow.afterExit, guards, saved) };
	}

	// A yield resumes in a later segment, protected only by its own request.
	function continue_(expression) {
		flow = {
			segment: ++segments,
			resources: flow.resources,
			unreachableEntry: flow.unreachableEntry,
			possible: flow.possible,
			controllers: expression == null ? null : requestControllers(expression),
		};
	}

	// --- cleanup scanning ----------------------------------------------------

	// What a cleanup does synchronously: flags it assigns, controllers it aborts,
	// listeners it removes, handles it clears, and objects it disposes.
	function emptyCleanup() {
		return {
			flags: new Map(),
			aborted: new Set(),
			removed: [],
			cleared: new Set(),
			disposed: new Set(),
			properties: new Map(),
		};
	}

	function mergeCleanup(result, child) {
		for (const [binding, values] of child.flags) {
			let target = result.flags.get(binding);
			if (target === undefined) result.flags.set(binding, (target = new Set()));
			for (const value of values) target.add(value);
		}
		for (const value of child.aborted) result.aborted.add(value);
		result.removed.push(...child.removed);
		for (const value of child.cleared) result.cleared.add(value);
		for (const value of child.disposed) result.disposed.add(value);
		for (const [key, node] of child.properties) result.properties.set(key, node);
	}

	// A helper called from cleanup is scanned with its call's arguments, so its
	// parameters name what the caller passed. Only unframed scans are cached.
	// `outer` holds the frames a cleanup closed over, such as the arguments of
	// the helper call that returned it.
	function scan(fn, args = null, outer = null) {
		const parameters = args === null ? [] : parametersOf(fn);
		const framed = parameters.length !== 0;
		const cacheable = !framed && outer === null && frames === null;
		if (cacheable && scans.has(fn)) return scans.get(fn);
		if (activeScans.has(fn)) return emptyCleanup();
		const result = emptyCleanup();
		// Cache first: a cleanup helper cycle then sees a partial result.
		if (cacheable) scans.set(fn, result);
		activeScans.add(fn);
		const enclosingFrames = frames;
		if (outer !== null) frames = outer;
		if (framed) frames = { parameters, args, next: frames };
		let branched = false;
		const visit = (node) => {
			if (node == null || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			if (FUNCTIONS.has(node.type) || node.type === 'ClassBody') return;
			if (
				node.type === 'IfStatement' ||
				node.type === 'SwitchStatement' ||
				node.type === 'ConditionalExpression' ||
				node.type === 'LogicalExpression' ||
				node.type === 'ReturnStatement' ||
				node.optional === true
			)
				branched = true;
			if (node.type === 'AssignmentExpression') {
				const left = unwrap(node.left);
				if (node.operator === '=' || node.operator === '&&=')
					(result.replaced ??= new Set()).add(keyOf(left));
				if (node.operator === '=' && left?.type === 'Identifier') {
					const binding = bindingOf(left);
					const value = staticValue(node.right);
					if (binding) {
						let values = result.flags.get(binding);
						if (values === undefined) result.flags.set(binding, (values = new Set()));
						values.add(value === UNKNOWN ? UNKNOWN : Boolean(value));
					} else if (binding === null) {
						result.properties.set(keyOf(left), left);
					}
				} else if (left?.type === 'MemberExpression') {
					const key = keyOf(left);
					if (key !== null) result.properties.set(key, left);
				}
			} else if (node.type === 'VariableDeclaration' && node.kind === 'var') {
				for (const decl of node.declarations)
					if (decl.init) (result.replaced ??= new Set()).add(ownerKey(unwrap(decl.init)));
			} else if (node.type === 'CallExpression') {
				const callee = unwrap(node.callee);
				const inline = functionOf(callee);
				if (inline !== null && inline !== fn && inline.async !== true && !inline.generator) {
					const child = scan(inline, node.arguments ?? []);
					mergeCleanup(result, child);
					if (child.replaced)
						for (const key of child.replaced) (result.replaced ??= new Set()).add(key);
					// Only a completed scan has a body. Don't link back to a
					// partial cached result when helpers call one another.
					if (child.body || child.writeBody) {
						if (child.body) branched = true;
						(result.calls ??= new Map()).set(node, child);
					}
				}
				const name = globalFunction(callee);
				if (
					name === 'clearInterval' ||
					name === 'clearTimeout' ||
					name === 'cancelAnimationFrame'
				) {
					const key = keyOf(node.arguments?.[0]);
					if (key !== null) result.cleared.add(key);
				} else if (name === 'removeEventListener') {
					result.removed.push({
						target: 'g:window',
						type: eventType(node.arguments?.[0]),
						handler: keyOf(node.arguments?.[1]),
						capture: captureOf(node.arguments?.[2]),
					});
				} else if (callee?.type === 'MemberExpression') {
					const method = memberName(callee);
					const object = keyOf(callee.object);
					if (method === 'abort') {
						const receiver = unwrap(callee.object);
						const controller =
							receiver?.type === 'Identifier' ? controllerOf(bindingOf(receiver)) : null;
						if (controller !== null) result.aborted.add(controller);
					} else if (method === 'removeEventListener' && object !== null) {
						result.removed.push({
							target: object,
							type: eventType(node.arguments?.[0]),
							handler: keyOf(node.arguments?.[1]),
							capture: captureOf(node.arguments?.[2]),
						});
					} else if (method === 'clearWatch' && object === 'g:navigator.geolocation') {
						const key = keyOf(node.arguments?.[0]);
						if (key !== null) result.cleared.add(key);
					} else if (
						(method === 'disconnect' || method === 'unobserve' || method === 'close') &&
						object !== null
					) {
						result.disposed.add(object);
					}
				}
			}
			// A path check scans one operation after walking its operands.
			if (node === fn && (node.type === 'CallExpression' || node.type === 'AssignmentExpression'))
				return;
			for (const key in node) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) visit(node[key]);
			}
		};
		try {
			visit(FUNCTIONS.has(fn.type) ? fn.body : fn);
			if ((branched || result.replaced) && FUNCTIONS.has(fn.type)) {
				if (branched) result.body = fn.body;
				else result.writeBody = fn.body;
				result.frames = frames;
			}
		} finally {
			frames = enclosingFrames;
			activeScans.delete(fn);
		}
		return result;
	}

	// On the path still owing a release, the signal isn't aborted, a
	// connection isn't closed, and an installed property still has its handler.
	function liveCondition(test, acquisition, depth = 0) {
		const node = aliasedValue(test, true);
		if (!node || depth > 8) return UNKNOWN;
		if (node.type === 'UnaryExpression' && node.operator === '!') {
			const value = liveCondition(node.argument, acquisition, depth + 1);
			return value === UNKNOWN ? UNKNOWN : !value;
		}
		if (
			functionOf(node) ||
			node.type === 'ObjectExpression' ||
			node.type === 'ArrayExpression' ||
			node.type === 'NewExpression'
		)
			return true;
		if (
			acquisition.signal &&
			node.type === 'MemberExpression' &&
			memberName(node) === 'aborted' &&
			signalController(node.object) === acquisition.signal
		)
			return false;
		if (node.type === 'BinaryExpression' && ['==', '===', '!=', '!=='].includes(node.operator)) {
			const equal = node.operator === '==' || node.operator === '===';
			const a = keyOf(node.left, true);
			const b = keyOf(node.right, true);
			if (
				acquisition.kind === 'property' &&
				acquisition.handler &&
				acquisition.handle &&
				((a === acquisition.handle && b === acquisition.handler) ||
					(b === acquisition.handle && a === acquisition.handler))
			)
				return equal;
			const receiver = acquisition.target ?? acquisition.handle;
			if (receiver && (a === receiver + '.readyState' || b === receiver + '.readyState')) {
				const left = a === receiver + '.readyState';
				const other = left ? b : a;
				const state = aliasedValue(left ? node.left : node.right);
				const connection = aliasedValue(state?.object);
				const type = connection?.type === 'NewExpression' && globalFunction(connection.callee);
				if (
					(type === 'WebSocket' || type === 'EventSource') &&
					(other === `g:${type}.CLOSED` || other === receiver + '.CLOSED')
				)
					return !equal;
			}
		}
		return staticValue(node);
	}

	function carryGuards(path, entry, site) {
		function visible(binding) {
			let scope = nodeScopes.get(site);
			while (scope && scope !== binding.scope) scope = scope.parent;
			return scope && !contains(site, declarator(binding)?.decl);
		}
		let carried = entry;
		for (let g = path; g && g !== entry; g = g.next) {
			const { token } = g;
			const binding =
				token.assigned ??
				token.binding ??
				(token.comparison && token.local) ??
				bindingOf(unwrap(token.cases?.node.discriminant));
			if (!binding || (!token.assigned && binding.reassigned) || !visible(binding)) continue;
			const other = token.otherBinding;
			if (token.other && (!other || other.reassigned || !visible(other))) continue;
			carried = { token, next: carried };
		}
		return carried;
	}

	// Follow only paths still holding this resource. Undefined means none
	// continue. If both arms continue, retain just their common entry guards.
	function covers(
		acquisition,
		cleanup,
		record,
		resources,
		entry,
		site,
		budget,
		repeat,
		origin = acquisition.node,
	) {
		if (!repeat && !released(acquisition, cleanup, record)) return false;
		if (!repeat && !cleanup.body) return true;
		if (!resources.conditional && cleanup.properties.size) resources = { ...resources, cleanup };
		// Shared helpers can form a diamond at every call. Bound replays for
		// one acquisition and retain the aggregate match beyond that limit.
		budget ??= { remaining: 64 };
		if (--budget.remaining < 0) return true;
		let missedReturn = false;
		let breaks;
		let loop;
		let testing = false;
		let replay = false;
		const helper = repeat && cleanup !== resources.setup;
		function afterAcquisition(write) {
			if (!repeat) return false;
			if (!origin || replay) return true;
			if (!helper && repeat.prior)
				return contains(repeat.target.node, write) && (testing || write.start >= origin.end);
			return testing || write.start >= origin.end;
		}
		// An enclosing store runs after its operands. It must keep the
		// value acquired by the operand, even if the store starts earlier.
		function replacesValue(write, value, path) {
			const acquiring = !testing && !replay && contains(value, origin);
			if (!acquiring && !afterAcquisition(write)) return false;
			while ((value = unwrap(value))) {
				if (acquiring && value === acquisition.node) return false;
				if (acquiring && value === origin) {
					const body = functionOf(value.callee)?.body;
					if (contains(body, origin)) return true;
					const last = body?.type === 'BlockStatement' ? body.body.at(-1) : body;
					value = last?.type === 'ReturnStatement' ? last.argument : last;
				} else if (value.type === 'SequenceExpression') {
					value = value.expressions.at(-1);
				} else if (value.type === 'AssignmentExpression' && value.operator === '=') {
					value = value.right;
				} else if (value.type === 'ConditionalExpression') {
					const known = selected(value);
					if (acquiring && contains(value.consequent, origin)) value = value.consequent;
					else if (acquiring && contains(value.alternate, origin)) value = value.alternate;
					else if (known) value = known;
					else if (excludesResources(value.test, false, undefined, path, resources))
						value = value.consequent;
					else if (excludesResources(value.test, true, undefined, path, resources))
						value = value.alternate;
					else return true;
				} else if (value.type === 'LogicalExpression') {
					const known = selected(value);
					if (acquiring && contains(value.right, origin)) value = value.right;
					else if (known) value = known;
					else if (value.operator !== '&&') value = value.left;
					else if (excludesResources(value.left, false, undefined, path, resources))
						value = value.right;
					else return true;
				} else return keyOf(value) !== acquisition.handle;
			}
			return true;
		}
		const returns = repeat ? [] : null;
		function canSkip(operation, path) {
			return optionalChainCanSkip(operation, (target) => {
				const node = unwrap(target);
				if (!aliasedValue(node, true)) return false;
				const key = keyOf(node, true);
				if (key === 'g:window') return true;
				if (key !== null && (key === acquisition.handle || key === acquisition.target)) return true;
				let defined = false;
				let notNull = false;
				for (let g = path; g; g = g.next) {
					if (g.token.presence !== key) continue;
					if (
						g.token.segment !== flow.segment &&
						!(g.token.local && g.token.local === bindingOf(node))
					)
						continue;
					defined ||= g.token.defined;
					notNull ||= g.token.notNull;
					if (defined && notNull) return true;
				}
				if (
					node.type === 'Identifier' &&
					acquisition.signal &&
					controllerOf(bindingOf(node)) === acquisition.signal
				)
					return true;
				// A matching platform release method exists on the live resource.
				if (target === operation.callee && released(acquisition, scan(operation), record))
					return true;
				const value = liveCondition(node, acquisition);
				return value !== UNKNOWN
					? value != null
					: excludesResources(node, false, undefined, path, resources);
			});
		}
		function branch(test, yes, no, path) {
			if (replay) {
				if (contains(yes, origin) && uniqueArm(test, true, repeat)) return walk(no, path);
				if (contains(no, origin) && uniqueArm(test, false, repeat)) return walk(yes, path);
			}
			const indexed = repeat?.counter ? counterCondition(test, repeat.counter, replay) : UNKNOWN;
			if (repeat && !replay) {
				if (contains(yes, origin)) return indexed === false ? undefined : walk(yes, path);
				if (contains(no, origin)) return indexed === true ? undefined : walk(no, path);
			}
			const value = indexed === UNKNOWN ? liveCondition(test, acquisition) : indexed;
			if (value !== UNKNOWN) return walk(value ? yes : no, path);
			function arm(node, truthy) {
				const tokens = guardTokens(test, truthy, null);
				if (excludesResources(test, truthy, tokens, path, resources)) return undefined;
				let guarded = path;
				for (const token of tokens ?? []) guarded = { token, next: guarded };
				return walk(node, guarded);
			}
			const left = arm(yes, true);
			const right = arm(no, false);
			return left === undefined ? right : right === undefined ? left : path;
		}
		function walk(node, path, labels) {
			node = unwrap(node);
			if (path === undefined || !node || FUNCTIONS.has(node.type)) return path;
			if (repeat && node.type === 'ExpressionStatement') {
				const write = unwrap(node.expression);
				if (write.type === 'AssignmentExpression' && write.operator === '=') {
					const assigned = bindingOf(unwrap(write.left));
					const value = staticValue(write.right);
					const writes = analysis.writes.get(assigned);
					const scope = repeat.target.node;
					// Writes after the loop, including in returned cleanup, cannot
					// change the next iteration. Check inline helper writes too.
					if (
						typeof value === 'boolean' &&
						(helper || contains(scope, write)) &&
						writes &&
						writes.end !== Infinity &&
						resources.setup.flags.get(assigned)?.size === 1 &&
						(!helper || !writes.sites) &&
						!writes.sites?.some((end) => end !== write.end && scope.start < end && end <= scope.end)
					)
						path = { token: { assigned, truthy: value }, next: path };
				}
			}
			// A previous handle's release cannot dispose of this acquisition.
			if (
				(cleanup === resources.setup || helper) &&
				!testing &&
				!replay &&
				node.end <= origin?.start
			)
				return path;
			if (Array.isArray(node)) {
				for (const child of node) {
					path = walk(child, path);
					if (path === undefined) break;
				}
				return path;
			}
			switch (node.type) {
				case 'BlockStatement':
					return walk(node.body, path);
				case 'TryStatement': {
					if (!repeat) break;
					if (!replay && contains(node.finalizer, origin)) return walk(node.finalizer, path);
					const exits = new Map();
					if (node.finalizer) {
						exits.set(returns, returns.length);
						if (breaks) exits.set(breaks, breaks.length);
						for (let target = loop; target; target = target.outer) {
							exits.set(target.breaks, target.breaks.length);
							exits.set(target.continues, target.continues.length);
						}
					}
					const inCatch = !replay && contains(node.handler, origin);
					const normal = inCatch ? undefined : walk(node.block, path);
					const caught =
						node.handler && (replay || !contains(node.block, origin))
							? walk(node.handler.body, path)
							: undefined;
					const next = normal === undefined ? caught : caught === undefined ? normal : path;
					// Even a labeled jump across several loops executes finally.
					// Join the new exits so each finalizer is only walked once.
					let joined = next;
					for (const [pending, first] of exits) {
						if (pending.length === first) {
							exits.delete(pending);
							continue;
						}
						joined = joined === undefined && pending.length === first + 1 ? pending[first] : path;
						pending.length = first;
					}
					const live = walk(node.finalizer, joined);
					if (live !== undefined) for (const pending of exits.keys()) pending.push(live);
					return next === undefined ? undefined : live;
				}
				case 'LabeledStatement':
					(labels ??= []).push(node.label.name);
					return walk(node.body, path, labels);
				case 'ForStatement':
				case 'ForInStatement':
				case 'ForOfStatement':
				case 'WhileStatement':
				case 'DoWhileStatement': {
					// For immediate disposal, follow the iteration that acquired
					// the resource. A continue skips the rest of that iteration.
					if (cleanup !== resources.setup && !helper) break;
					const prior = repeat?.prior && repeat.target.node === node;
					if (prior) {
						// The iterable is evaluated before the first head assignment.
						const { runs, test, truthy } = firstIteration(node);
						if (
							runs === false ||
							(test && excludesResources(test, truthy, undefined, path, resources))
						)
							return undefined;
						path = walk(node.right ?? node.init, path);
						if (node.type !== 'DoWhileStatement') path = walk(node.test, path);
						if (path === undefined) return undefined;
						if (repeat.head) {
							repeat.overwritten = true;
							return undefined;
						}
					}
					const tail = !prior && repeat?.target.node === node && !contains(node.body, origin);
					const inside = prior || tail || contains(node.body, origin);
					if (
						!inside &&
						!loop &&
						!helper &&
						!(repeat?.prior && contains(node.body, repeat.target.call ?? repeat.target.node))
					)
						break;
					const outer = breaks;
					const runs = inside || firstIteration(node).runs;
					if (runs === false) return path;
					breaks = runs ? [] : [path];
					loop = { labels, breaks, continues: [], outer: loop };
					const normal = tail && !replay ? path : walk(node.body, path);
					if (normal !== undefined) loop.continues.push(normal);
					const next = loop.continues.length > 1 ? path : loop.continues[0];
					testing = !tail || replay;
					const updated = walk(node.update, next);
					if (node.update) testing = true;
					const tested = walk(node.test, updated);
					testing = false;
					if (
						repeat?.target.node === node &&
						!replay &&
						!prior &&
						!repeat.once &&
						tested !== undefined &&
						!excludesResources(node.test, true, undefined, tested, resources)
					) {
						// Carry only stable bindings across the back edge. Loop
						// items and switch labels may differ on the next pass.
						const stable = carryGuards(tested, null, node);
						replay = true;
						if (repeat.head) repeat.overwritten = true;
						else walk(node, stable, labels);
					}
					if (tested !== undefined) breaks.push(tested);
					const result = breaks.length > 1 ? path : breaks[0];
					breaks = outer;
					loop = loop.outer;
					return result;
				}
				case 'SwitchStatement': {
					path = walk(node.discriminant, path);
					if (path === undefined) return path;
					const entries = switchEntries(node);
					if (replay) {
						for (let g = entry; g; g = g.next) {
							const arm = g.token.cases;
							if (
								arm?.node === node &&
								!arm.next &&
								arm.branch?.test &&
								uniqueMatch(node.discriminant, arm.branch.test, repeat)
							)
								entries.delete(arm.branch);
						}
					}
					const reachable = (arm) => arm && !excludedCase(arm, path, resources);
					// Search evaluates the tests in order, skipping default. Only
					// the prefix through the first possible match always runs.
					for (const branch of node.cases) {
						if (!branch.test) continue;
						path = walk(branch.test, path);
						if (path === undefined) return path;
						if (reachable(entries.get(branch))) break;
					}
					const outer = breaks;
					breaks = [];
					if (reachable(entries.get(null))) breaks.push(path);
					let falling;
					for (const branch of node.cases) {
						const arm = entries.get(branch);
						if (reachable(arm)) falling = falling === undefined ? casePath(path, arm) : path;
						falling = walk(branch.consequent, falling);
					}
					if (falling !== undefined) breaks.push(falling);
					const next = breaks.length > 1 ? path : breaks[0];
					breaks = outer;
					return next;
				}
				case 'BreakStatement':
				case 'ContinueStatement': {
					let target = loop;
					if (node.label)
						while (target && !target.labels?.includes(node.label.name)) target = target.outer;
					const exits =
						node.type === 'ContinueStatement'
							? target?.continues
							: node.label
								? target?.breaks
								: breaks;
					if (!exits) return repeat ? undefined : path;
					exits.push(path);
					return undefined;
				}
				case 'SequenceExpression':
				case 'TemplateLiteral':
					return walk(node.expressions, path);
				case 'TaggedTemplateExpression':
					return walk(node.quasi, walk(node.tag, path));
				case 'ArrayExpression':
					return walk(node.elements, path);
				case 'ObjectExpression':
					return walk(node.properties, path);
				case 'Property':
					return walk(node.value, node.computed ? walk(node.key, path) : path);
				case 'MemberExpression':
					path = walk(node.object, path);
					return node.computed && !canSkip(node, path) ? walk(node.property, path) : path;
				case 'NewExpression':
					return walk(node.arguments, walk(node.callee, path));
				case 'VariableDeclaration':
					for (const decl of node.declarations) {
						path = walk(decl.init, path);
						if (
							repeat &&
							path !== undefined &&
							node.kind === 'var' &&
							!(replay && repeat.target.each) &&
							decl.init &&
							ownerKey(unwrap(decl.init)) === acquisition.handle &&
							replacesValue(decl, decl.init, path)
						) {
							repeat.overwritten = true;
							return undefined;
						}
					}
					return path;
				case 'ExpressionStatement':
					return walk(node.expression, path);
				case 'Identifier':
				case 'Literal':
					return path;
				case 'UnaryExpression':
				case 'SpreadElement':
					return walk(node.argument, path);
				case 'BinaryExpression':
					return walk(node.right, walk(node.left, path));
				case 'AssignmentExpression':
					if (
						repeat &&
						(node.operator === '||=' || node.operator === '??=') &&
						keyOf(node.left) === acquisition.handle &&
						(replay || !contains(node.right, origin))
					)
						return path;
					path = walk(node.right, walk(node.left, path));
					if (
						repeat &&
						path !== undefined &&
						HANDLE_STORES.has(node.operator) &&
						keyOf(node.left) === acquisition.handle &&
						replacesValue(node, node.right, path)
					)
						return overwrite(node.left, path);
					break;
				case 'ReturnStatement':
					path = walk(node.argument, path);
					if (path !== undefined) {
						missedReturn = true;
						returns?.push(path);
					}
					return undefined;
				case 'IfStatement':
				case 'ConditionalExpression':
					path = walk(node.test, path);
					return path === undefined
						? path
						: branch(node.test, node.consequent, node.alternate, path);
				case 'LogicalExpression': {
					path = walk(node.left, path);
					if (path === undefined) return path;
					if (node.operator === '??')
						return staticValue(node.left) == null ? walk(node.right, path) : path;
					return node.operator === '&&'
						? branch(node.left, node.right, null, path)
						: branch(node.left, null, node.right, path);
				}
				case 'CallExpression': {
					// A release in an argument precedes an acquisition inside
					// the callee, but can release the old value on re-entry.
					const inside = repeat && !replay && node === origin && node !== acquisition.node;
					if (!inside) {
						path = walk(node.callee, path);
						if (canSkip(node, path)) return path;
						path = walk(node.arguments, path);
						if (path === undefined) return path;
					}
					if (repeat && retainsHandle(node)) return undefined;
					const invocation = repeat?.prior && repeat.target.call === node;
					const callbacks = invocation ? [repeat.target.node] : repeat?.target.callbacks?.get(node);
					if (invocation) {
						const list = unwrap(repeat.target.each);
						if (list.type === 'ConditionalExpression') {
							const yes = eachCount(list.consequent) > 0;
							const no = eachCount(list.alternate) > 0;
							if (yes !== no && excludesResources(list.test, yes, undefined, path, resources))
								return path;
						}
					}
					const child = cleanup.calls?.get(node);
					if (!child && !callbacks) break;
					const active =
						invocation || afterAcquisition(node) || contains(node, origin) ? repeat : undefined;
					const source = inside ? acquisitionSite(acquisition, node) : active ? null : undefined;
					function invoke(body, entry) {
						return covers(acquisition, body, record, resources, entry, node, budget, active, source)
							? undefined
							: active
								? active.next
								: path;
					}
					if (!callbacks) return invoke(child, path);
					const choice = aliasedValue(node.arguments[0]);
					let live;
					for (const callback of callbacks) {
						if (inside && !contains(callback, source)) continue;
						let entry = path;
						if (choice?.type === 'ConditionalExpression') {
							const yes = functionOf(choice.consequent) === callback;
							const no = functionOf(choice.alternate) === callback;
							if (yes !== no) {
								const tokens = guardTokens(choice.test, yes, null);
								if (excludesResources(choice.test, yes, tokens, path, resources)) {
									if (invocation) return path;
									continue;
								}
								for (const token of tokens ?? []) entry = { token, next: entry };
							}
						}
						// A wrapper can invoke a callback whose writes aren't in its scan.
						let body = callback && scan(callback);
						if (body && !body.body && !body.writeBody)
							body = { ...body, writeBody: callback.body, frames };
						const next = body ? invoke(body, entry) : entry;
						if (next !== undefined) live = live === undefined ? next : path;
					}
					return live;
				}
			}
			// Keep the aggregate scan for control flow we don't model.
			return released(acquisition, scan(node), record) ? undefined : path;
		}
		// An outer array can retain the value independently. Capturing
		// the mutable slot itself in a closure does not retain that value.
		function retainsHandle(call) {
			const method = unwrap(call.callee);
			if (method.type !== 'MemberExpression' || memberName(method) !== 'push') return false;
			const list = aliasedValue(method.object, true);
			if (list?.type !== 'ArrayExpression' || contains(repeat.target.node, list)) return false;
			return call.arguments.some((arg) => {
				if (keyOf(arg, true) === acquisition.handle) return true;
				const release = unwrap(arg.body);
				if (release?.type !== 'CallExpression' || !released(acquisition, scan(release), record))
					return false;
				const ref = unwrap(release.arguments[0] ?? unwrap(release.callee).object);
				const local = declarator(bindingOf(ref));
				return local?.kind === 'const' && contains(repeat.target.node, local.decl);
			});
		}
		function overwrite(left, path) {
			let root = unwrap(left);
			while (root.type === 'MemberExpression') root = unwrap(root.object);
			const binding = bindingOf(root);
			if (
				repeat.target.each &&
				functionScopeOf(binding?.scope) === analysis.functionScopes.get(repeat.target.node)
			) {
				// A fresh callback binding or parameter is not a shared slot.
				// A local alias of a captured object can still write its fields.
				if (keyOf(root) === `b${binding.id}`) return path;
			} else {
				const info = declarator(binding);
				if (info?.kind !== 'var' && contains(repeat.target.node, info?.decl)) return path;
			}
			repeat.overwritten = true;
			return undefined;
		}
		const enclosingFrames = frames;
		if (!repeat || helper) frames = cleanup.frames;
		cleanupSites = { node: site, next: cleanupSites };
		try {
			if (repeat && !helper) {
				if (repeat.prior) walk(repeat.effect.body, entry);
				else if (repeat.target.each) {
					// Returning from forEach ends just this invocation. Its return
					// value is ignored, but evaluating it can release the handle.
					const body = repeat.target.node.body;
					const normal = walk(body, entry);
					if (normal !== undefined) returns.push(normal);
					if (!repeat.once && returns.length) {
						replay = true;
						walk(
							body,
							carryGuards(returns.length === 1 ? returns[0] : entry, null, repeat.target.node),
						);
					}
				} else walk(repeat.target.node, entry, repeat.target.labels);
				return !repeat.overwritten;
			}
			const normal = walk(cleanup.body ?? cleanup.writeBody, entry);
			if (!helper) return normal === undefined && !missedReturn;
			// Helper locals are fresh on each call. Only export guards
			// visible in the caller from a single surviving exit.
			if (normal !== undefined) returns.push(normal);
			repeat.next = returns.length === 1 ? carryGuards(returns[0], entry, site) : entry;
			return returns.length === 0;
		} finally {
			cleanupSites = cleanupSites.next;
			frames = enclosingFrames;
		}
	}

	// Intersect the setup exit with one acquisition. A rejected conjunction
	// (or accepted disjunction) can constrain the remaining operand once
	// the acquisition tells us which side of the other test we took.
	function acquisitionPath(live) {
		let exit = withGuards(exitGuards(), live.remaining);
		let known = withGuards(exit, live.guards);
		function refine(path, end) {
			for (let g = path; g && g !== end; g = g.next) {
				const { fork, yes, no, common } = g.token;
				if (!fork) continue;
				const arm = excludesResources(fork, false, undefined, known, live)
					? yes
					: excludesResources(fork, true, undefined, known, live)
						? no
						: common;
				if (arm === common) continue;
				exit = withGuards(exit, arm, common);
				known = withGuards(known, arm, common);
				refine(arm, common);
			}
		}
		refine(flow.afterExit);
		for (let g = exit; g; g = g.next) {
			if (g.token.cases && everyCase(g.token.cases, (arm) => excludedCase(arm, live.guards, live)))
				return undefined;
			const { test, truthy } = g.token;
			if (!test) continue;
			const excluded = (node) => excludesResources(node, truthy, undefined, known, live);
			if (excluded(test)) return undefined;
			const node = unwrap(test);
			if (node.type === 'LogicalExpression' && node.operator === (truthy ? '||' : '&&')) {
				const required = excluded(node.left) ? node.right : excluded(node.right) ? node.left : null;
				for (const token of guardTokens(required, truthy, null) ?? [])
					known = { token, next: known };
			}
		}
		return known;
	}

	// A case that already returned cannot reach a later cleanup, even
	// when the resource was acquired before entering the switch.
	function exitGuards() {
		return withGuards(guards, flow.afterExit);
	}

	function withGuards(path, extra, end) {
		if (!path && !end) return extra ?? null;
		let combined = path ?? null;
		for (let g = extra; g && g !== path && g !== end; g = g.next)
			combined = { token: g.token, next: combined };
		return combined;
	}

	function cleanupFrame(callback) {
		const owners = callback.owners ?? [];
		let outer = owners.length === 0 ? null : frames;
		for (let index = owners.length - 1; index >= 0; index--) {
			const { call, fn } = owners[index];
			const args = call.arguments?.some((argument) => argument.type === 'SpreadElement')
				? null
				: call.arguments;
			outer = { parameters: parametersOf(fn), args, next: outer };
		}
		return outer;
	}

	// Keep the aggregate proof for async writes and uncertain acquisitions.
	// A resource already live on entry to a return needs that particular cleanup.
	function cleanupOf(record) {
		const result = emptyCleanup();
		for (const { fn, outer, resources, guards, site } of record.cleanups) {
			const cleanup = scan(fn, null, outer);
			mergeCleanup(result, cleanup);
			if (cleanup.body || record.cleanups.length > 1) {
				for (let r = resources; r; r = r.previous) {
					if (!covers(r.acquisition, cleanup, record, resources, guards, site))
						r.acquisition.uncovered = true;
				}
			}
		}
		return result;
	}

	function perRun(binding, record) {
		return binding?.scope != null && record.setupScopes.has(functionScopeOf(binding.scope));
	}

	function aborts(controller, cleanup, record) {
		return perRun(controller, record) && cleanup.aborted.has(controller);
	}

	function protectedWrite(write, cleanup, record) {
		for (let guard = write.guards; guard !== null; guard = guard.next) {
			const token = guard.token;
			if (token.segment !== write.segment) continue;
			if (token.controller) {
				if (aborts(token.controller, cleanup, record)) return true;
				continue;
			}
			const values = cleanup.flags.get(token.binding);
			if (
				values !== undefined &&
				perRun(token.binding, record) &&
				[...values].every((value) => value !== UNKNOWN && value !== token.truthy)
			) {
				return true;
			}
		}
		for (const controller of write.controllers ?? []) {
			if (aborts(controller, cleanup, record)) return true;
		}
		return false;
	}

	// --- platform resources --------------------------------------------------

	function eventType(expression) {
		const value = staticValue(expression);
		return typeof value === 'string' ? value : UNKNOWN;
	}

	// Resolve a value through stable aliases and the arguments of helpers being visited.
	function aliasedValue(expression, checkInit = false, depth = 0) {
		const node = unwrap(expression);
		if (node?.type !== 'Identifier') return node;
		if (depth > 8) return checkInit ? null : node;
		const binding = bindingOf(node);
		if (binding == null || binding.reassigned) return node;
		// Each alias or argument captures its value at the read, even if
		// the last binding in the chain has been initialized by cleanup.
		if (checkInit && !varInitialized(binding, node)) return null;
		const source = frameArgument(binding) ?? stableInit(binding);
		return source === null ? node : aliasedValue(source, checkInit, depth + 1);
	}

	function captureOf(expression) {
		const node = aliasedValue(expression);
		if (node == null) return false;
		if (node.type === 'ObjectExpression') {
			let capture = false;
			for (const property of node.properties ?? []) {
				if (property.type !== 'Property') return UNKNOWN;
				if (property.computed || (property.key?.name ?? property.key?.value) !== 'capture') {
					continue;
				}
				const value = staticValue(property.value);
				capture = value === UNKNOWN ? UNKNOWN : Boolean(value);
			}
			return capture;
		}
		const value = staticValue(node);
		return value === UNKNOWN ? UNKNOWN : Boolean(value);
	}

	function listenerSignal(expression) {
		const node = aliasedValue(expression);
		if (node?.type !== 'ObjectExpression') return null;
		for (const property of node.properties ?? []) {
			if (
				property.type === 'Property' &&
				(property.key?.name ?? property.key?.value) === 'signal'
			) {
				return signalController(property.value);
			}
		}
		return null;
	}

	function platformConstructor(expression) {
		const node = unwrap(expression);
		if (node?.type !== 'NewExpression') return null;
		const name = globalFunction(node.callee);
		return OBSERVERS.has(name) ? 'observer' : CLOSABLES.has(name) ? 'closable' : null;
	}

	// An EventTarget provided by the platform: browser globals and what they
	// return, elements held by refs attached to intrinsic elements, and
	// connections constructed here. A user object's addEventListener is not one.
	function platformTarget(expression, depth = 0) {
		const node = unwrap(expression);
		if (depth > 8 || node == null) return false;
		if (node.type === 'Identifier') {
			const binding = bindingOf(node);
			if (binding === null) return EVENT_TARGET_GLOBALS.has(node.name);
			if (binding === undefined) return false;
			const argument = frameArgument(binding);
			if (argument !== null) return platformTarget(argument, depth + 1);
			// A destructured property of a platform object is one too.
			const info = binding.reassigned ? null : declarator(binding);
			const init = info === null ? null : unwrap(info.decl.init);
			return init != null && platformTarget(init, depth + 1);
		}
		if (node.type === 'MemberExpression') {
			const object = unwrap(node.object);
			if (memberName(node) === 'current' && object?.type === 'Identifier') {
				return refs().host.has(refRoot(bindingOf(object)));
			}
			return platformTarget(node.object, depth + 1);
		}
		if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
			// Either value may be the target, as in `enabled ? window : document`.
			const only = selected(node);
			if (only !== null) return platformTarget(only, depth + 1);
			return node.type === 'ConditionalExpression'
				? platformTarget(node.consequent, depth + 1) || platformTarget(node.alternate, depth + 1)
				: platformTarget(node.left, depth + 1) || platformTarget(node.right, depth + 1);
		}
		if (node.type === 'CallExpression') {
			const name = globalFunction(node.callee);
			if (name === 'matchMedia') return true;
			const callee = unwrap(node.callee);
			return callee?.type === 'MemberExpression' && platformTarget(callee.object, depth + 1);
		}
		return platformConstructor(node) !== null;
	}

	function ownerKey(node) {
		return refs().owners.get(node) ?? null;
	}

	// Persistent tails let branches share the resources acquired before the split.
	function trackResource(record, acquisition) {
		if (flow.unreachableEntry) return;
		if (record.each && !acquisition.handle) return;
		const index = record.acquisitions.push(acquisition);
		if (acquisition.handle) {
			acquisition.guards = guards;
			acquisition.frames = frames;
		}
		// forEach collects only overwrite candidates. Its returns cannot
		// register effect cleanup or change the surrounding setup flow.
		if (record.each || flow.resources === null) return;
		const resource = { acquisition, index, previous: flow.resources, guards };
		if (optionalChainCanSkip(acquisition.node)) {
			// The method ran only when its optional receiver was present.
			const receiver = unwrap(acquisition.node.callee)?.object;
			const choice = nullableChoice(aliasedValue(receiver, true));
			let known = guards;
			if (choice)
				for (const token of guardTokens(choice.test, choice.truthy, null) ?? [])
					known = { token, next: known };
			flow = {
				...flow,
				possible: new Set(flow.possible).add({ acquisition, guards: known, conditional: resource }),
			};
		} else flow = { ...flow, resources: resource };
	}

	function acquire(record, node) {
		const callee = unwrap(node.callee);
		const name = globalFunction(callee);
		if (name === 'setInterval') {
			trackResource(record, { kind: 'interval', node, handle: ownerKey(node) });
			return;
		}
		if (name === 'setTimeout' || name === 'requestAnimationFrame') {
			const reschedules = rescheduleKeys(node, name);
			if (reschedules !== null) {
				trackResource(record, { kind: 'loop', node, handle: ownerKey(node), reschedules });
			}
			return;
		}
		// The global addEventListener is the window's.
		const target =
			name === 'addEventListener'
				? 'g:window'
				: callee?.type === 'MemberExpression' &&
					  memberName(callee) === 'addEventListener' &&
					  platformTarget(callee.object)
					? keyOf(callee.object)
					: undefined;
		if (target !== undefined) {
			trackResource(record, {
				kind: 'listener',
				node,
				target,
				type: eventType(node.arguments?.[0]),
				handler: keyOf(node.arguments?.[1]),
				capture: captureOf(node.arguments?.[2]),
				signal: listenerSignal(node.arguments?.[2]),
			});
			return;
		}
		if (callee?.type !== 'MemberExpression') return;
		const method = memberName(callee);
		if (method === 'watchPosition' && keyOf(callee.object) === 'g:navigator.geolocation') {
			trackResource(record, { kind: 'watch', node, handle: ownerKey(node) });
		}
	}

	function construct(record, node) {
		const kind = platformConstructor(node);
		if (kind !== null) trackResource(record, { kind, node, handle: ownerKey(node) });
	}

	// `target.onresize = handler`, or the window's global `onresize = handler`,
	// installs a platform event handler property.
	function assign(record, node) {
		const left = unwrap(node.left);
		if (node.operator !== '=') return;
		const global = left?.type === 'Identifier' && bindingOf(left) === null;
		if (!global && left?.type !== 'MemberExpression') return;
		const name = global ? left.name : memberName(left);
		if (name === null || !/^on[a-z]+$/.test(name)) return;
		if (!global && !platformTarget(left.object)) return;
		if (staticValue(node.right) === null || staticValue(node.right) === undefined) return;
		trackResource(record, {
			kind: 'property',
			node: left,
			handler: keyOf(node.right, true),
			handle: keyOf(left),
			target: global ? 'g:window' : keyOf(left.object),
		});
	}

	// A timer callback that schedules itself again is an interval.
	function rescheduleKeys(node, name) {
		const callback = functionOf(node.arguments?.[0]);
		const self = unwrap(node.arguments?.[0]);
		// A named function expression reschedules itself through its own name.
		const ownScope =
			self?.type === 'FunctionExpression' && self.id
				? analysis.functionScopes.get(self)
				: undefined;
		const binding =
			self?.type === 'Identifier'
				? bindingOf(self)
				: ownScope !== undefined
					? lookup(ownScope, self.id.name)
					: null;
		if (callback === null || binding == null) return null;
		const keys = [];
		const visit = (value) => {
			if (value == null || typeof value !== 'object') return;
			if (Array.isArray(value)) {
				for (const child of value) visit(child);
				return;
			}
			if (FUNCTIONS.has(value.type)) return;
			if (value.type === 'CallExpression' && globalFunction(value.callee) === name) {
				const argument = unwrap(value.arguments?.[0]);
				if (argument?.type === 'Identifier' && bindingOf(argument) === binding) {
					keys.push(ownerKey(value));
				}
			}
			for (const key in value) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) visit(value[key]);
			}
		};
		visit(callback.body);
		return keys.length === 0 ? null : keys;
	}

	function released(acquisition, cleanup, record) {
		switch (acquisition.kind) {
			case 'listener':
				if (acquisition.signal !== null && aborts(acquisition.signal, cleanup, record)) return true;
				if (acquisition.target !== null && cleanup.disposed.has(acquisition.target)) return true;
				return (
					acquisition.handler !== null &&
					acquisition.target !== null &&
					cleanup.removed.some(
						(removal) =>
							removal.target === acquisition.target &&
							removal.handler === acquisition.handler &&
							(removal.type === UNKNOWN ||
								acquisition.type === UNKNOWN ||
								removal.type === acquisition.type) &&
							(removal.capture === UNKNOWN ||
								acquisition.capture === UNKNOWN ||
								removal.capture === acquisition.capture),
					)
				);
			case 'property':
				return (
					(acquisition.handle !== null &&
						cleanup.properties.has(acquisition.handle) &&
						cleanup.properties.get(acquisition.handle) !== acquisition.node) ||
					(acquisition.target !== null && cleanup.disposed.has(acquisition.target))
				);
			case 'interval':
			case 'watch':
				return acquisition.handle !== null && cleanup.cleared.has(acquisition.handle);
			case 'loop':
				return (
					acquisition.handle !== null &&
					cleanup.cleared.has(acquisition.handle) &&
					acquisition.reschedules.every((key) => key === acquisition.handle)
				);
			default:
				return acquisition.handle !== null && cleanup.disposed.has(acquisition.handle);
		}
	}

	// --- ref provenance ------------------------------------------------------

	function refRoot(binding) {
		const info = refs();
		return info.aliases.get(binding) ?? binding;
	}

	// One module walk classifies every useRef binding: refs attached through a
	// `ref` attribute of an intrinsic element are host refs. It also records
	// which declaration or assignment target owns a call result.
	function refs() {
		if (references !== null) return references;
		// Ownership keys must not depend on the call being visited.
		const enclosingFrames = frames;
		frames = null;
		try {
			return buildReferences();
		} finally {
			frames = enclosingFrames;
		}
	}

	function buildReferences() {
		references = {
			roots: new Set(),
			aliases: new Map(),
			host: new Set(),
			owners: new WeakMap(),
		};
		const { roots, aliases, owners } = references;
		const names = new Set();
		const callbackAssignments = new WeakMap();
		const callbackCandidates = new Map();
		const refAttributes = [];
		const attachedHosts = new Set();
		const invalidAttachments = new Set();
		// A stored value may come from either arm of a conditional or logical
		// expression, as in `const id = enabled ? setInterval(tick, ms) : null`.
		const own = (value, key) => {
			const node = unwrap(value);
			if (node == null) return;
			owners.set(node, key);
			if (node.type === 'ConditionalExpression') {
				own(node.consequent, key);
				own(node.alternate, key);
			} else if (node.type === 'LogicalExpression') {
				own(node.left, key);
				own(node.right, key);
			} else if (node.type === 'SequenceExpression') {
				own(node.expressions?.at(-1), key);
			}
		};
		for (const { decl, bindings } of declarators) {
			const init = unwrap(decl.init);
			const binding = bindings[0]?.binding;
			if (decl.id?.type === 'Identifier' && binding && !binding.reassigned) {
				if (init?.type === 'CallExpression' && REF_HOOKS.has(callNames.get(init))) {
					roots.add(binding);
					names.add(binding.name);
				}
			}
			if (decl.id?.type === 'Identifier' && binding && init != null) {
				own(init, `b${binding.id}`);
			}
		}
		// Stable aliases share their root's classification.
		for (let changed = roots.size !== 0; changed;) {
			changed = false;
			for (const { decl, bindings } of declarators) {
				const init = unwrap(decl.init);
				const binding = bindings[0]?.binding;
				if (
					decl.id?.type !== 'Identifier' ||
					!binding ||
					binding.reassigned ||
					aliases.has(binding) ||
					roots.has(binding) ||
					init?.type !== 'Identifier'
				) {
					continue;
				}
				const target = bindingOf(init);
				const root = target && (aliases.get(target) ?? (roots.has(target) ? target : null));
				if (root) {
					aliases.set(binding, root);
					names.add(binding.name);
					changed = true;
				}
			}
		}
		const parents = [];
		const visit = (node) => {
			if (node == null || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			if (node.type === 'AssignmentExpression' && HANDLE_STORES.has(node.operator)) {
				const key = keyOf(node.left);
				if (key !== null) own(node.right, key);
			}
			if (
				roots.size !== 0 &&
				node.type === 'JSXAttribute' &&
				node.name?.name === 'ref' &&
				node.value?.type === 'JSXExpressionContainer'
			) {
				const opening = parents.at(-1);
				const name = opening?.type === 'JSXOpeningElement' ? opening.name : null;
				const host = name?.type === 'JSXIdentifier' && /^[a-z]/.test(name.name);
				refAttributes.push({ expression: node.value.expression, host });
			}
			if (node.type === 'Identifier' && names.has(node.name)) classify(node, parents);
			parents.push(node);
			for (const key in node) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) visit(node[key]);
			}
			parents.pop();
		};
		visit(ast);
		for (const { expression, host } of refAttributes) {
			attachCallbacks(expression, host);
		}
		checkCallbackUses();
		for (const root of attachedHosts) {
			if (!invalidAttachments.has(root)) references.host.add(root);
		}
		return references;

		// Follow only actual ref values; a callback supplied to another prop is
		// not evidence that its captured refs receive an attached instance.
		function attachCallbacks(expression, host) {
			const value = unwrap(expression);
			if (value == null) return;
			if (value.type === 'ArrayExpression') {
				for (const entry of value.elements) attachCallbacks(entry, host);
				return;
			}
			if (value.type === 'ConditionalExpression') {
				const only = selected(value);
				if (only !== null) return attachCallbacks(only, host);
				attachCallbacks(value.consequent, host);
				attachCallbacks(value.alternate, host);
				return;
			}
			if (value.type === 'LogicalExpression') {
				const only = selected(value);
				if (only !== null) return attachCallbacks(only, host);
				if (value.operator !== '&&') attachCallbacks(value.left, host);
				attachCallbacks(value.right, host);
				return;
			}
			if (value.type === 'SequenceExpression') {
				attachCallbacks(value.expressions?.at(-1), host);
				return;
			}
			const callback = functionOf(value);
			if (callback === null || callback.async || callback.generator) return;
			const assignments = callbackRefs(callback);
			for (const root of assignments.good) {
				if (host) attachedHosts.add(root);
				let candidate = callbackCandidates.get(callback);
				if (!candidate) callbackCandidates.set(callback, (candidate = new Set()));
				candidate.add(root);
			}
			for (const root of assignments.bad) {
				invalidAttachments.add(root);
			}
		}

		function callbackRefs(callback) {
			const cached = callbackAssignments.get(callback);
			if (cached) return cached;
			const result = { good: new Set(), bad: new Set() };
			callbackAssignments.set(callback, result);
			const parameter = parametersOf(callback)[0];
			if (!parameter || parameter.reassigned) return result;
			const fromParameter = (expression) => {
				let value = unwrap(expression);
				for (let depth = 0; value?.type === 'Identifier' && depth < 16; depth++) {
					const binding = bindingOf(value);
					if (!binding || binding.reassigned) return false;
					if (binding === parameter) return true;
					value = stableInit(binding);
				}
				return false;
			};
			const write = (target, value, direct, cleanup) => {
				target = unwrap(target);
				if (target?.type === 'MemberExpression') {
					const object = unwrap(target.object);
					const binding = object?.type === 'Identifier' ? bindingOf(object) : null;
					const root = binding && (aliases.get(binding) ?? (roots.has(binding) ? binding : null));
					if (!root) return;
					const property = memberName(target);
					if (property !== 'current' && property !== null) return;
					if (property === 'current' && direct && fromParameter(value)) result.good.add(root);
					else if (
						property === 'current' &&
						(direct || cleanup) &&
						value &&
						staticValue(value) == null
					) {
						// A callback or its returned cleanup may clear the instance.
					} else result.bad.add(root);
				} else if (target?.type === 'ArrayPattern') {
					for (const element of target.elements) write(element, null, false, false);
				} else if (target?.type === 'ObjectPattern') {
					for (const property of target.properties) {
						write(
							property.type === 'RestElement' ? property.argument : property.value,
							null,
							false,
							false,
						);
					}
				} else if (target?.type === 'AssignmentPattern') {
					write(target.left, null, false, false);
				} else if (target?.type === 'RestElement') {
					write(target.argument, null, false, false);
				}
			};
			const scan = (node, nested = false, cleanup = false, loop = false) => {
				if (node == null || typeof node !== 'object') return;
				if (Array.isArray(node)) {
					for (const child of node) {
						scan(child, nested, cleanup, loop);
						if (child?.type === 'ReturnStatement' || child?.type === 'ThrowStatement') break;
					}
					return;
				}
				if (FUNCTIONS.has(node.type)) {
					nested = true;
					cleanup = false;
				}
				if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
					write(node.left, null, false, false);
				}
				loop ||= [
					'ForStatement',
					'ForOfStatement',
					'ForInStatement',
					'WhileStatement',
					'DoWhileStatement',
					'SwitchStatement',
				].includes(node.type);
				if (node.type === 'AssignmentExpression')
					write(
						node.left,
						node.right,
						node.operator === '=' && !nested && !loop,
						node.operator === '=' && cleanup && !loop,
					);
				if (
					node.type === 'UpdateExpression' ||
					(node.type === 'UnaryExpression' && node.operator === 'delete')
				) {
					write(node.argument, null, false, false);
				}
				const returned = node.type === 'ReturnStatement' && !nested ? unwrap(node.argument) : null;
				if (FUNCTIONS.has(returned?.type) && !returned.async && !returned.generator) {
					scan(returned.body, true, true, loop);
				} else if (node.type === 'IfStatement' && staticValue(node.test) !== UNKNOWN) {
					scan(node.test, nested, cleanup, loop);
					scan(staticValue(node.test) ? node.consequent : node.alternate, nested, cleanup, loop);
				} else if (
					(node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') &&
					selected(node) !== null
				) {
					scan(selected(node), nested, cleanup, loop);
				} else {
					for (const key in node) {
						if (!SKIP_KEYS.has(key) && !key.startsWith('_octane'))
							scan(node[key], nested, cleanup, loop);
					}
				}
			};
			scan(callback.body);
			return result;
		}

		// A callback used for anything other than a ref may receive a different
		// argument (for example an event). Do not infer an attached ref from it.
		function checkCallbackUses() {
			if (callbackCandidates.size === 0) return;
			const bindings = new Map();
			const aliasDeclarations = new WeakMap();
			for (const record of functions) {
				if (record.binding && !record.binding.reassigned && callbackCandidates.has(record.node)) {
					bindings.set(record.binding, record.node);
				}
			}
			for (const { decl, bindings: declared } of declarators) {
				const binding = declared[0]?.binding;
				if (decl.id?.type !== 'Identifier' || !binding || binding.reassigned) continue;
				const callback = functionOf(decl.init);
				if (callbackCandidates.has(callback)) {
					bindings.set(binding, callback);
					aliasDeclarations.set(decl, callback);
				}
			}
			if (bindings.size === 0) return;
			const path = [];
			const walk = (node) => {
				if (node == null || typeof node !== 'object') return;
				if (Array.isArray(node)) {
					for (const child of node) walk(child);
					return;
				}
				if (node.type === 'Identifier') {
					const callback = bindings.get(bindingOf(node));
					if (callback && !safeCallbackUse(node, path, callback, aliasDeclarations)) {
						for (const root of callbackCandidates.get(callback)) invalidAttachments.add(root);
					}
				}
				path.push(node);
				for (const key in node) {
					if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) walk(node[key]);
				}
				path.pop();
			};
			walk(ast);
		}

		function safeCallbackUse(identifier, path, callback, aliasDeclarations) {
			let current = identifier;
			let index = path.length - 1;
			let parent = path[index];
			if (
				(parent?.type === 'FunctionDeclaration' && parent.id === current) ||
				(parent?.type === 'VariableDeclarator' && parent.id === current) ||
				(parent?.type === 'MemberExpression' && parent.property === current && !parent.computed) ||
				((parent?.type === 'Property' || parent?.type === 'MethodDefinition') &&
					parent.key === current &&
					!parent.computed &&
					!parent.shorthand)
			)
				return true;
			while (index >= 0 && TRANSPARENT.has(path[index].type)) current = path[index--];
			parent = path[index];
			if (
				parent?.type === 'VariableDeclarator' &&
				parent.init === current &&
				aliasDeclarations.get(parent) === callback
			)
				return true;
			while (index >= 0) {
				parent = path[index];
				if (
					TRANSPARENT.has(parent.type) ||
					parent.type === 'ArrayExpression' ||
					(parent.type === 'LogicalExpression' &&
						(parent.operator !== '&&' || parent.right === current)) ||
					(parent.type === 'ConditionalExpression' && parent.test !== current) ||
					(parent.type === 'SequenceExpression' && parent.expressions?.at(-1) === current)
				) {
					current = parent;
					index--;
					continue;
				}
				break;
			}
			return (
				path[index]?.type === 'JSXExpressionContainer' &&
				path[index - 1]?.type === 'JSXAttribute' &&
				path[index - 1].name?.name === 'ref'
			);
		}
	}

	function classify(identifier, parents) {
		const binding = bindingOf(identifier);
		if (!binding) return;
		const root =
			references.aliases.get(binding) ?? (references.roots.has(binding) ? binding : null);
		if (root === null) return;
		let child = identifier;
		let index = parents.length - 1;
		while (index >= 0 && TRANSPARENT.has(parents[index].type)) child = parents[index--];
		if (hostRefPosition(parents, index, child)) references.host.add(root);
	}

	// A ref given to an intrinsic element's `ref`: directly, in an array, as
	// either value of a conditional or logical expression, or through a cast.
	function hostRefPosition(parents, index, child) {
		let at = index;
		let current = child;
		while (at >= 0) {
			const node = parents[at];
			if (
				TRANSPARENT.has(node.type) ||
				node.type === 'ArrayExpression' ||
				node.type === 'LogicalExpression' ||
				(node.type === 'ConditionalExpression' && node.test !== current) ||
				(node.type === 'SequenceExpression' && node.expressions?.at(-1) === current)
			) {
				current = node;
				at--;
				continue;
			}
			break;
		}
		if (parents[at]?.type !== 'JSXExpressionContainer') return false;
		const attribute = parents[at - 1];
		if (attribute?.type !== 'JSXAttribute' || attribute.name?.name !== 'ref') return false;
		const element = parents[at - 2];
		const name = element?.type === 'JSXOpeningElement' ? element.name : null;
		return name?.type === 'JSXIdentifier' && /^[a-z]/.test(name.name);
	}

	// startTransition and flushSync run their callback before they return.
	function runsCallbackNow(node) {
		const octane = callNames.get(node);
		return octane === 'startTransition' || octane === 'flushSync';
	}

	return {
		// Effect lifecycle state. Guards are structured; the flow segment and its
		// abort proof change at yields, join at branches, and restore per function.
		enterEffect(record) {
			record.continuations = [];
			record.acquisitions = [];
			record.cleanups = [];
			record.opaqueCleanup = false;
			record.setupScopes = new Set();
			const saved = { flow, guards };
			flow = { segment: ++segments, controllers: null };
			guards = null;
			return saved;
		},
		exitEffect(saved) {
			flow = saved.flow;
			guards = saved.guards;
		},
		saveFlow() {
			return flow;
		},
		restoreFlow(saved) {
			flow = saved;
		},
		joinFlow,
		joinBranches,
		checkOverwrites,
		joinLoop(target, node) {
			const { before } = target;
			let body = flow;
			// A guaranteed first iteration cannot leave a skipped resource
			// path. Preserve the usual intersection for async cancellation.
			if (firstIteration(node).runs) {
				const { segment, controllers } = joinFlow(before, body);
				return { ...body, segment, controllers };
			}
			// Skipping the loop cannot undo an early return after an inner
			// acquisition. Keep those exits specific to resources from the body.
			if (
				body.possible &&
				body.possible !== before.possible &&
				body.afterExit &&
				body.afterExit !== before.afterExit
			) {
				const possible = new Set();
				// A jump carrying the same obligation already covers the wider
				// path. Cloning it at each nested loop would multiply checks.
				for (const r of body.possible) {
					const carries = (exit) => exit.possible?.has(r);
					let shared = carries(before);
					for (let t = target; t && !shared; t = t.next)
						shared = t.breaks.some(carries) || t.continues.some(carries);
					possible.add(
						shared
							? r
							: { ...r, remaining: withGuards(r.remaining, body.afterExit, before.afterExit) },
					);
				}
				body = { ...body, possible };
			}
			return joinBranches(before, body);
		},
		switchEntries,
		jumpFlow() {
			if (!guards) return flow;
			return { ...flow, afterExit: withGuards(flow.afterExit, guards) };
		},
		leaveSwitch(before, joined, node, exits) {
			// A sole surviving arm still owes cleanup under its case guards.
			if (joined.resources && joined.resources !== before.resources) {
				const { resources, possible } = joinBranches(before, joined);
				joined = { ...joined, resources, possible };
			}
			if (!joined.afterExit && joined.segment === before.segment) {
				let afterExit = before.afterExit;
				// A second switch can return cleanup for earlier acquisitions.
				// Only its remaining entries reach the following statement.
				if (before.possible || before.resources) {
					const remaining = new Map();
					for (const exit of exits) {
						let g = exit.afterExit;
						while (g && g.token.cases?.node !== node) g = g.next;
						if (!g) {
							remaining.clear();
							break;
						}
						for (let arm = g.token.cases; arm; arm = arm.next) remaining.set(arm.branch, arm);
					}
					let cases;
					for (const arm of remaining.values()) cases = { ...arm, next: cases };
					if (cases) afterExit = casePath(afterExit, cases);
				}
				joined = { ...joined, afterExit };
			}
			flow = joined;
		},
		enterCase(before, direct, falling, previous) {
			// An early break can restrict entry from the previous label without
			// restricting a direct jump to this one.
			if (previous && falling.afterExit && !falling.afterExit.token.cases) {
				let end = falling.afterExit;
				while (end && !end.token.cases) end = end.next;
				let next;
				for (let arm = previous; arm; arm = arm.next)
					next = { ...arm, next, guards: withGuards(caseGuards(arm), falling.afterExit, end) };
				previous = next;
			}
			const cases = direct ? { ...direct, next: previous } : previous;
			flow = falling ? (direct ? joinBranches(before, falling) : falling) : before;
			if (cases) {
				guards = casePath(guards, cases);
				flow = { ...flow, afterExit: casePath(flow.afterExit, cases) };
			} else flow = { ...flow, unreachableEntry: true, resources: null, possible: undefined };
			return cases;
		},
		// A loop body that yields may start after its previous iteration's yield.
		enterLoopBody(node) {
			const postTest = node.type === 'DoWhileStatement';
			if (containsAwait(node.body) || containsAwait(postTest ? node.test : node.update))
				continue_(null);
			const { runs, test, truthy } = firstIteration(node);
			if (runs === false) {
				flow = { ...flow, unreachableEntry: true, resources: null, possible: undefined };
				return;
			}
			let afterExit = flow.afterExit;
			for (const token of guardTokens(test, truthy, null) ?? [])
				afterExit = { token, next: afterExit };
			if (afterExit !== flow.afterExit) flow = { ...flow, afterExit };
		},
		saveGuards() {
			return guards;
		},
		restoreGuards(saved) {
			guards = saved;
		},
		guard: pushGuard,
		guardNullish(value) {
			const saved = guards;
			const comparison = keyOf(value, true);
			if (comparison !== null && !bindingOf(unwrap(value))?.reassigned)
				guards = { token: { comparison, value: null, loose: true, matches: true }, next: guards };
			return saved;
		},
		// Resolve a guard that cannot skip this cleanup before flattening
		// callback choices, so nested conditions retain their own alternatives.
		narrowCleanup(value, scope, resolveScope, setup, live = null, known) {
			if (!flow.resources && !live) return null;
			if (known === undefined) known = exitGuards();
			const excludes = (test, truthy) => excludesResources(test, truthy, undefined, known, live);
			let selected = null;
			for (let depth = 0; value && depth < 8; depth++) {
				if (value.type === 'Identifier') {
					// Resolve a stored choice where it was declared, before any shadowing.
					scope = resolveScope(scope, value.name);
					if (!scope) break;
					const binding = bindingOf(value);
					const init = stableInit(binding);
					if (init && !varInitialized(binding, value)) {
						// Only infer undefined before a declaration in setup's own
						// statement list. A loop may have already run its initializer.
						const region = varRegions.get(declarator(binding).decl);
						if (value.end <= init.start && region && region[1] === setup.body.end)
							return { value: null, scope };
						break;
					}
					value = init;
					continue;
				}
				if (value.type === 'ConditionalExpression') {
					if (excludes(value.test, false)) value = unwrap(value.consequent);
					else if (excludes(value.test, true)) value = unwrap(value.alternate);
					else break;
				} else if (
					value.type === 'LogicalExpression' &&
					value.operator === '&&' &&
					excludes(value.left, false)
				)
					value = unwrap(value.right);
				else break;
				selected = { value, scope };
			}
			return selected;
		},
		statementGuard,
		enterCall(fn, call, args = call.arguments) {
			const saved = frames;
			frames = { parameters: parametersOf(fn), args, call, next: frames };
			return saved;
		},
		exitCall(saved) {
			frames = saved;
		},
		setupFunction(record, node) {
			const scope = analysis.functionScopes.get(node);
			if (scope !== undefined) record.setupScopes.add(scope);
		},
		// A promise callback or an await resumes in a later task.
		continuation(expression) {
			continue_(expression);
		},
		continuationWrite(record, origin) {
			record.continuations.push({
				origin,
				guards,
				segment: flow.segment,
				controllers: flow.controllers,
			});
		},
		// A cleanup returned through local helper calls closes over their
		// parameters, so it is scanned with each call's arguments.
		cleanup(record, describe, site) {
			const result = describe();
			const { functions, nullable, opaque } = result;
			const resources = record.overridesReturn ? undefined : flow.resources;
			if (!record.overridesReturn && flow.possible && record.callback?.kind === 'callback') {
				const setup = scan(record.callback.node);
				for (const r of flow.possible) {
					const live = { ...r, previous: resources, acquisitions: record.acquisitions, setup };
					const known = acquisitionPath(live);
					if (known === undefined) continue;
					const returned = nullable || functions?.length > 1 ? describe(live, known) : result;
					const covered = (cleanup) => {
						live.cleanup = cleanup;
						return covers(r.acquisition, cleanup, record, live, known, site);
					};
					const missing =
						returned.nullable ||
						returned.functions?.length === 0 ||
						returned.functions?.some((fn) => !covered(scan(fn.node, null, cleanupFrame(fn))));
					// Immediate disposal on a different setup exit cannot cover this one.
					if (missing && !covered(setup)) r.acquisition.conditionalLeak = true;
				}
			}
			if (!record.overridesReturn && (resources || flow.possible)) {
				if (functions?.length === 0 || nullable) {
					for (let r = resources; r; r = r.previous) r.acquisition.uncovered = true;
				}
				flow = { ...flow, resources: null, possible: undefined };
			}
			if (functions === null || opaque) record.opaqueCleanup = true;
			for (const callback of functions ?? []) {
				record.cleanups.push({
					fn: callback.node,
					outer: cleanupFrame(callback),
					resources,
					guards: resources ? exitGuards() : guards,
					site,
				});
			}
			return result;
		},
		acquire,
		construct,
		assign,
		finishEffect(record, asyncCallback) {
			if (record.continuations.length === 0 && record.acquisitions.length === 0) return;
			const cleanup = cleanupOf(record);
			const hasCleanup = record.cleanups.length !== 0 || record.opaqueCleanup;
			for (const write of record.continuations) {
				if (protectedWrite(write, cleanup, record)) continue;
				report(
					STRONG_EFFECT_DATA_FETCH,
					write.origin,
					record.snapshot
						? SNAPSHOT_MESSAGES.fetch
						: FETCH_MESSAGES[asyncCallback ? 'async' : hasCleanup ? 'ineffective' : 'missing'],
				);
			}
			for (const acquisition of record.acquisitions) {
				if (
					!acquisition.overwritten &&
					!acquisition.conditionalLeak &&
					released(acquisition, cleanup, record)
				) {
					if (!acquisition.uncovered || record.callback?.kind !== 'callback') continue;
					// An exit can release its resource immediately instead of returning cleanup.
					if (released(acquisition, scan(record.callback.node), record)) continue;
				}
				report(
					STRONG_EFFECT_RESOURCE_LEAK,
					acquisition.node,
					record.snapshot
						? SNAPSHOT_MESSAGES.leak
						: LEAK_MESSAGES[acquisition.overwritten ? 'overwritten' : acquisition.kind],
				);
			}
		},
		runsCallbackNow,
		// Callbacks of these calls run as part of setup: setup alone decides when
		// they run, so an update inside them is a setup update, however long the
		// delay. 'sync' runs the callback immediately; 'yield' runs it after
		// pending microtasks.
		defersSetup(node) {
			if (runsCallbackNow(node)) return 'sync';
			const callee = unwrap(node.callee);
			const name = globalFunction(callee) ?? boundScheduler(callee, node.arguments);
			// A string handler is code the compiler cannot see.
			if (DEFERRALS.has(name))
				return typeof staticValue(node.arguments?.[0]) === 'string' ? false : 'yield';
			return callee?.type === 'MemberExpression' &&
				CONTINUATIONS.has(memberName(callee)) &&
				maySettlePromise(callee.object)
				? 'yield'
				: false;
		},
		// Awaiting the argument may resume before the next paint.
		zeroDelayAwait(argument) {
			return maySettle(argument);
		},
		hiddenDependency(node) {
			report(STRONG_EFFECT_HIDDEN_DEPENDENCY, node, HIDDEN_MESSAGE);
		},
		// The stable initializer of a binding declared in the function that reads
		// it, once that initializer has run on every path to the read: a `const`
		// or `let` by its temporal dead zone, and a hoisted `var` inside the region
		// where its declaration has run.
		localInit(expression) {
			const node = unwrap(expression);
			if (node?.type !== 'Identifier') return null;
			const scope = nodeScopes.get(node);
			const binding = bindingOf(node);
			if (scope === undefined || binding == null || binding.scope == null) return null;
			const kind = declarator(binding)?.kind;
			if (kind !== 'const' && kind !== 'let' && kind !== 'var') return null;
			if (functionScopeOf(binding.scope) !== functionScopeOf(scope)) return null;
			return varInitialized(binding, node) ? stableInit(binding) : null;
		},
		// A provably known operand value, as `{ value }`, or null.
		literal(expression) {
			const value = staticValue(expression);
			return value === UNKNOWN ? null : { value };
		},
		selected,
	};
}
