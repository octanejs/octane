// Strong checks for renderer-mismatched hook imports and React-mode hook order.
// Native Octane keys hooks by compiler call-site slot, so conditional and
// post-early-return hooks stay legal in Octane components and are enforced
// only for React-mode modules and React-rendered components (e.g. ReactCompat).

import { HOOK_NAMES } from './hook-names.js';
import { findLeadingJsxImportSourcePragma } from './pragma.js';
import { analyzeRendererBoundaries } from './renderer-boundaries.js';

export const STRONG_WRONG_RENDERER_HOOK = 'OCTANE_STRONG_WRONG_RENDERER_HOOK';
export const STRONG_REACT_HOOK_ORDER = 'OCTANE_STRONG_REACT_HOOK_ORDER';

const REACT_HOOKS = new Set([
	'useState',
	'useReducer',
	'useEffect',
	'useLayoutEffect',
	'useInsertionEffect',
	'useMemo',
	'useCallback',
	'useRef',
	'useId',
	'useContext',
	'useImperativeHandle',
	'useDeferredValue',
	'useTransition',
	'useSyncExternalStore',
	'useDebugValue',
	'useActionState',
	'useOptimistic',
	'useEffectEvent',
	'use',
]);
const REACT_DOM_HOOKS = new Set(['useFormStatus', 'useFormState']);
const REACT_WRAPPER_EXPORTS = new Set(['memo', 'forwardRef', 'createElement', 'lazy']);
const REACT_ROOT_MODULES = new Set(['react-dom', 'react-dom/client', 'react-dom/server']);
const REACT_ROOT_APIS = new Set([
	'createRoot',
	'hydrateRoot',
	'render',
	'renderToString',
	'renderToStaticMarkup',
	'renderToReadableStream',
	'renderToPipeableStream',
]);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const TRANSPARENT = new Set([
	'ChainExpression',
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSInstantiationExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);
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
	'typeArguments',
]);

function unwrap(node) {
	let value = node;
	while (value && TRANSPARENT.has(value.type)) value = value.expression;
	return value;
}

function resolveBinding(scope, name) {
	for (let current = scope; current != null; current = current.parent) {
		const binding = current.bindings.get(name);
		if (binding !== undefined) return binding;
	}
	return null;
}

function staticPropertyName(property, computed) {
	if (!computed) return property?.type === 'Identifier' ? property.name : (property?.value ?? null);
	const key = unwrap(property);
	return key?.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
}

function isReactHook(source, name) {
	return source === 'react' ? REACT_HOOKS.has(name) : REACT_DOM_HOOKS.has(name);
}

function isOctaneHookName(name) {
	return (
		HOOK_NAMES.has(name) || name === 'use' || name === 'useContext' || name === 'useDebugValue'
	);
}

function isOrderSensitiveReactHook(name) {
	return (
		name !== 'use' && name !== 'useContext' && (HOOK_NAMES.has(name) || name === 'useDebugValue')
	);
}

function immediatelyInvokedFunction(call) {
	let callee = unwrap(call.callee);
	if (
		callee?.type === 'MemberExpression' &&
		!callee.computed &&
		callee.property?.type === 'Identifier' &&
		(callee.property.name === 'call' || callee.property.name === 'apply')
	) {
		callee = unwrap(callee.object);
	}
	return (callee?.type === 'ArrowFunctionExpression' || callee?.type === 'FunctionExpression') &&
		callee.generator !== true
		? callee
		: null;
}

function statementHasExit(node, onlyReturn = false) {
	if (node == null || typeof node !== 'object') return false;
	if (Array.isArray(node)) return node.some((item) => statementHasExit(item, onlyReturn));
	if (
		FUNCTIONS.has(node.type) ||
		node.type === 'ClassDeclaration' ||
		node.type === 'ClassExpression'
	) {
		return false;
	}
	if (node.type === 'ReturnStatement' || (!onlyReturn && node.type === 'ThrowStatement'))
		return true;
	if (!onlyReturn && node.type === 'TryStatement') {
		// A throw inside `try` caught by `catch` only exits if `catch` or `finally` exits;
		// a `return` inside `try` still exits the enclosing function.
		return (
			statementHasExit(node.block, true) ||
			(node.handler == null && statementHasExit(node.block, false)) ||
			statementHasExit(node.handler?.body, false) ||
			statementHasExit(node.finalizer, false)
		);
	}
	for (const key in node) {
		if (
			!SKIP_KEYS.has(key) &&
			!key.startsWith('_octane') &&
			statementHasExit(node[key], onlyReturn)
		) {
			return true;
		}
	}
	return false;
}

function propagateGraph(seeds, edges, accept) {
	const queue = [...seeds];
	for (let i = 0; i < queue.length; i++) {
		for (const target of edges.get(queue[i]) ?? []) {
			if (!seeds.has(target) && (accept === undefined || accept(target))) {
				seeds.add(target);
				queue.push(target);
			}
		}
	}
}

/**
 * @param {any} ast
 * @param {string} source
 * @param {string | undefined} filename
 * @param {any} options
 * @param {{ analysis: any, callNames: Map<any, string> }} strongHookAnalysis
 * @param {(code: string, node: any, message: string) => any} makeDiagnostic
 */
export function analyzeStrongReact(
	ast,
	source,
	filename,
	options,
	strongHookAnalysis,
	makeDiagnostic,
) {
	const reactModule =
		findLeadingJsxImportSourcePragma(source) === 'react' || options?.renderer?.id === 'react';
	const { analysis, callNames } = strongHookAnalysis;
	const moduleScope = analysis.moduleScope;

	// Value imports from `react` / `react-dom*` and `octane/react` boundaries.
	const reactImports = new Map(); // binding -> { kind, source?, name? }
	const reactCompatBindings = new Set();

	for (const statement of ast?.body ?? []) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
		const request = statement.source?.value;
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.importKind === 'type' || !specifier.local?.name) continue;
			const binding = moduleScope.bindings.get(specifier.local.name);
			if (!binding) continue;
			const isNs =
				specifier.type === 'ImportNamespaceSpecifier' ||
				specifier.type === 'ImportDefaultSpecifier';
			const imported = isNs ? 'default' : (specifier.imported?.name ?? specifier.imported?.value);

			if (request === 'react' || request === 'react-dom') {
				if (isNs) {
					reactImports.set(binding, { kind: 'namespace', source: request });
				} else if (typeof imported === 'string') {
					if (isReactHook(request, imported)) {
						reactImports.set(binding, { kind: 'hook', source: request, name: imported });
					} else if (request === 'react' && REACT_WRAPPER_EXPORTS.has(imported)) {
						reactImports.set(binding, { kind: 'wrapper', source: request, name: imported });
					} else if (request === 'react-dom' && REACT_ROOT_APIS.has(imported)) {
						reactImports.set(binding, { kind: 'root', source: request });
					}
				}
			} else if (REACT_ROOT_MODULES.has(request)) {
				if (isNs) reactImports.set(binding, { kind: 'root-namespace', source: request });
				else if (REACT_ROOT_APIS.has(imported)) {
					reactImports.set(binding, { kind: 'root', source: request });
				}
			} else if (
				(request === 'octane/react' || request === 'octane/react/server') &&
				(imported === 'ReactCompat' || imported === 'ReactCompatInline')
			) {
				reactCompatBindings.add(binding);
			}
		}
	}

	const reactBoundaryRanges = [];
	if (options?.rendererBoundaries && Object.keys(options.rendererBoundaries).length > 0) {
		const boundaries = analyzeRendererBoundaries(source, {
			ast,
			filename,
			rendererBoundaries: options.rendererBoundaries,
		}).boundaries;
		for (const boundary of boundaries) {
			if (boundary.childRenderer === 'react') {
				const range = boundary.region?.range ?? boundary.region?.valueRange;
				if (range) reactBoundaryRanges.push(range);
			}
		}
	}

	// Fast exit: ordinary Octane Strong modules with no React imports or boundaries pay zero walk cost.
	if (
		!reactModule &&
		reactImports.size === 0 &&
		reactCompatBindings.size === 0 &&
		reactBoundaryRanges.length === 0
	) {
		return [];
	}

	// Track immutable local aliases & destructuring of hooks / namespaces / wrappers.
	const aliases = new Map();
	for (const { decl, bindings, kind } of analysis.declarators) {
		if (!decl.init) continue;
		const init = unwrap(decl.init);
		if (!init) continue;
		if (decl.id?.type === 'Identifier') {
			const entry = bindings.find((item) => item.pattern === decl.id);
			if (entry && (kind === 'const' || !entry.binding.reassigned)) {
				aliases.set(entry.binding, { node: init, path: [] });
			}
		} else if (decl.id?.type === 'ObjectPattern') {
			for (const prop of decl.id.properties ?? []) {
				if (prop.type !== 'Property' || prop.value?.type !== 'Identifier') continue;
				const key = staticPropertyName(prop.key, prop.computed);
				if (key === null) continue;
				const entry = bindings.find((item) => item.pattern === prop.value);
				if (entry && (kind === 'const' || !entry.binding.reassigned)) {
					aliases.set(entry.binding, { node: init, path: [key] });
				}
			}
		}
	}

	function namespaceMember(target, prop) {
		if (target?.kind !== 'namespace') return null;
		if (isReactHook(target.source, prop))
			return { kind: 'hook', source: target.source, name: prop };
		if (target.source === 'react' && REACT_WRAPPER_EXPORTS.has(prop)) {
			return { kind: 'wrapper', source: target.source, name: prop };
		}
		return null;
	}

	function resolveReactValue(expression, scope, seen = new Set()) {
		const node = unwrap(expression);
		if (!node) return null;
		if (node.type === 'Identifier') {
			const binding = resolveBinding(scope, node.name);
			if (binding === null) return null;
			const direct = reactImports.get(binding);
			if (direct !== undefined) return direct;
			const alias = aliases.get(binding);
			if (alias === undefined || seen.has(binding)) return null;
			seen.add(binding);
			let target = resolveReactValue(
				alias.node,
				analysis.nodeScopes.get(alias.node) ?? binding.scope,
				seen,
			);
			for (const prop of alias.path) target = namespaceMember(target, prop);
			return target;
		}
		if (node.type === 'MemberExpression') {
			const prop = staticPropertyName(node.property, node.computed);
			return prop === null
				? null
				: namespaceMember(resolveReactValue(node.object, scope, seen), prop);
		}
		return null;
	}

	function isReactRootCallee(callee, scope) {
		const node = unwrap(callee);
		if (node?.type === 'Identifier') {
			const binding = resolveBinding(scope, node.name);
			return binding !== null && reactImports.get(binding)?.kind === 'root';
		}
		if (node?.type === 'MemberExpression') {
			const prop = staticPropertyName(node.property, node.computed);
			if (prop === 'render') return isReactRootCallee(node.object, scope);
			if (prop !== null && REACT_ROOT_APIS.has(prop)) {
				const obj = unwrap(node.object);
				if (obj?.type === 'Identifier') {
					const info = reactImports.get(resolveBinding(scope, obj.name));
					return (
						info?.kind === 'root-namespace' ||
						(info?.kind === 'namespace' && info.source === 'react-dom')
					);
				}
			}
		}
		return false;
	}

	// Map lexical bindings to the local function AST node they initialize.
	const bindingToFn = new Map();
	for (const record of analysis.functions) {
		if (record.binding) bindingToFn.set(record.binding, record.node);
	}
	for (const { decl, bindings, kind } of analysis.declarators) {
		if (decl.id?.type !== 'Identifier') continue;
		const init = unwrap(decl.init);
		const entry = bindings.find((item) => item.pattern === decl.id);
		if (!entry || (kind !== 'const' && entry.binding.reassigned)) continue;
		if (FUNCTIONS.has(init?.type)) {
			bindingToFn.set(entry.binding, init);
		} else if (init?.type === 'CallExpression') {
			const scope = analysis.nodeScopes.get(init) ?? entry.binding.scope;
			const wrapper = resolveReactValue(init.callee, scope);
			if (
				wrapper?.kind === 'wrapper' &&
				(wrapper.name === 'memo' || wrapper.name === 'forwardRef')
			) {
				const inner = unwrap(init.arguments?.[0]);
				const target = FUNCTIONS.has(inner?.type)
					? inner
					: inner?.type === 'Identifier'
						? (bindingToFn.get(resolveBinding(scope, inner.name)) ?? null)
						: null;
				if (target) bindingToFn.set(entry.binding, target);
			}
		}
	}

	function resolveLocalFn(expression, scope) {
		const node = unwrap(expression);
		if (FUNCTIONS.has(node?.type)) return node;
		if (node?.type === 'Identifier' || node?.type === 'JSXIdentifier') {
			const binding = resolveBinding(scope, node.name);
			return binding ? (bindingToFn.get(binding) ?? null) : null;
		}
		return null;
	}

	function inReactBoundaryRange(node) {
		if (reactBoundaryRanges.length === 0 || node?.start == null || node?.end == null) return false;
		return reactBoundaryRanges.some(([start, end]) => node.start >= start && node.end <= end);
	}

	// Classify which functions in the file render with React vs Octane.
	const reactRenderedFns = new Set();
	const octaneRenderedFns = new Set();
	const fnEdges = new Map(); // callerFn -> Set<calleeFn> (JSX tags & local custom hook calls)
	const callOwners = new WeakMap(); // CallExpression -> enclosing Function node (or null)

	function addEdge(from, to) {
		if (!from || !to || from === to) return;
		let targets = fnEdges.get(from);
		if (targets === undefined) fnEdges.set(from, (targets = new Set()));
		targets.add(to);
	}

	function classifyWalk(node, ownerFn, inReactRegion) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) classifyWalk(child, ownerFn, inReactRegion);
			return;
		}
		if (
			typeof node.type !== 'string' ||
			(node.type.startsWith('TS') && !TRANSPARENT.has(node.type))
		) {
			return;
		}
		const insideReact = inReactRegion || inReactBoundaryRange(node);

		if (FUNCTIONS.has(node.type)) {
			for (const param of node.params ?? []) classifyWalk(param, node, insideReact);
			classifyWalk(node.body, node, insideReact);
			return;
		}

		if (node.type === 'JSXElement') {
			const opening = node.openingElement;
			const tagName = opening?.name;
			const scope = analysis.nodeScopes.get(opening) ?? analysis.nodeScopes.get(node);
			let isCompatHost = false;
			if (tagName?.type === 'JSXIdentifier' && scope) {
				const binding = resolveBinding(scope, tagName.name);
				if (binding !== null && reactCompatBindings.has(binding)) {
					isCompatHost = true;
				} else if (!/^[a-z]/.test(tagName.name) && !tagName.name.includes('-')) {
					const target = resolveLocalFn(tagName, scope);
					if (target !== null) {
						if (insideReact) reactRenderedFns.add(target);
						else if (ownerFn) addEdge(ownerFn, target);
						else octaneRenderedFns.add(target);
					}
				}
			}
			for (const attr of opening?.attributes ?? []) {
				if (
					isCompatHost &&
					attr.type === 'JSXAttribute' &&
					attr.name?.name === 'component' &&
					attr.value?.type === 'JSXExpressionContainer' &&
					scope
				) {
					const target = resolveLocalFn(attr.value.expression, scope);
					if (target !== null) reactRenderedFns.add(target);
				}
				classifyWalk(attr, ownerFn, insideReact);
			}
			for (const child of node.children ?? []) {
				classifyWalk(child, ownerFn, insideReact || isCompatHost);
			}
			return;
		}

		if (node.type === 'CallExpression') {
			callOwners.set(node, ownerFn);
			const scope = analysis.nodeScopes.get(node);
			if (scope) {
				const wrapper = resolveReactValue(node.callee, scope);
				if (wrapper?.kind === 'wrapper') {
					const target = resolveLocalFn(node.arguments?.[0], scope);
					if (target !== null) reactRenderedFns.add(target);
				}
				if (
					isReactRootCallee(node.callee, scope) ||
					(wrapper?.kind === 'wrapper' && wrapper.name === 'createElement')
				) {
					classifyWalk(node.callee, ownerFn, insideReact);
					for (const arg of node.arguments ?? []) classifyWalk(arg, ownerFn, true);
					return;
				}
				// Track calls to local custom hooks so React-only hooks inherit React ownership.
				const callee = unwrap(node.callee);
				if (callee?.type === 'Identifier' && /^use[A-Z]/.test(callee.name)) {
					const target = resolveLocalFn(callee, scope);
					if (target !== null && ownerFn) addEdge(ownerFn, target);
				}
			}
			const iife = immediatelyInvokedFunction(node);
			if (iife !== null) {
				for (const param of iife.params ?? []) classifyWalk(param, ownerFn, insideReact);
				classifyWalk(iife.body, ownerFn, insideReact);
				for (const arg of node.arguments ?? []) classifyWalk(arg, ownerFn, insideReact);
				return;
			}
		}

		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) {
				classifyWalk(node[key], ownerFn, insideReact);
			}
		}
	}

	classifyWalk(ast.body, null, reactModule);

	// Propagate Octane vs React ownership through local JSX tags and custom hooks.
	if (!reactModule) {
		for (const record of analysis.functions) {
			if (record.node.body?.type === 'JSXCodeBlock') octaneRenderedFns.add(record.node);
		}
		propagateGraph(octaneRenderedFns, fnEdges);
		// A function rendered from Octane (or written as `@{ ... }`) is never exclusively React-rendered.
		for (const fn of octaneRenderedFns) reactRenderedFns.delete(fn);
		propagateGraph(
			reactRenderedFns,
			fnEdges,
			(target) => !octaneRenderedFns.has(target) && target.body?.type !== 'JSXCodeBlock',
		);
	}

	const isReactFn = (fn) => reactModule || (fn != null && reactRenderedFns.has(fn));

	const diagnostics = [];
	const reported = new WeakMap();
	function addDiagnostic(code, node, message) {
		let codes = reported.get(node);
		if (codes?.has(code)) return;
		if (codes === undefined) reported.set(node, (codes = new Set()));
		codes.add(code);
		diagnostics.push(makeDiagnostic(code, node, message));
	}

	function resolveOctaneHook(call, scope) {
		const hook = callNames.get(call);
		if (!hook || !isOctaneHookName(hook)) return null;
		const callee = unwrap(call.callee);
		if (callee?.type === 'Identifier') {
			return resolveBinding(scope, callee.name)?.octaneImport != null ? hook : null;
		}
		if (callee?.type === 'MemberExpression') {
			const obj = unwrap(callee.object);
			if (obj?.type === 'Identifier' && resolveBinding(scope, obj.name)?.octaneNamespace === true) {
				return hook;
			}
		}
		return null;
	}

	// Check 1: Wrong renderer hooks.
	for (const { call, scope } of analysis.calls) {
		const ownerFn = callOwners.get(call) ?? null;
		const reactHook = resolveReactValue(call.callee, scope);
		if (reactHook?.kind === 'hook') {
			if (!isReactFn(ownerFn)) {
				addDiagnostic(
					STRONG_WRONG_RENDERER_HOOK,
					call,
					`This template renders with Octane. Import \`${reactHook.name}\` from \`octane\` instead of \`${reactHook.source}\`.`,
				);
			}
			continue;
		}
		if (isReactFn(ownerFn)) {
			const octaneHook = resolveOctaneHook(call, scope);
			if (octaneHook !== null) {
				const reactSource = REACT_DOM_HOOKS.has(octaneHook)
					? 'react-dom'
					: REACT_HOOKS.has(octaneHook)
						? 'react'
						: null;
				addDiagnostic(
					STRONG_WRONG_RENDERER_HOOK,
					call,
					reactSource !== null
						? `This component renders with React. Import \`${octaneHook}\` from \`${reactSource}\` instead of \`octane\`.`
						: `This component renders with React, which does not support Octane's \`${octaneHook}\` hook.`,
				);
			}
		}
	}

	// Check 4: Order-sensitive hooks called conditionally or after an early return in React mode.
	function orderSensitiveHookName(call, scope) {
		const reactHook = resolveReactValue(call.callee, scope);
		if (reactHook?.kind === 'hook') {
			return isOrderSensitiveReactHook(reactHook.name) ? reactHook.name : null;
		}
		const callee = unwrap(call.callee);
		if (callee?.type === 'Identifier') {
			const name = callee.name;
			if (/^use[A-Z]/.test(name) && name !== 'useContext') {
				const binding = resolveBinding(scope, name);
				// Skip Octane imports already reported as wrong-renderer hooks.
				if (binding?.octaneImport != null) return null;
				return name;
			}
		}
		return null;
	}

	function checkReactHookOrder(fn) {
		function walkStatements(statements, conditional, afterEarlyExit) {
			let exited = afterEarlyExit;
			for (const statement of statements ?? []) {
				walkNode(statement, conditional, exited);
				if (statementHasExit(statement)) exited = true;
			}
			return exited;
		}

		function walkNode(node, conditional, afterEarlyExit) {
			if (node == null || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) walkNode(child, conditional, afterEarlyExit);
				return;
			}
			if (
				typeof node.type !== 'string' ||
				(node.type.startsWith('TS') && !TRANSPARENT.has(node.type)) ||
				FUNCTIONS.has(node.type)
			) {
				return;
			}

			switch (node.type) {
				case 'BlockStatement':
					walkStatements(node.body, conditional, afterEarlyExit);
					return;
				case 'JSXCodeBlock': {
					const exited = walkStatements(node.body, conditional, afterEarlyExit);
					walkNode(node.render, conditional, exited);
					return;
				}
				case 'IfStatement':
				case 'JSXIfExpression':
				case 'ConditionalExpression':
					walkNode(node.test, conditional, afterEarlyExit);
					walkNode(node.consequent, true, afterEarlyExit);
					walkNode(node.alternate, true, afterEarlyExit);
					return;
				case 'LogicalExpression':
					walkNode(node.left, conditional, afterEarlyExit);
					walkNode(node.right, true, afterEarlyExit);
					return;
				case 'SwitchStatement':
				case 'JSXSwitchExpression':
					walkNode(node.discriminant, conditional, afterEarlyExit);
					for (const branch of node.cases ?? []) {
						walkNode(branch.test, true, afterEarlyExit);
						walkStatements(branch.consequent, true, afterEarlyExit);
					}
					return;
				case 'ForStatement':
					walkNode(node.init, conditional, afterEarlyExit);
					walkNode(node.test, conditional, afterEarlyExit);
					walkNode(node.update, true, afterEarlyExit);
					walkNode(node.body, true, afterEarlyExit);
					return;
				case 'ForInStatement':
				case 'ForOfStatement':
					walkNode(node.left, conditional, afterEarlyExit);
					walkNode(node.right, conditional, afterEarlyExit);
					walkNode(node.body, true, afterEarlyExit);
					return;
				case 'JSXForExpression':
					walkNode(node.right, conditional, afterEarlyExit);
					walkNode(node.key, true, afterEarlyExit);
					walkNode(node.body, true, afterEarlyExit);
					walkNode(node.empty, true, afterEarlyExit);
					return;
				case 'WhileStatement':
					walkNode(node.test, conditional, afterEarlyExit);
					walkNode(node.body, true, afterEarlyExit);
					return;
				case 'DoWhileStatement':
					walkNode(node.body, true, afterEarlyExit);
					walkNode(node.test, true, afterEarlyExit);
					return;
				case 'TryStatement':
					walkNode(node.block, conditional, afterEarlyExit);
					if (node.handler) walkNode(node.handler.body, true, afterEarlyExit);
					walkNode(node.finalizer, conditional, afterEarlyExit);
					return;
				case 'JSXTryExpression':
					walkNode(node.body, conditional, afterEarlyExit);
					walkNode(node.pending, true, afterEarlyExit);
					walkNode(node.catch, true, afterEarlyExit);
					return;
				case 'CallExpression': {
					const scope = analysis.nodeScopes.get(node);
					if (scope && (conditional || afterEarlyExit)) {
						const hook = orderSensitiveHookName(node, scope);
						if (hook !== null) {
							addDiagnostic(
								STRONG_REACT_HOOK_ORDER,
								node,
								conditional
									? `Strong mode does not allow calling \`${hook}\` conditionally in React mode; React identifies hooks by call order, so every render must call the same hooks in the same order. Move \`${hook}\` to the top level of the component or custom hook, or use \`use()\` for conditional reads.`
									: `Strong mode does not allow calling \`${hook}\` after an early return in React mode; React identifies hooks by call order, so every render must call the same hooks in the same order. Move \`${hook}\` above the early return, or extract the later branch into a child component.`,
							);
						}
					}
					const iife = immediatelyInvokedFunction(node);
					walkNode(iife !== null ? iife.body : node.callee, conditional, afterEarlyExit);
					for (const arg of node.arguments ?? []) walkNode(arg, conditional, afterEarlyExit);
					return;
				}
			}

			for (const key in node) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) {
					walkNode(node[key], conditional, afterEarlyExit);
				}
			}
		}

		walkNode(fn.body, false, false);
	}

	for (const record of analysis.functions) {
		if (isReactFn(record.node)) checkReactHookOrder(record.node);
	}

	return diagnostics;
}
