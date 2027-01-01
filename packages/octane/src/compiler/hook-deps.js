// Compiler-owned dependency inference for hooks whose dependency list is
// omitted. The same analysis feeds the full TSRX/TSX compiler and the
// surgical plain-TS hook pass, keeping custom hooks and components aligned.

import { builders as b } from '@tsrx/core';
import { REF_HOOKS } from './hook-names.js';
import { hookMethodName } from './hook-methods.js';
import { hasInlineMemoDirectEval } from './inline-hook-memo.js';
import { isDirectSignalHandleExpression } from './native-attribute-reads.js';

export const STRONG_AUTOMATIC_MEMO_UNSUPPORTED = 'OCTANE_STRONG_AUTOMATIC_MEMO_UNSUPPORTED';

const DEPENDENCY_HOOKS = new Map([
	['useEffect', { callback: 0, deps: 1 }],
	['useLayoutEffect', { callback: 0, deps: 1 }],
	['useInsertionEffect', { callback: 0, deps: 1 }],
	['useMemo', { callback: 0, deps: 1 }],
	['useCallback', { callback: 0, deps: 1 }],
	['useImperativeHandle', { callback: 1, deps: 2 }],
	['useTrackedLayoutSnapshot', { callback: 0, deps: 2 }],
]);

const STABLE_TUPLE_RESULTS = new Map([
	['useState', new Set([1, 2])],
	['useLinkedState', new Set([1, 2])],
	['useReducer', new Set([1, 2])],
	['useTransition', new Set([1])],
	['useActionState', new Set([1])],
	['useFormState', new Set([1])],
	['useOptimistic', new Set([1])],
]);

const AST_META_KEYS = new Set(['loc', 'start', 'end', 'range', 'metadata', 'parent']);
const TS_VALUE_WRAPPERS = new Set([
	'TSAsExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'ParenthesizedExpression',
]);

// How these nodes use a child value: `read` takes its members without sharing the
// object, and `call` passes it as a method receiver. Any other use shares it.
const CHILD_USES = {
	AssignmentExpression: { left: 'write' },
	CallExpression: { callee: 'call' },
	ForInStatement: { left: 'write' },
	ForOfStatement: { left: 'write' },
	JSXExpressionContainer: { expression: 'read' },
	JSXSpreadAttribute: { argument: 'read' },
	SpreadElement: { argument: 'read' },
	TaggedTemplateExpression: { tag: 'call' },
	UpdateExpression: { argument: 'write' },
	VariableDeclarator: { id: 'read' },
};
// These nodes use their child the way their own parent uses them.
const USE_WRAPPERS = new Set([
	...TS_VALUE_WRAPPERS,
	'ChainExpression',
	'ObjectPattern',
	'ArrayPattern',
	'AssignmentPattern',
	'RestElement',
	'Property',
]);

// Built-in methods that change their receiver.
const MUTATING_METHODS = new Set([
	'copyWithin',
	'fill',
	'pop',
	'push',
	'reverse',
	'shift',
	'sort',
	'splice',
	'unshift',
	'set',
	'delete',
	'clear',
	'add',
]);
// Built-in methods that only read their receiver, return something new, and run
// any callback before they return.
const READING_METHODS = new Set([
	'concat',
	'entries',
	'every',
	'filter',
	'flat',
	'flatMap',
	'forEach',
	'from',
	'keys',
	'map',
	'reduce',
	'reduceRight',
	'slice',
	'some',
	'toReversed',
	'toSorted',
	'toSpliced',
	'values',
]);
// Built-in methods that pass their callbacks' results into their own.
const FEEDING_METHODS = new Set(['flatMap', 'from', 'map', 'reduce', 'reduceRight']);
// Built-in methods that run their callbacks before they return.
const CALLING_METHODS = new Set([
	...READING_METHODS,
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'sort',
]);
// An unused result of one of these leaves the results it is made of unused too.
const RESULT_WRAPPERS = new Set([
	...TS_VALUE_WRAPPERS,
	'AwaitExpression',
	'ChainExpression',
	'ConditionalExpression',
	'LogicalExpression',
	'UnaryExpression',
]);

let nextBindingId = 0;

function createScope(parent, kind) {
	return { parent, kind, bindings: new Map(), invokedInPlace: false };
}

function declareName(scope, name, details = null) {
	let binding = scope.bindings.get(name);
	if (binding === undefined) {
		binding = {
			id: nextBindingId++,
			name,
			scope,
			imported: false,
			// A ref is invariant too, but its contents must not become
			// render-time dependencies of a deferred callback.
			dependencyOmission: null,
			moduleImmutable: false,
			reassigned: false,
			objectPaths: null,
			octaneImport: null,
			octaneNamespace: false,
			hookRuntimeImport: null,
			hookRuntimeNamespace: false,
			customHookImport: null,
		};
		scope.bindings.set(name, binding);
	}
	if (details?.imported) binding.imported = true;
	if (details?.moduleImmutable) binding.moduleImmutable = true;
	if (details?.octaneImport) binding.octaneImport = details.octaneImport;
	if (details?.octaneNamespace) binding.octaneNamespace = true;
	if (details?.hookRuntimeImport) binding.hookRuntimeImport = details.hookRuntimeImport;
	if (details?.hookRuntimeNamespace) binding.hookRuntimeNamespace = true;
	if (details?.customHookImport) binding.customHookImport = details.customHookImport;
	return binding;
}

function declarePattern(pattern, scope, details = null) {
	if (!pattern) return;
	switch (pattern.type) {
		case 'Identifier':
			declareName(scope, pattern.name, details);
			return;
		case 'ObjectPattern':
			for (const prop of pattern.properties || []) {
				declarePattern(prop.type === 'RestElement' ? prop.argument : prop.value, scope, details);
			}
			return;
		case 'ArrayPattern':
			for (const element of pattern.elements || []) declarePattern(element, scope, details);
			return;
		case 'AssignmentPattern':
			declarePattern(pattern.left, scope, details);
			return;
		case 'RestElement':
			declarePattern(pattern.argument, scope, details);
	}
}

function resolveBinding(scope, name) {
	for (let current = scope; current !== null; current = current.parent) {
		const binding = current.bindings.get(name);
		if (binding !== undefined) return binding;
	}
	return null;
}

function nearestFunctionScope(scope) {
	let current = scope;
	while (current.parent !== null && current.kind !== 'function' && current.kind !== 'module') {
		current = current.parent;
	}
	return current;
}

function unwrapExport(node) {
	if (
		node?.type === 'ExportNamedDeclaration' ||
		node?.type === 'ExportDefaultDeclaration' ||
		node?.type === 'DeclareExportDeclaration'
	) {
		return node.declaration;
	}
	return node;
}

function predeclareDirect(
	statements,
	scope,
	hookRuntimeModules,
	bindingsOnly = false,
	builtinImports = null,
) {
	for (const original of statements || []) {
		if (original.type === 'ImportDeclaration') {
			if (bindingsOnly && original.importKind === 'type') continue;
			const request = original.source?.value;
			const isHookRuntime = hookRuntimeModules.has(request);
			const isOctane = request === 'octane';
			for (const specifier of original.specifiers || []) {
				if (bindingsOnly && specifier.importKind === 'type') continue;
				const imported = specifier.imported?.name;
				// An import proven to be an Octane built-in under another name
				// reads as that built-in imported from `octane`.
				const builtin = isHookRuntime
					? null
					: (builtinImports?.find(
							(entry) => entry.source === request && entry.imported === imported,
						)?.hook ?? null);
				declareName(scope, specifier.local.name, {
					imported: true,
					octaneImport: isOctane ? imported : builtin,
					octaneNamespace: isOctane && specifier.type === 'ImportNamespaceSpecifier',
					hookRuntimeImport: isHookRuntime ? imported : builtin,
					hookRuntimeNamespace: isHookRuntime && specifier.type === 'ImportNamespaceSpecifier',
					customHookImport:
						!isHookRuntime &&
						builtin === null &&
						original.importKind !== 'type' &&
						specifier.importKind !== 'type' &&
						(/^use[A-Z]/.test(imported ?? '') || /^use[A-Z]/.test(specifier.local.name))
							? (imported ?? specifier.local.name)
							: null,
				});
			}
			continue;
		}
		const node = unwrapExport(original);
		if (!node) continue;
		// A module-scope `const`/`function`/`class` is evaluated once for the
		// program's lifetime, so its identity is fixed exactly like an import's.
		// `var` and `let` are excluded: any later statement may rebind them.
		// Function and class bindings are writable, so their claim is provisional
		// here and withdrawn by `reassigned` at marking time.
		const atModuleScope = scope.kind === 'module';
		if (node.type === 'VariableDeclaration') {
			const target = node.kind === 'var' ? nearestFunctionScope(scope) : scope;
			const details = atModuleScope && node.kind === 'const' ? { moduleImmutable: true } : null;
			for (const decl of node.declarations || []) declarePattern(decl.id, target, details);
		} else if (
			(node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') &&
			node.id
		) {
			declareName(scope, node.id.name, atModuleScope ? { moduleImmutable: true } : null);
		}
	}
}

function collectHoistedVars(node, functionScope, root = true, bindingsOnly = false, visit = null) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) collectHoistedVars(child, functionScope, false, bindingsOnly, visit);
		return;
	}
	if (!root && (isFunction(node) || node.type === 'JSXCodeBlock')) return;
	if (
		['JSXIfExpression', 'JSXForExpression', 'JSXSwitchExpression', 'JSXTryExpression'].includes(
			node.type,
		)
	)
		return;
	if (
		bindingsOnly &&
		(isFunction(node) ||
			node.type === 'JSXSwitchExpression' ||
			(!root && node.type === 'StaticBlock') ||
			node.type === 'ClassDeclaration' ||
			node.type === 'ClassExpression' ||
			node.type === 'TSModuleDeclaration')
	) {
		return;
	}
	if (node.type === 'VariableDeclaration' && node.kind === 'var') {
		for (const decl of node.declarations || []) {
			if (visit === null) declarePattern(decl.id, functionScope);
			else visit(decl.id, node);
		}
	}
	for (const key in node) {
		if (AST_META_KEYS.has(key)) continue;
		collectHoistedVars(node[key], functionScope, false, bindingsOnly, visit);
	}
}

export function forEachHoistedVarPattern(statements, visit) {
	collectHoistedVars(statements, null, true, true, visit);
}

function isFunction(node) {
	return (
		node?.type === 'FunctionDeclaration' ||
		node?.type === 'FunctionExpression' ||
		node?.type === 'ArrowFunctionExpression'
	);
}

function callbackReferenceRoot(node) {
	const value = unwrapValue(node);
	if (value?.type === 'Identifier') return value;
	if (value?.type === 'ChainExpression') return callbackReferenceRoot(value.expression);
	if (value?.type === 'MemberExpression') return callbackReferenceRoot(value.object);
	return null;
}

function unwrapValue(node) {
	while (node && TS_VALUE_WRAPPERS.has(node.type)) node = node.expression;
	return node;
}

/** The binding and property names of a plain read such as `row.user.id`. */
function readPath(node, scope) {
	const names = [];
	let value = unwrapValue(node);
	for (; value?.type === 'MemberExpression'; value = unwrapValue(value.object)) {
		if (value.computed || value.optional) return null;
		names.unshift(value.property.name);
	}
	const binding = value?.type === 'Identifier' ? resolveBinding(scope, value.name) : null;
	return binding === null ? null : { binding, names };
}

/** Rendering a row reads its key, so every object on the way to it exists. */
function recordKeyPaths(key, scope) {
	const read = readPath(key, scope);
	if (read === null || read.binding.scope !== scope) return;
	read.binding.objectPaths = new Set(
		read.names.map((_, end) => read.names.slice(0, end).join('.')),
	);
}

function propertyName(property, computed) {
	const key = unwrapValue(property);
	return computed ? (key?.type === 'Literal' ? key.value : null) : key?.name;
}

function isUnshadowedUndefined(node, scope) {
	const value = unwrapValue(node);
	return (
		value?.type === 'Identifier' &&
		value.name === 'undefined' &&
		resolveBinding(scope, value.name) === null
	);
}

function canonicalHookName(call, scope, onlyImported) {
	const callee = unwrapValue(call?.callee);
	if (!callee) return null;
	if (callee.type === 'Identifier') {
		const binding = resolveBinding(scope, callee.name);
		if (binding?.hookRuntimeImport) return binding.hookRuntimeImport;
		if (onlyImported) return null;
		return callee.name;
	}
	if (
		callee.type === 'MemberExpression' &&
		!callee.computed &&
		callee.object?.type === 'Identifier' &&
		callee.property?.type === 'Identifier'
	) {
		const binding = resolveBinding(scope, callee.object.name);
		if (binding?.hookRuntimeNamespace) return callee.property.name;
	}
	return null;
}

function canonicalOctaneHookName(call, scope) {
	const callee = unwrapValue(call?.callee);
	if (callee?.type === 'Identifier') {
		return resolveBinding(scope, callee.name)?.octaneImport ?? null;
	}
	if (
		callee?.type === 'MemberExpression' &&
		!callee.computed &&
		callee.object?.type === 'Identifier' &&
		callee.property?.type === 'Identifier' &&
		resolveBinding(scope, callee.object.name)?.octaneNamespace
	) {
		return callee.property.name;
	}
	return null;
}

// The full compiler gives every `use[A-Z]` identifier call a withSlot boundary
// by name. The plain pass keeps lexical provenance: a hook-named binding this
// module declares (a function, value, or parameter) is a custom-hook call site,
// so two calls to one local hook keep independent state. Unbound globals and
// differently named helpers keep their authored call. `useContext` needs no
// boundary because context identity, not a slot, keys it.
function isLocalCustomHookBinding(binding) {
	return (
		binding != null &&
		!binding.imported &&
		binding.name !== 'useContext' &&
		/^use[A-Z]/.test(binding.name)
	);
}

// A call evaluated while the module initializes runs outside every render, so it
// needs no boundary. The plain pass appends its slot constants after the
// module body, where such a call would read them before initialization. Static
// blocks and static fields of a module-level class run then too; an instance
// field initializer runs with each construction, as a constructor body does.
// The body of a function invoked in place runs with the code around it.
function withinFunction(scope) {
	for (let current = scope; current !== null; current = current.parent) {
		if (
			(current.kind === 'function' && !current.invokedInPlace) ||
			current.kind === 'initializer'
		) {
			return true;
		}
	}
	return false;
}

// The function a call runs in place: `(() => …)()`, or `(function () { … })`
// with `.call(…)` or `.apply(…)`. An async body that resumes after an await
// still runs outside every render. A generator body waits for `.next()`, which
// a render may call, so it does not count.
function immediatelyInvokedFunction(call) {
	let callee = unwrapValue(call.callee);
	if (
		callee?.type === 'MemberExpression' &&
		!callee.computed &&
		callee.property.type === 'Identifier' &&
		(callee.property.name === 'call' || callee.property.name === 'apply')
	) {
		callee = unwrapValue(callee.object);
	}
	return (callee?.type === 'ArrowFunctionExpression' || callee?.type === 'FunctionExpression') &&
		callee.generator !== true
		? callee
		: null;
}

function directCallBinding(call, scope) {
	const callee = call?.callee;
	return callee?.type === 'Identifier' ? resolveBinding(scope, callee.name) : null;
}

function directParameterBinding(parameter, scope) {
	const value = unwrapValue(parameter);
	return value?.type === 'Identifier' ? resolveBinding(scope, value.name) : null;
}

function hasFullCompilerHookBoundary(call, importedName) {
	if (call?.optional === true) return false;
	if (call?.callee?.type === 'Identifier') return true;
	return (
		importedName !== null &&
		call?.callee?.type === 'MemberExpression' &&
		!call.callee.computed &&
		call.callee.object?.type === 'Identifier' &&
		call.callee.property?.type === 'Identifier'
	);
}

// `writes`, when given, records where each binding is last assigned (the end
// of `site`), individual sites for repeated writes and whether any is deferred.
function markReassignedPattern(pattern, scope, writes = null, site = null) {
	const value = unwrapValue(pattern);
	if (!value) return;
	if (value.type === 'Identifier') {
		const binding = resolveBinding(scope, value.name);
		if (binding === null) return;
		binding.reassigned = true;
		if (writes !== null)
			recordWrite(
				writes,
				binding,
				site.end,
				nearestFunctionScope(scope) !== nearestFunctionScope(binding.scope),
			);
		return;
	}
	if (value.type === 'AssignmentPattern') {
		markReassignedPattern(value.left, scope, writes, site);
	} else if (value.type === 'RestElement') {
		markReassignedPattern(value.argument, scope, writes, site);
	} else if (value.type === 'ArrayPattern') {
		for (const element of value.elements || []) markReassignedPattern(element, scope, writes, site);
	} else if (value.type === 'ObjectPattern') {
		for (const property of value.properties || []) {
			markReassignedPattern(
				property.type === 'RestElement' ? property.argument : property.value,
				scope,
				writes,
				site,
			);
		}
	}
}

function recordWrite(writes, binding, end, deferred) {
	const previous = writes.get(binding);
	if (previous === undefined) writes.set(binding, { end, deferred });
	else {
		(previous.sites ??= [previous.end]).push(end);
		if (end > previous.end) previous.end = end;
		if (deferred) previous.deferred = true;
	}
}

function buildScopes(
	ast,
	onlyImported,
	hookRuntimeModules,
	bindingsOnly = false,
	builtinImports = null,
) {
	nextBindingId = 0;
	const moduleScope = createScope(null, 'module');
	const nodeScopes = new WeakMap();
	const functionScopes = new WeakMap();
	const functionBodies = new WeakSet();
	const invokedInPlace = new WeakSet();
	const declarators = [];
	const classes = [];
	const candidates = [];
	const calls = [];
	const functions = [];
	const functionRecords = new WeakMap();
	const trustedHookNames = new WeakMap();
	const callAnnotations = new Map();
	const declarationBindings = bindingsOnly ? new Map() : null;
	const firstDefinitions = bindingsOnly ? new Map() : null;
	const writes = new Map();
	predeclareDirect(ast.body, moduleScope, hookRuntimeModules, bindingsOnly, builtinImports);
	collectHoistedVars(ast, moduleScope, true, bindingsOnly);

	function rememberBindings(bindings, definesValue = true) {
		if (declarationBindings === null || firstDefinitions === null) return;
		for (const { pattern, binding } of bindings) {
			declarationBindings.set(pattern, binding);
			if (!definesValue) continue;
			const previous = firstDefinitions.get(binding);
			if (previous !== undefined && previous !== pattern) binding.reassigned = true;
			else firstDefinitions.set(binding, pattern);
		}
	}

	function rememberPattern(pattern, scope, definesValue = true) {
		if (!bindingsOnly) return;
		if (pattern?.type === 'TSParameterProperty') pattern = pattern.parameter;
		const bindings = [];
		collectPatternBindings(pattern, scope, bindings);
		rememberBindings(bindings, definesValue);
	}

	function invalidateVisibleBindings(scope) {
		for (let current = scope; current !== null; current = current.parent) {
			for (const binding of current.bindings.values()) {
				binding.reassigned = true;
				recordWrite(writes, binding, Infinity, true);
			}
		}
	}

	function walk(node, scope) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child, scope);
			return;
		}
		if (!bindingsOnly) nodeScopes.set(node, scope);
		if (
			bindingsOnly &&
			(node.type === 'TSInstantiationExpression' || node.type === 'TSExportAssignment')
		) {
			walk(node.expression, scope);
			return;
		}

		if (isFunction(node)) {
			if (node.body) functionBodies.add(node.body);
			const fnScope = createScope(scope, 'function');
			if (invokedInPlace.has(node)) fnScope.invokedInPlace = true;
			const record = bindingsOnly
				? null
				: {
						node,
						scope: fnScope,
						binding:
							node.type === 'FunctionDeclaration' && node.id
								? resolveBinding(scope, node.id.name)
								: null,
						parameters: null,
						stableDefinition: node.type === 'FunctionDeclaration',
					};
			if (record !== null) {
				functionScopes.set(node, fnScope);
				functions.push(record);
				functionRecords.set(node, record);
			}
			if (bindingsOnly && node.type === 'FunctionDeclaration' && node.id) {
				rememberPattern(node.id, scope);
			}
			if (node.type === 'FunctionExpression' && node.id) {
				declareName(fnScope, node.id.name);
				if (bindingsOnly) rememberPattern(node.id, fnScope);
			}
			if (node.type !== 'ArrowFunctionExpression') declareName(fnScope, 'arguments');
			for (const param of node.params || []) {
				declarePattern(
					bindingsOnly && param.type === 'TSParameterProperty' ? param.parameter : param,
					fnScope,
				);
			}
			if (record !== null) {
				record.parameters = (node.params || []).map((param) =>
					directParameterBinding(param, fnScope),
				);
			}
			if (record !== null) {
				// A component gets a props object from its parent. Only a root rendered
				// without props has none. A `.map()` row's key is on the element that its
				// callback returns.
				const props = record.parameters[0];
				if (props && node.type === 'FunctionDeclaration' && /^[A-Z]/.test(node.id?.name))
					props.objectPaths = new Set(['']);
				const key = unwrapValue(node.body)?.openingElement?.attributes.find(
					(attribute) => attribute.type === 'JSXAttribute' && attribute.name.name === 'key',
				);
				if (key) recordKeyPaths(key.value?.expression, fnScope);
			}
			if (bindingsOnly) {
				for (const param of node.params || []) rememberPattern(param, fnScope);
				// Parameter defaults cannot see declarations in the function body.
				// Afterwards, share the direct body with the parameters so legal var
				// and function redeclarations count as competing value definitions.
				for (const param of node.params || []) walkPatternDefaults(param, fnScope);
				collectHoistedVars(node.body, fnScope, true, true);
				if (node.body?.type === 'BlockStatement' || node.body?.type === 'JSXCodeBlock') {
					predeclareDirect(node.body.body, fnScope, hookRuntimeModules, true);
					for (const statement of node.body.body || []) walk(statement, fnScope);
					if (node.body.type === 'JSXCodeBlock') walk(node.body.render, fnScope);
				} else {
					walk(node.body, fnScope);
				}
			} else {
				collectHoistedVars(node.body, fnScope);
				for (const param of node.params || []) walkPatternDefaults(param, fnScope);
				walk(node.body, fnScope);
			}
			return;
		}

		if (bindingsOnly && node.type === 'ImportDeclaration') {
			if (node.importKind !== 'type') {
				for (const specifier of node.specifiers || []) {
					if (specifier.importKind !== 'type') rememberPattern(specifier.local, scope);
				}
			}
			return;
		}

		if (
			bindingsOnly &&
			node.declare !== true &&
			((node.type === 'TSModuleDeclaration' && node.kind !== 'global') ||
				node.type === 'TSEnumDeclaration')
		) {
			// The dependency walk deliberately skips TypeScript-only syntax. Runtime
			// namespaces and enum initializers can still write their enclosing scope.
			invalidateVisibleBindings(scope);
			return;
		}

		if (bindingsOnly && (node.type === 'ClassDeclaration' || node.type === 'ClassExpression')) {
			if (node.type === 'ClassDeclaration' && node.id) rememberPattern(node.id, scope);
			const classScope = createScope(scope, 'block');
			if (node.id) declarePattern(node.id, classScope);
			for (const decorator of node.decorators || []) walk(decorator, scope);
			walk(node.superClass, classScope);
			walk(node.body, classScope);
			return;
		}

		if (
			node.type === 'BlockStatement' ||
			node.type === 'StaticBlock' ||
			node.type === 'JSXCodeBlock'
		) {
			const blockScope = createScope(
				scope,
				(bindingsOnly && node.type === 'StaticBlock') ||
					(node.type === 'JSXCodeBlock' && !functionBodies.has(node))
					? 'function'
					: 'block',
			);
			if (
				(bindingsOnly && node.type === 'StaticBlock') ||
				(node.type === 'JSXCodeBlock' && !functionBodies.has(node))
			) {
				collectHoistedVars(node, blockScope, true, bindingsOnly);
			}
			predeclareDirect(node.body, blockScope, hookRuntimeModules, bindingsOnly);
			for (const statement of node.body || []) walk(statement, blockScope);
			// TSRX's final render node lives beside the setup-statement list.
			if (node.type === 'JSXCodeBlock') walk(node.render, blockScope);
			return;
		}

		if (
			!bindingsOnly &&
			(node.type === 'PropertyDefinition' || node.type === 'AccessorProperty') &&
			node.static !== true &&
			node.value != null
		) {
			// Decorators and a computed key run with the class definition; the
			// initializer runs with each construction (see withinFunction).
			const initializerScope = createScope(scope, 'initializer');
			for (const key in node) {
				if (AST_META_KEYS.has(key) || key === 'typeAnnotation') continue;
				walk(node[key], key === 'value' ? initializerScope : scope);
			}
			return;
		}

		if (node.type === 'CatchClause') {
			const catchScope = createScope(scope, 'block');
			declarePattern(node.param, catchScope);
			if (bindingsOnly) rememberPattern(node.param, catchScope);
			if (node.resetParam) {
				declarePattern(node.resetParam, catchScope);
				rememberPattern(node.resetParam, catchScope);
			}
			walkPatternDefaults(node.param, catchScope);
			walk(node.body, catchScope);
			return;
		}

		if (node.type === 'JSXSwitchExpression') {
			// A template arm has a scope of its own, like the block of an `@if`. For
			// `bindingsOnly` it is a separate callback: its `var` declarations belong
			// to that callback, rather than to the enclosing function or another arm
			// with a declaration of the same name.
			walk(node.discriminant, scope);
			for (const switchCase of node.cases || []) {
				walk(switchCase.test, scope);
				const caseScope = createScope(scope, bindingsOnly ? 'function' : 'block');
				if (bindingsOnly) collectHoistedVars(switchCase.consequent, caseScope, true, true);
				else nodeScopes.set(switchCase, caseScope);
				predeclareDirect(switchCase.consequent, caseScope, hookRuntimeModules, bindingsOnly);
				for (const statement of switchCase.consequent || []) walk(statement, caseScope);
			}
			return;
		}

		if (node.type === 'SwitchStatement') {
			// A switch body is one lexical scope shared by every unbraced case.
			// Predeclare the direct case statements together so let/const/function
			// captures resolve even when their declaration appears in a case list
			// rather than a BlockStatement body.
			const switchScope = createScope(scope, 'block');
			const statements = [];
			for (const switchCase of node.cases || []) {
				statements.push(...(switchCase.consequent || []));
			}
			predeclareDirect(statements, switchScope, hookRuntimeModules, bindingsOnly);
			walk(node.discriminant, scope);
			for (const switchCase of node.cases || []) {
				if (!bindingsOnly) nodeScopes.set(switchCase, switchScope);
				walk(switchCase.test, switchScope);
				for (const statement of switchCase.consequent || []) walk(statement, switchScope);
			}
			return;
		}

		if (
			node.type === 'ForStatement' ||
			node.type === 'ForInStatement' ||
			node.type === 'ForOfStatement' ||
			node.type === 'JSXForExpression'
		) {
			const loopScope = createScope(scope, 'block');
			const loopType = node.type === 'JSXForExpression' ? node.statementType : node.type;
			const declaration = loopType === 'ForStatement' ? node.init : node.left;
			if (
				declaration?.type === 'VariableDeclaration' &&
				(declaration.kind !== 'var' || node.type === 'JSXForExpression')
			) {
				for (const decl of declaration.declarations || []) declarePattern(decl.id, loopScope);
			} else if (node.type === 'JSXForExpression') {
				// A bare template row header declares its own writable row binding.
				declarePattern(declaration, loopScope);
				rememberPattern(declaration, loopScope);
			}
			if (loopType === 'ForStatement') {
				walk(node.init, loopScope);
				walk(node.test, loopScope);
				walk(node.update, loopScope);
			} else {
				walk(node.left, loopScope);
				if (node.left?.type !== 'VariableDeclaration' && node.type !== 'JSXForExpression')
					markReassignedPattern(node.left, loopScope, writes, node);
				else if (bindingsOnly && node.left.kind === 'var') {
					for (const decl of node.left.declarations || [])
						markReassignedPattern(decl.id, loopScope);
				}
				walk(node.right, node.type === 'JSXForExpression' ? scope : loopScope);
			}
			if (node.type === 'JSXForExpression') {
				declarePattern(node.index, loopScope);
				rememberPattern(node.index, loopScope);
				walk(node.key, loopScope);
				if (!bindingsOnly) recordKeyPaths(node.key, loopScope);
			}
			walk(node.body, loopScope);
			if (node.type === 'JSXForExpression') walk(node.empty, scope);
			return;
		}

		if (!bindingsOnly && node.type === 'ClassDeclaration' && node.id) {
			const binding = resolveBinding(scope, node.id.name);
			if (binding !== null) classes.push({ binding, end: node.end });
		}

		if (node.type === 'VariableDeclaration') {
			for (const decl of node.declarations || []) {
				if (!bindingsOnly) nodeScopes.set(decl, scope);
				const bindings = [];
				collectPatternBindings(decl.id, scope, bindings);
				if (bindingsOnly) rememberBindings(bindings, node.kind !== 'var' || decl.init != null);
				else declarators.push({ decl, bindings, kind: node.kind });
				walkPatternDefaults(decl.id, scope);
				walk(decl.init, scope);
			}
			return;
		}

		if (node.type === 'AssignmentExpression') {
			markReassignedPattern(node.left, scope, writes, node);
		} else if (node.type === 'UpdateExpression') {
			markReassignedPattern(node.argument, scope, writes, node);
		}

		if (bindingsOnly && node.type === 'CallExpression') {
			let callee = unwrapValue(node.callee);
			while (callee?.type === 'TSInstantiationExpression') {
				callee = unwrapValue(callee.expression);
			}
			if (
				node.optional !== true &&
				callee?.type === 'Identifier' &&
				callee.name === 'eval' &&
				resolveBinding(scope, callee.name) === null
			) {
				// Direct eval can reassign any lexically reachable writable binding.
				invalidateVisibleBindings(scope);
			}
		} else if (node.type === 'CallExpression') {
			// Preserve lexical import identity for the later slotting pass. A module-
			// level name map is insufficient: a component can shadow either a named
			// alias or an Octane namespace inside any nested scope. The annotation is
			// recorded here (keyed by the parser node) and stamped onto rebuilt call
			// copies by rebuildWithHookMetadata — the parser tree itself is never
			// written to. Rebuilt copies carry the props through later `{ ...node }`
			// lowering, exactly as the in-place stamps used to.
			const octaneImportedName = canonicalOctaneHookName(node, scope);
			// The auto-callback stability pass also preserves Octane's historical
			// unbound-hook shorthand (`useState(...)` without an import). Record that
			// fact from this lexical scope walk so it can distinguish a genuinely
			// unbound shorthand from a same-named parameter/local/module binding.
			// Absence is intentionally meaningful: a lexically bound non-Octane
			// callee must never inherit stability merely because its spelling looks
			// like a built-in hook.
			const callee = unwrapValue(node.callee);
			const unboundCallee =
				callee?.type === 'Identifier' && resolveBinding(scope, callee.name) === null;
			const name = canonicalHookName(node, scope, onlyImported);
			const config = DEPENDENCY_HOOKS.get(name);
			const hookRuntimeImportedName = canonicalHookName(node, scope, true);
			const calleeBinding =
				node.optional !== true && callee?.type === 'Identifier'
					? resolveBinding(scope, callee.name)
					: null;
			let customHookCall =
				calleeBinding?.customHookImport ??
				(onlyImported && isLocalCustomHookBinding(calleeBinding) ? calleeBinding.name : null);
			if (customHookCall !== null && !withinFunction(scope)) customHookCall = null;
			// The full compiler declares its slots before the module body.
			const moduleInitHookMethod =
				onlyImported &&
				octaneImportedName === null &&
				hookRuntimeImportedName === null &&
				hookMethodName(node) !== null &&
				!withinFunction(scope);
			// Mark the callee before the walk reaches its body (see withinFunction).
			const invoked = immediatelyInvokedFunction(node);
			if (invoked !== null) invokedInPlace.add(invoked);
			if (
				octaneImportedName !== null ||
				unboundCallee ||
				hookRuntimeImportedName !== null ||
				customHookCall ||
				moduleInitHookMethod
			) {
				const props = {};
				if (octaneImportedName !== null) props._octaneImportedHook = octaneImportedName;
				if (unboundCallee) props._octaneUnboundCallee = true;
				if (customHookCall) props._octaneCustomHookCall = customHookCall;
				if (moduleInitHookMethod) props._octaneModuleInitCall = true;
				if (octaneImportedName === null && hookRuntimeImportedName !== null) {
					props._octaneHookRuntimeImportedHook = hookRuntimeImportedName;
				}
				callAnnotations.set(node, props);
			}
			const trustedName =
				hasFullCompilerHookBoundary(node, hookRuntimeImportedName) &&
				(hookRuntimeImportedName !== null || unboundCallee)
					? (hookRuntimeImportedName ?? name)
					: null;
			const trustedConfig = DEPENDENCY_HOOKS.get(trustedName);
			if (trustedName !== null) trustedHookNames.set(node, trustedName);
			calls.push({
				call: node,
				scope,
				name,
				config,
				trustedConfig,
			});
			if (
				trustedConfig &&
				(node.arguments.length === trustedConfig.deps ||
					node._octaneStrongOmittedDependency === true)
			) {
				candidates.push({ call: node, scope, name: trustedName, config: trustedConfig });
			}
		}

		if (node.type?.startsWith('TS') && !TS_VALUE_WRAPPERS.has(node.type)) return;
		for (const key in node) {
			if (AST_META_KEYS.has(key) || key === 'typeAnnotation' || key === 'returnType') continue;
			walk(node[key], scope);
		}
	}

	function walkPatternDefaults(pattern, scope) {
		if (!pattern) return;
		switch (pattern.type) {
			case 'TSParameterProperty':
				if (bindingsOnly) walkPatternDefaults(pattern.parameter, scope);
				return;
			case 'AssignmentPattern':
				walkPatternDefaults(pattern.left, scope);
				walk(pattern.right, scope);
				return;
			case 'ObjectPattern':
				for (const prop of pattern.properties || []) {
					// A computed key is a READ of the surrounding scope, not a binding
					// (`const { [key]: picked } = source`). It must be walked so the
					// identifier gets a `nodeScopes` entry: `collectDependencies`
					// resolves every capture through that map, and an unmapped node
					// resolves to no binding, which it cannot distinguish from a
					// genuine global — so the capture would be dropped silently.
					if (prop.computed) walk(prop.key, scope);
					walkPatternDefaults(prop.type === 'RestElement' ? prop.argument : prop.value, scope);
				}
				return;
			case 'ArrayPattern':
				for (const element of pattern.elements || []) walkPatternDefaults(element, scope);
				return;
			case 'RestElement':
				walkPatternDefaults(pattern.argument, scope);
		}
	}

	walk(ast.body, moduleScope);
	for (const { decl, bindings, kind } of declarators) {
		const init = unwrapValue(decl.init);
		const record = functionRecords.get(init);
		if (record === undefined || decl.id.type !== 'Identifier') continue;
		record.binding = bindings[0]?.binding ?? null;
		record.stableDefinition = kind === 'const';
	}
	const analysis = {
		moduleScope,
		nodeScopes,
		functionScopes,
		declarators,
		classes,
		candidates,
		calls,
		functions,
		trustedHookNames,
		callAnnotations,
		declarationBindings,
		writes,
	};
	if (bindingsOnly) return analysis;
	if (onlyImported) annotateLocalHookAliases(analysis);
	// The plain-TS pass slots base hooks and gives imported, aliased, and
	// module-declared custom hooks a call boundary, but never rewrites a
	// wrapper's arguments. Restrict custom-call inference to the full TSRX/TSX
	// compiler, which emits that boundary for every plain-identifier hook call.
	const customHooks = onlyImported ? new Map() : discoverCustomDependencyHooks(analysis);
	for (const record of calls) {
		if (record.trustedConfig !== undefined) continue;
		if (
			record.call.optional === true ||
			record.call.arguments.some((argument) => argument.type === 'SpreadElement')
		) {
			continue;
		}
		const binding = directCallBinding(record.call, record.scope);
		const config = binding === null ? undefined : customHooks.get(binding);
		if (config && record.call.arguments.length === config.deps) {
			candidates.push({ call: record.call, scope: record.scope, name: binding.name, config });
		}
	}
	return analysis;
}

// An immutable alias may select a base hook directly, or a zero-argument local
// factory may return that selection (the usual isomorphic-effect pattern).
// Follow only value aliases, never the body of an ordinary custom hook. This
// proof needs the completed lexical graph so declaration order and shadowing
// cannot change a call's identity.
function annotateLocalHookAliases(analysis) {
	// Ordinary modules with only direct imported hooks need no alias tables.
	if (
		!analysis.calls.some(({ call, scope }) => {
			const binding = directCallBinding(call, scope);
			return binding !== null && !binding.imported;
		})
	)
		return;
	const values = new Map();
	const factories = new Map();
	for (const { decl, bindings, kind } of analysis.declarators) {
		if (kind !== 'const' || decl.id.type !== 'Identifier') continue;
		const binding = bindings[0]?.binding;
		if (binding && !binding.reassigned) values.set(binding, unwrapValue(decl.init));
	}
	if (values.size === 0) return;
	for (const record of analysis.functions) {
		if (record.binding && record.stableDefinition && !record.binding.reassigned) {
			factories.set(record.binding, record.node);
		}
	}
	function referencesHook(node, seen) {
		const value = unwrapValue(node);
		if (!value) return false;
		if (value.type === 'Identifier') {
			const binding = resolveBinding(analysis.nodeScopes.get(value), value.name);
			if (!binding || binding.reassigned || seen.has(binding)) return false;
			if (
				/^use[A-Z]/.test(binding.hookRuntimeImport ?? '') ||
				binding.customHookImport ||
				isLocalCustomHookBinding(binding)
			)
				return true;
			seen.add(binding);
			return referencesHook(values.get(binding), seen);
		}
		if (value.type === 'ConditionalExpression') {
			return referencesHook(value.consequent, seen) || referencesHook(value.alternate, seen);
		}
		if (value.type === 'LogicalExpression') {
			return referencesHook(value.left, seen) || referencesHook(value.right, seen);
		}
		if (
			value.type === 'CallExpression' &&
			value.optional !== true &&
			value.arguments.length === 0
		) {
			const binding = directCallBinding(value, analysis.nodeScopes.get(value));
			const factory = factories.get(binding);
			if (!factory || factory.params.length !== 0 || seen.has(binding)) return false;
			seen.add(binding);
			const body = factory.body;
			return referencesHook(
				body.type === 'BlockStatement'
					? body.body.length === 1 && body.body[0].type === 'ReturnStatement'
						? body.body[0].argument
						: null
					: body,
				seen,
			);
		}
		return false;
	}
	for (const { call, scope } of analysis.calls) {
		if (call.optional === true || call.callee.type !== 'Identifier' || !withinFunction(scope))
			continue;
		const binding = directCallBinding(call, scope);
		if (!values.has(binding) || !referencesHook(values.get(binding), new Set([binding]))) continue;
		analysis.callAnnotations.set(call, {
			...analysis.callAnnotations.get(call),
			_octaneCustomHookCall: binding.name,
		});
	}
}

// A call boundary separates the slots of repeated executions of one hook body.
// Two calls to a module's own hooks need none, so the plain pass omits theirs:
// - A call to a hook whose execution reads no slot: through the module's own
//   functions it calls nothing but `useContext` and other such hooks.
// - The only use of a hook, made directly in the body of another local hook
//   that is used only by name. Re-entering that caller passes a boundary, unless
//   the omitted boundaries themselves form a cycle, so each omitted call runs
//   once per enclosing path, as a call with a boundary does.
// A signal-reading module keys the declarations a custom-hook call reaches by
// that call's site, as a `$` hook does its signals, so both keep the boundary.
function elideLocalHookBoundaries(ast, analysis) {
	const { callAnnotations } = analysis;
	const records = new Map();
	const scopeRecords = new Map();
	for (const record of analysis.functions) {
		scopeRecords.set(record.scope, record);
		if (record.binding !== null && record.stableDefinition && !record.binding.reassigned) {
			records.set(record.binding, record);
		}
	}
	const local = [];
	const inner = new Map();
	for (const entry of analysis.calls) {
		for (let scope = entry.scope; scope !== null; scope = scope.parent) {
			const record = scopeRecords.get(scope);
			if (record === undefined) continue;
			let calls = inner.get(record);
			if (calls === undefined) inner.set(record, (calls = []));
			calls.push(entry);
		}
		const name = callAnnotations.get(entry.call)?._octaneCustomHookCall;
		if (name === undefined || name.endsWith('$')) continue;
		const binding = directCallBinding(entry.call, entry.scope);
		const record = records.get(binding);
		if (record !== undefined && binding.name === name) local.push({ ...entry, record });
	}
	if (local.length === 0) return;
	const slotFree = slotFreeFunctions(records, inner, callAnnotations);
	const omit = new Set(local.filter(({ record }) => slotFree.has(record)).map(({ call }) => call));
	for (const call of onlyUses(ast, analysis, records, scopeRecords, local, omit)) omit.add(call);
	for (const call of omit) {
		const { _octaneCustomHookCall, ...rest } = callAnnotations.get(call);
		if (Object.keys(rest).length === 0) callAnnotations.delete(call);
		else callAnnotations.set(call, rest);
	}
}

// Local functions whose calls, nested functions included, all reach
// `useContext` or another such function. Recursion is never proven.
function slotFreeFunctions(records, inner, callAnnotations) {
	const slotFree = new Set();
	const candidates = [...records.values()].filter((record) => !evaluatesOpaqueCode(record.node));
	const harmless = ({ call, scope }) =>
		callAnnotations.get(call)?._octaneImportedHook === 'useContext' ||
		slotFree.has(records.get(directCallBinding(call, scope)));
	for (let changed = true; changed;) {
		changed = false;
		for (const record of candidates) {
			if (!slotFree.has(record) && (inner.get(record) ?? []).every(harmless)) {
				slotFree.add(record);
				changed = true;
			}
		}
	}
	return slotFree;
}

// The only call of a hook, made directly by a hook used only by name, except
// where such calls form a cycle.
function onlyUses(ast, analysis, records, scopeRecords, local, omitted) {
	const uses = identifierUses(ast);
	const declarations = new Set();
	for (const record of records.values()) {
		if (record.node.type === 'FunctionDeclaration') declarations.add(record.node.id);
	}
	for (const { decl, bindings } of analysis.declarators) {
		if (records.get(bindings[0]?.binding)?.node === unwrapValue(decl.init)) {
			declarations.add(decl.id);
		}
	}
	// Every use of the name is its declaration, an export, or a direct call.
	const usedByName = (binding, maxCalls) => {
		let calls = 0;
		for (const use of uses.get(binding.name) ?? []) {
			if (declarations.has(use.node) || use.export) continue;
			if (!use.call) return false;
			calls++;
		}
		return calls <= maxCalls;
	};
	const edges = new Map();
	for (const entry of local) {
		if (omitted.has(entry.call)) continue;
		let caller = null;
		for (let scope = entry.scope; scope !== null && caller === null; scope = scope.parent) {
			caller = scopeRecords.get(scope) ?? null;
		}
		if (
			caller !== null &&
			caller !== entry.record &&
			records.has(caller.binding) &&
			isLocalCustomHookBinding(caller.binding) &&
			!caller.binding.name.endsWith('$') &&
			usedByName(entry.record.binding, 1) &&
			usedByName(caller.binding, Infinity)
		) {
			edges.set(entry.call, { from: caller, to: entry.record });
		}
	}
	const next = new Map();
	for (const { from, to } of edges.values()) {
		let targets = next.get(from);
		if (targets === undefined) next.set(from, (targets = new Set()));
		targets.add(to);
	}
	const reaches = (start, goal) => {
		const seen = new Set();
		const stack = [start];
		while (stack.length > 0) {
			const record = stack.pop();
			if (record === goal) return true;
			if (seen.has(record)) continue;
			seen.add(record);
			for (const target of next.get(record) ?? []) stack.push(target);
		}
		return false;
	};
	return [...edges].filter(([, { from, to }]) => !reaches(to, from)).map(([call]) => call);
}

// Constructors, tags and property reads can run code no call record names.
// In particular an accessor (including one behind a Proxy) may call a hook;
// two callers must not share that hook's slot.
function evaluatesOpaqueCode(node) {
	if (node === null || typeof node !== 'object') return false;
	if (Array.isArray(node)) return node.some(evaluatesOpaqueCode);
	if (
		node.type === 'NewExpression' ||
		node.type === 'TaggedTemplateExpression' ||
		node.type === 'MemberExpression' ||
		node.type === 'OptionalMemberExpression'
	)
		return true;
	for (const key in node) {
		if (!AST_META_KEYS.has(key) && evaluatesOpaqueCode(node[key])) return true;
	}
	return false;
}

// Every identifier in the module by name, whatever scope it resolves in, so a
// shadowing name only adds uses.
function identifierUses(ast) {
	const uses = new Map();
	function visit(node, parent, key) {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (node.type === 'Identifier' || node.type === 'JSXIdentifier') {
			let list = uses.get(node.name);
			if (list === undefined) uses.set(node.name, (list = []));
			list.push({
				node,
				call: parent?.type === 'CallExpression' && key === 'callee',
				export:
					parent?.type === 'ExportSpecifier' ||
					(parent?.type === 'ExportDefaultDeclaration' && key === 'declaration'),
			});
		}
		for (const child in node) {
			if (!AST_META_KEYS.has(child)) visit(node[child], node, child);
		}
	}
	visit(ast, null, null);
	return uses;
}

// A module-local binding that nothing reassigns reads the same value each time.
// The inline memo tier passes such a dependency to its take and publish calls
// directly instead of copying it to a temporary first. An import is excluded:
// its exporter can reassign it while the memo factory runs.
const stable = (binding) => binding != null && !binding.imported && !binding.reassigned;

function markStableDependencyReads(dependencies) {
	for (const dependency of dependencies ?? []) {
		if (!dependency.method && dependency.node.type === 'Identifier' && stable(dependency.binding))
			dependency.stable = true;
	}
}

function markStableMemoDependencies(analysis, inferred) {
	for (const { call } of analysis.calls) {
		const name = analysis.callAnnotations.get(call)?._octaneImportedHook;
		if (name !== 'useMemo' && name !== 'useCallback') continue;
		const dependencies = unwrapValue(call.arguments[1]);
		if (dependencies?.type !== 'ArrayExpression') continue;
		for (const element of dependencies.elements) {
			if (
				element?.type === 'Identifier' &&
				stable(resolveBinding(analysis.nodeScopes.get(element) ?? null, element.name))
			) {
				analysis.callAnnotations.set(element, { _octaneStableRead: true });
			}
		}
	}
	for (const result of inferred.values()) markStableDependencyReads(result.dependencies);
}

function collectPatternBindings(pattern, scope, into) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		const binding = resolveBinding(scope, pattern.name);
		if (binding) into.push({ pattern, binding });
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const prop of pattern.properties || []) {
			collectPatternBindings(prop.type === 'RestElement' ? prop.argument : prop.value, scope, into);
		}
	} else if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements || []) collectPatternBindings(element, scope, into);
	} else if (pattern.type === 'AssignmentPattern') {
		collectPatternBindings(pattern.left, scope, into);
	} else if (pattern.type === 'RestElement') {
		collectPatternBindings(pattern.argument, scope, into);
	}
}

function customHookConfigEqual(left, right) {
	return left.callback === right.callback && left.deps === right.deps;
}

function forwardedParameterIndex(argument, record, analysis) {
	const value = unwrapValue(argument);
	if (value?.type !== 'Identifier') return -1;
	const scope = analysis.nodeScopes.get(value);
	const binding = scope ? resolveBinding(scope, value.name) : null;
	return binding === null ? -1 : record.parameters.indexOf(binding);
}

function onlyReadsForwardedParameters(record, config, allowed, analysis) {
	const callbackBinding = record.parameters[config.callback];
	const dependencyBinding = record.parameters[config.deps];
	const argumentsBinding =
		record.node.type === 'ArrowFunctionExpression'
			? null
			: (record.scope.bindings.get('arguments') ?? null);
	let safe = true;

	function walk(node) {
		if (!safe || !node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (node.type === 'Identifier') {
			const scope = analysis.nodeScopes.get(node);
			const binding = scope ? resolveBinding(scope, node.name) : null;
			if (argumentsBinding !== null && binding === argumentsBinding) {
				safe = false;
				return;
			}
			if ((binding === callbackBinding || binding === dependencyBinding) && !allowed.has(node)) {
				safe = false;
			}
			return;
		}
		if (node.type?.startsWith('TS') && !TS_VALUE_WRAPPERS.has(node.type)) return;
		for (const key in node) {
			if (
				AST_META_KEYS.has(key) ||
				key === 'typeAnnotation' ||
				key === 'returnType' ||
				key === 'typeParameters'
			) {
				continue;
			}
			walk(node[key]);
		}
	}

	walk(record.node.body);
	return safe;
}

// A custom hook is dependency-bearing only when its local definition proves
// that contract by transparently forwarding two plain parameters to a known
// dependency hook. This deliberately excludes imported/method hooks and
// selector-shaped hooks: adding an array to an arbitrary `useSomething(fn)`
// call could occupy a completely unrelated optional argument.
function discoverCustomDependencyHooks(analysis) {
	const configs = new Map();
	const callsByFunctionScope = new Map();
	for (const callRecord of analysis.calls) {
		const owner = nearestFunctionScope(callRecord.scope);
		let calls = callsByFunctionScope.get(owner);
		if (calls === undefined) callsByFunctionScope.set(owner, (calls = []));
		calls.push(callRecord);
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const record of analysis.functions) {
			const binding = record.binding;
			if (
				binding === null ||
				configs.has(binding) ||
				!record.stableDefinition ||
				binding.reassigned ||
				!/^use[A-Z]/.test(binding.name)
			) {
				continue;
			}
			let inferred = null;
			let ambiguous = false;
			const allowed = new Set();
			for (const callRecord of callsByFunctionScope.get(record.scope) || []) {
				if (
					callRecord.call.start < record.node.body.start ||
					callRecord.call.end > record.node.body.end
				) {
					continue;
				}
				let targetConfig = callRecord.trustedConfig;
				if (targetConfig === undefined) {
					const targetBinding = directCallBinding(callRecord.call, callRecord.scope);
					targetConfig = targetBinding === null ? undefined : configs.get(targetBinding);
				}
				if (
					targetConfig === undefined ||
					callRecord.call.optional === true ||
					callRecord.call.arguments.length !== targetConfig.deps + 1 ||
					callRecord.call.arguments.some((argument) => argument.type === 'SpreadElement')
				) {
					continue;
				}
				const callback = forwardedParameterIndex(
					callRecord.call.arguments[targetConfig.callback],
					record,
					analysis,
				);
				const deps = forwardedParameterIndex(
					callRecord.call.arguments[targetConfig.deps],
					record,
					analysis,
				);
				if (callback < 0 || deps < 0 || callback >= deps || deps !== record.parameters.length - 1) {
					continue;
				}
				const config = { callback, deps };
				if (inferred !== null && !customHookConfigEqual(inferred, config)) {
					ambiguous = true;
					break;
				}
				inferred = config;
				allowed.add(unwrapValue(callRecord.call.arguments[targetConfig.callback]));
				allowed.add(unwrapValue(callRecord.call.arguments[targetConfig.deps]));
			}
			if (
				!ambiguous &&
				inferred !== null &&
				onlyReadsForwardedParameters(record, inferred, allowed, analysis)
			) {
				configs.set(binding, inferred);
				changed = true;
			}
		}
	}
	return configs;
}

/**
 * Is this expression the same value on every evaluation? Only a PRIMITIVE
 * literal qualifies: it has no identity to change.
 *
 * A regex literal is excluded even though ESTree calls it a `Literal` —
 * `/foo/g` allocates a fresh RegExp on every evaluation, and carries mutable
 * `lastIndex` state besides. The object/function check is the same guard one
 * step more general, for any parser that materializes a literal value.
 */
export function isInvariantLiteral(node) {
	if (!node || node.type !== 'Literal' || node.regex != null) return false;
	return (
		node.value === null || (typeof node.value !== 'object' && typeof node.value !== 'function')
	);
}

// The same question for a hook initializer, which additionally accepts a
// template literal with no substitutions — that is a plain string constant.
// Kept separate so the shared predicate above stays byte-identical to what
// compile.js's other call sites have always meant by it.
function isInvariantInitializer(node) {
	if (node?.type === 'TemplateLiteral') return (node.expressions?.length ?? 0) === 0;
	return isInvariantLiteral(node);
}

function markOmittedDependencyBindings(analysis, invariantCall = null) {
	// Seed the lattice with the bindings whose identity is fixed for the
	// program's lifetime, so the `const alias = original` propagation below
	// carries them into component scope for free.
	//
	// An imported binding was already filtered at every use site; marking it
	// here changes nothing about its own treatment and exists so an alias of it
	// inherits the same answer.
	for (const binding of analysis.moduleScope.bindings.values()) {
		if (binding.imported || (binding.moduleImmutable && !binding.reassigned)) {
			binding.dependencyOmission = 'invariant';
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const { decl, bindings, kind } of analysis.declarators) {
			if (kind !== 'const' || !decl.init) continue;
			const init = unwrapValue(decl.init);
			const scope = analysis.nodeScopes.get(decl);
			const callName =
				init?.type === 'CallExpression' ? (analysis.trustedHookNames.get(init) ?? null) : null;

			if (decl.id.type === 'Identifier') {
				let omission = null;
				if (callName === 'useEffectEvent') {
					// Effect Events are non-reactive, but return a fresh wrapper each render.
					omission = 'effect-event';
				} else if (init?.type === 'Identifier') {
					omission = resolveBinding(scope, init.name)?.dependencyOmission;
				} else if (REF_HOOKS.has(callName)) {
					omission = 'ref';
				} else if (
					isInvariantInitializer(init) ||
					(init?.type === 'CallExpression' && invariantCall?.(init))
				) {
					omission = 'invariant';
				}
				if (omission && bindings[0] && !bindings[0].binding.dependencyOmission) {
					bindings[0].binding.dependencyOmission = omission;
					changed = true;
				}
				continue;
			}

			if (decl.id.type === 'ArrayPattern' && callName !== null) {
				const stableIndices = STABLE_TUPLE_RESULTS.get(callName);
				if (!stableIndices) continue;
				for (const index of stableIndices) {
					const element = decl.id.elements?.[index];
					if (!element || element.type !== 'Identifier') continue;
					const binding = resolveBinding(scope, element.name);
					if (binding && !binding.dependencyOmission) {
						binding.dependencyOmission = 'invariant';
						changed = true;
					}
				}
			}
		}
	}
}

function scopeIsWithin(scope, ancestor) {
	for (let current = scope; current !== null; current = current.parent) {
		if (current === ancestor) return true;
	}
	return false;
}

function staticMemberInfo(node) {
	const original = node;
	let current = node.type === 'ChainExpression' ? node.expression : node;
	if (
		current?.type !== 'MemberExpression' ||
		current.computed ||
		current.property?.type !== 'Identifier'
	) {
		return null;
	}
	const root = unwrapValue(current.object);
	if (root?.type !== 'Identifier') return null;
	// Stop at one level (`props.value`). For a deeper access such as
	// `props.order.push`, the caller recurses into the object and records
	// `props.order`. Besides avoiding over-specific getter reads, this preserves
	// the receiver identity a method call executes against; tracking only
	// `Array.prototype.push` would miss a new `props.order` array.
	// A nested optional member is no longer wrapped by its original outer
	// ChainExpression. Restore that wrapper for the generated dependency so the
	// full-compiler AST remains valid ESTree (`props?.user`, not a bare optional
	// MemberExpression). Source offsets stay on the wrapper for the surgical pass.
	const dependencyNode =
		original.type !== 'ChainExpression' && current.optional
			? {
					type: 'ChainExpression',
					expression: original,
					start: original.start,
					end: original.end,
					loc: original.loc,
				}
			: original;
	return {
		node: dependencyNode,
		root,
		name: current.property.name,
		path: `${current.optional ? '?' : ''}.${current.property.name}`,
	};
}

// Directive prologues that declare "this body executes in another context, not
// during render" — a nested function carrying one contributes only its ROOT
// captures to an inferred dependency array, because hoisting its member reads
// to render time would run getters in a context where they may be illegal
// (issue #542: TypeGPU's `.$` is only readable inside `'use gpu'` shader code)
// and at a moment the program never performs them.
//
// This is a deliberate ALLOWLIST, not "any directive": directives that mark
// same-context compiler hints (`'use strict'`, React Compiler's `'use memo'` /
// `'use no memo'`, `'use signals'`) or reserved module/function markers with
// their own semantics (`'use server'`, `'use client'`, `'use cache'`,
// `'use workflow'`/`'use step'`) must NOT truncate. Extend the set as more
// other-context directives appear in the ecosystem.
//
//   'use gpu'  — TypeGPU shader functions (transpiled, run on the GPU).
//   'worklet'  — react-native-reanimated / react-native-worklets-core bodies,
//                serialized and executed on a separate UI-thread runtime.
const OPAQUE_EXECUTION_DIRECTIVES = new Set(['use gpu', 'worklet']);

// A directive prologue is the run of leading string-literal expression
// statements. Parsers implementing ESTree stamp `directive` on those
// statements; fall back to the literal value where they don't.
function hasOpaqueExecutionDirective(fn) {
	if (fn.body?.type !== 'BlockStatement') return false;
	for (const statement of fn.body.body || []) {
		if (statement.type !== 'ExpressionStatement') return false;
		const expression = unwrapValue(statement.expression);
		const value =
			statement.directive ??
			(expression?.type === 'Literal' && typeof expression.value === 'string'
				? expression.value
				: null);
		if (value === null) return false;
		if (OPAQUE_EXECUTION_DIRECTIVES.has(value)) return true;
	}
	return false;
}

// Whether a call or member sits after an optional link in its chain:
// `f?.(x)`, `a?.b(x)`, `a?.[k]`, `a?.b.c[k]`. Its arguments or computed key run
// only once every receiver before that link proved non-nullish, so dependency
// collectors must treat them as skippable reads. A parenthesized chain is its
// own ChainExpression and ends the walk: `(a?.b).c(x)` skips nothing.
export function followsOptionalLink(node) {
	for (let link = node; ;) {
		if (link.optional === true) return true;
		link = link.type === 'CallExpression' ? link.callee : link.object;
		while (link?.type === 'TSNonNullExpression') link = link.expression;
		if (link?.type !== 'CallExpression' && link?.type !== 'MemberExpression') return false;
	}
}

// The `octane` runtime export inferred method-call dependencies compile to.
// Both emitters alias it through their own collision-safe import allocators.
export const METHOD_DEP_IMPORT = '__methodDep';

// The literal flags after `(root, 'name')` in an emitted `__methodDep` call.
// A guarded dependency probes the own descriptor rather than reading the
// property, and a guarded plain read passes no receiver to a call, so its own
// function value is compared by itself. Every emitter spells them this way.
export function methodDepFlags(method) {
	return method.guarded ? (method.read ? [true, true] : [true]) : [];
}

// The emitted dependency expression for a one-level method call:
// `_$__methodDep(root, 'name')` — an own arrow function, else the receiver (see
// the runtime helper's contract in src/method-dep.ts). The call node carries
// the authored member's source range so source maps and the surgical pass's
// offset expectations stay anchored to the authored expression, while the
// cloned root identifier keeps its own authored position.
export function methodDepNode(dependency, helperLocal) {
	// Every synthesized node is stamped with the authored member's origin — the
	// bundler print path asserts a loc on each printed node, including the
	// helper's callee identifier.
	const call = b.call(
		b.id(helperLocal, dependency.node),
		{ ...dependency.method.root },
		b.literal(dependency.method.name, JSON.stringify(dependency.method.name), dependency.node),
		...methodDepFlags(dependency.method).map((flag) =>
			b.literal(flag, String(flag), dependency.node),
		),
	);
	return {
		...call,
		start: dependency.node.start,
		end: dependency.node.end,
		loc: dependency.node.loc,
	};
}

function collectDependencies(expression, callbackScope, analysis, deferred = false) {
	const dependencies = [];
	let unsupportedRead = false;
	const seen = new Set();
	// Only mixed guarded/unconditional captures need promotion. Keep the
	// ordinary duplicate-read path free of dependency-array scans.
	let guardedKeys;

	function addIdentifier(node) {
		const scope = analysis.nodeScopes.get(node);
		const binding = scope ? resolveBinding(scope, node.name) : null;
		if (
			binding === null ||
			binding.imported ||
			binding.dependencyOmission ||
			(callbackScope !== null && scopeIsWithin(binding.scope, callbackScope))
		) {
			return;
		}
		const key = `b${binding.id}`;
		if (!seen.has(key)) {
			seen.add(key);
			dependencies.push({ node, key, binding });
		}
	}

	function addStaticMember(info, guarded = false) {
		const scope = analysis.nodeScopes.get(info.root);
		const binding = scope ? resolveBinding(scope, info.root.name) : null;
		if (
			binding === null ||
			binding.imported ||
			binding.dependencyOmission ||
			(callbackScope !== null && scopeIsWithin(binding.scope, callbackScope))
		) {
			return;
		}
		const key = `b${binding.id}${info.path}`;
		if (!seen.has(key)) {
			seen.add(key);
			const dependency = { node: info.node, key, binding };
			if (guarded) {
				dependency.method = { root: info.root, name: info.name, guarded: true, read: true };
				(guardedKeys ??= new Set()).add(key);
			}
			dependencies.push(dependency);
		} else if (!guarded && guardedKeys?.delete(key)) {
			delete dependencies.find((dependency) => dependency.key === key).method;
		}
	}

	// A one-level member CALLED as a method. The member value alone cannot
	// witness a changed receiver when every receiver shares the method: an
	// inherited one (issue #542: `count.toFixed` is `Number.prototype.toFixed` on
	// every render) or one own function placed on several objects (issue #1788).
	// The receiver alone would defeat memoization for own arrow callbacks on
	// per-render containers (`props.onChange(...)`). Record the pair and let the
	// emitted `__methodDep(root, 'name')` helper pick the comparable value at
	// runtime. Deeper callees (`a.b.c(...)`) never reach here: their receiver
	// path is recorded by the ordinary member walk, which cannot capture the
	// method itself, so they were never exposed to the stale-method hazard.
	function addMethodCall(info, guarded = false) {
		const scope = analysis.nodeScopes.get(info.root);
		const binding = scope ? resolveBinding(scope, info.root.name) : null;
		if (
			binding === null ||
			binding.imported ||
			binding.dependencyOmission ||
			(callbackScope !== null && scopeIsWithin(binding.scope, callbackScope))
		) {
			return;
		}
		// Distinct from the plain-read key: `x.m` read as a value elsewhere in the
		// callback still contributes its own member dependency.
		const key = `b${binding.id}${info.path}()`;
		if (!seen.has(key)) {
			seen.add(key);
			dependencies.push({
				node: info.node,
				key,
				binding,
				method: { root: info.root, name: info.name, guarded },
			});
			if (guarded) (guardedKeys ??= new Set()).add(key);
		} else if (!guarded && guardedKeys?.delete(key)) {
			dependencies.find((dependency) => dependency.key === key).method.guarded = false;
		}
	}

	// Depth of enclosing functions whose directive prologue declares another
	// execution context (see OPAQUE_EXECUTION_DIRECTIVES). Inside one, member
	// chains truncate to their root bindings: the body's property reads happen
	// in that other context, so hoisting them into a render-time dependency
	// array would evaluate getters in a context where they may be illegal
	// (TypeGPU's `.$`) and at a time the program never reads them.
	let opaqueDepth = 0;
	// A property read in a branch, after a possible exit, or inside try/catch
	// cannot be moved into render without bypassing its authored protection.
	// Own data fields retain their values through a descriptor probe; getters
	// and inherited fields track receivers while the callback retains the read.
	let guardedDepth = deferred ? 1 : 0;

	function walkGuarded(node) {
		guardedDepth++;
		const completion = walk(node);
		guardedDepth--;
		return completion || 0;
	}

	// Completion bits distinguish callback exits (1), local break/continue (2),
	// and labeled exits (4), which can escape an enclosing loop or switch.
	// Label identities are analysis-only and allocated only for labeled flow.
	/** @type {Map<string, object> | undefined} */
	let labelTargets;
	/** @type {Set<object> | undefined} */
	let escapingLabelTargets;
	function walkStatements(statements) {
		const depth = guardedDepth;
		let completion = 0;
		for (const statement of statements || []) {
			completion |= walk(statement) || 0;
			if (completion) guardedDepth = depth + 1;
		}
		guardedDepth = depth;
		return completion;
	}

	function walk(node) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (TS_VALUE_WRAPPERS.has(node.type)) {
			walk(node.expression);
			return;
		}
		if (node.type?.startsWith('TS')) return;
		// A deferred write like sink.count++ must follow the sink, even if
		// two sinks have the same count. A tagged call also receives its object.
		if (deferred) {
			if (
				node.type === 'UpdateExpression' ||
				(node.type === 'UnaryExpression' && node.operator === 'delete')
			) {
				walkAssignmentTarget(node.argument);
				return;
			}
			if (node.type === 'TaggedTemplateExpression') {
				walkAssignmentTarget(node.tag);
				walk(node.quasi);
				return;
			}
		}
		switch (node.type) {
			case 'BlockStatement':
				return walkStatements(node.body);
			case 'IfStatement': {
				walk(node.test);
				return walkGuarded(node.consequent) | walkGuarded(node.alternate);
			}
			case 'ConditionalExpression':
				walk(node.test);
				walkGuarded(node.consequent);
				walkGuarded(node.alternate);
				return;
			case 'LogicalExpression':
				walk(node.left);
				walkGuarded(node.right);
				return;
			case 'SwitchStatement': {
				walk(node.discriminant);
				let completion = 0;
				for (const branch of node.cases || []) completion |= walkGuarded(branch);
				return completion & 5;
			}
			case 'SwitchCase':
				walk(node.test);
				return walkStatements(node.consequent);
			case 'ForStatement':
				walk(node.init);
				walk(node.test);
				walkGuarded(node.update);
				return walkGuarded(node.body) & 5;
			case 'ForInStatement':
			case 'ForOfStatement':
				if (deferred && node.left.type !== 'VariableDeclaration') walkAssignmentTarget(node.left);
				else walkGuarded(node.left);
				walk(node.right);
				return walkGuarded(node.body) & 5;
			case 'WhileStatement':
				walk(node.test);
				return walkGuarded(node.body) & 5;
			case 'DoWhileStatement':
				walkGuarded(node.test);
				return walkGuarded(node.body) & 5;
			case 'TryStatement':
				return walkGuarded(node.block) | walkGuarded(node.handler) | walkGuarded(node.finalizer);
			case 'CatchClause':
				walkPatternExpression(node.param);
				return walk(node.body);
			case 'ReturnStatement':
			case 'ThrowStatement':
				walk(node.argument);
				return 1;
			case 'Identifier':
				addIdentifier(node);
				return;
			case 'CallExpression': {
				if (opaqueDepth > 0) {
					// Roots only: the callee's receiver chain collapses through the
					// MemberExpression case below; no method-pair dependency either,
					// since it would read the member at render.
					walk(node.callee);
					walk(node.arguments);
					return;
				}
				// Optional spellings land here too: `a?.b(x)` and `a.b?.(x)` are a
				// CallExpression under a ChainExpression whose callee is a bare
				// (possibly optional) MemberExpression, which staticMemberInfo accepts.
				const callee = unwrapValue(node.callee);
				const info =
					callee?.type === 'MemberExpression' || callee?.type === 'ChainExpression'
						? staticMemberInfo(callee)
						: null;
				if (info) addMethodCall(info, guardedDepth > 0);
				else walk(node.callee);
				if (node.arguments.length > 0 && followsOptionalLink(node)) walkGuarded(node.arguments);
				else walk(node.arguments);
				return;
			}
			case 'ChainExpression': {
				if (opaqueDepth > 0) {
					walk(node.expression);
					return;
				}
				const info = staticMemberInfo(node);
				if (info) addStaticMember(info, guardedDepth > 0);
				else walk(node.expression);
				return;
			}
			case 'MemberExpression': {
				if (opaqueDepth > 0) {
					walk(node.object);
					if (node.computed) walk(node.property);
					return;
				}
				const info = staticMemberInfo(node);
				if (info) addStaticMember(info, guardedDepth > 0);
				else {
					// A deferred ref cannot compare a deeper or computed field
					// by its receiver alone, nor invoke its getters during render.
					if (deferred) {
						const root = callbackReferenceRoot(node);
						const scope = root && analysis.nodeScopes.get(root);
						const binding = scope && resolveBinding(scope, root.name);
						if (
							binding &&
							!binding.dependencyOmission &&
							!scopeIsWithin(binding.scope, callbackScope)
						)
							unsupportedRead = true;
					}
					walk(node.object);
					if (node.computed && followsOptionalLink(node)) walkGuarded(node.property);
					else if (node.computed) walk(node.property);
				}
				return;
			}
			case 'Property':
				if (node.computed) walk(node.key);
				walk(node.value);
				return;
			case 'PropertyDefinition':
			case 'MethodDefinition':
				if (node.computed) walk(node.key);
				walk(node.value);
				return;
			case 'AssignmentExpression':
				if (deferred || node.operator === '=') walkAssignmentTarget(node.left);
				else walk(node.left);
				walk(node.right);
				return;
			case 'VariableDeclarator':
				walkPatternExpression(node.id);
				walk(node.init);
				return;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				const opaque = hasOpaqueExecutionDirective(node);
				if (opaque) opaqueDepth++;
				for (const param of node.params || []) walkPatternExpression(param);
				walk(node.body);
				if (opaque) opaqueDepth--;
				return;
			}
			case 'ImportDeclaration':
			case 'ExportAllDeclaration':
			case 'MetaProperty':
			case 'PrivateIdentifier':
			case 'JSXIdentifier':
			case 'Literal':
			case 'ThisExpression':
			case 'Super':
				return;
			case 'LabeledStatement': {
				labelTargets ??= new Map();
				const name = node.label.name;
				const previous = labelTargets.get(name);
				const target = {};
				labelTargets.set(name, target);
				const completion = walk(node.body) || 0;
				if (previous === undefined) labelTargets.delete(name);
				else labelTargets.set(name, previous);
				escapingLabelTargets?.delete(target);
				return (completion & ~4) | (completion & 4 && escapingLabelTargets?.size ? 4 : 0);
			}
			case 'BreakStatement':
			case 'ContinueStatement': {
				if (!node.label) return 2;
				const target = labelTargets?.get(node.label.name);
				if (target) (escapingLabelTargets ??= new Set()).add(target);
				return 4;
			}
			case 'JSXElement':
			case 'Element':
				walkJsxElement(node);
				return;
			case 'JSXFragment':
			case 'Fragment':
				walk(node.children);
				return;
			case 'JSXAttribute':
			case 'Attribute':
				walk(node.value);
				return;
			case 'JSXExpressionContainer':
			case 'TSRXExpression':
				walk(node.expression);
				return;
		}
		for (const key in node) {
			if (
				AST_META_KEYS.has(key) ||
				key === 'typeAnnotation' ||
				key === 'returnType' ||
				key === 'typeParameters'
			) {
				continue;
			}
			walk(node[key]);
		}
	}

	function walkAssignmentTarget(target) {
		if (!target) return;
		if (TS_VALUE_WRAPPERS.has(target.type) || (deferred && target.type === 'ChainExpression')) {
			walkAssignmentTarget(target.expression);
			return;
		}
		switch (target.type) {
			case 'Identifier':
				// Include write-only captures so the reassignment check can reject
				// a ref that would keep writing an earlier render's local binding.
				if (deferred) addIdentifier(target);
				return;
			case 'MemberExpression':
				// Writing `object[key]` reads the receiver and computed key, but not
				// the previous property value. This keeps `ref.current = value` from
				// depending on `ref.current` while still tracking a changing receiver.
				walk(target.object);
				if (target.computed) walk(target.property);
				return;
			case 'ObjectPattern':
				for (const prop of target.properties || []) {
					if (prop.computed) walk(prop.key);
					walkAssignmentTarget(prop.type === 'RestElement' ? prop.argument : prop.value);
				}
				return;
			case 'ArrayPattern':
				for (const element of target.elements || []) walkAssignmentTarget(element);
				return;
			case 'AssignmentPattern':
				walkAssignmentTarget(target.left);
				walk(target.right);
				return;
			case 'RestElement':
				walkAssignmentTarget(target.argument);
				return;
		}
		walk(target);
	}

	function walkPatternExpression(pattern) {
		if (!pattern) return;
		if (pattern.type === 'AssignmentPattern') {
			walkPatternExpression(pattern.left);
			walk(pattern.right);
		} else if (pattern.type === 'ObjectPattern') {
			for (const prop of pattern.properties || []) {
				if (prop.computed) walk(prop.key);
				walkPatternExpression(prop.type === 'RestElement' ? prop.argument : prop.value);
			}
		} else if (pattern.type === 'ArrayPattern') {
			for (const element of pattern.elements || []) walkPatternExpression(element);
		} else if (pattern.type === 'RestElement') {
			walkPatternExpression(pattern.argument);
		}
	}

	function walkJsxElement(node) {
		const tag = node.openingElement?.name || node.id;
		if (tag?.type === 'Identifier' || tag?.type === 'JSXIdentifier') {
			if (typeof tag.name === 'string' && !/^[a-z]/.test(tag.name) && !tag.name.includes('-')) {
				addIdentifier(tag);
			}
		} else if (tag?.type === 'MemberExpression' || tag?.type === 'JSXMemberExpression') {
			let root = tag;
			while (root?.object) root = root.object;
			if (root?.type === 'Identifier' || root?.type === 'JSXIdentifier') addIdentifier(root);
		} else if (tag?.type === 'JSXExpressionContainer') {
			walk(tag.expression);
		}
		walk(node.attributes || node.openingElement?.attributes);
		walk(node.children);
	}

	walk(expression);
	return unsupportedRead ? null : dependencies;
}

function collectCallbackReference(expression, analysis) {
	const root = callbackReferenceRoot(expression);
	if (root === null) return null;
	const scope = analysis.nodeScopes.get(root);
	const binding = scope ? resolveBinding(scope, root.name) : null;
	const value = unwrapValue(expression);
	if (
		binding === null ||
		binding.imported ||
		(value.type === 'Identifier' && binding.dependencyOmission)
	) {
		return [];
	}
	// A referenced callback is itself the scheduled value. Preserve its complete
	// member/optional/computed path instead of applying the one-level receiver
	// truncation used for reads inside an inline callback.
	return [{ node: value, key: `b${binding.id}:callback`, binding }];
}

export function cloneDependency(node) {
	if (node.type === 'Identifier') return { ...node };
	if (node.type === 'ChainExpression') {
		return { ...node, expression: cloneDependency(node.expression) };
	}
	if (node.type === 'MemberExpression') {
		return {
			...node,
			object: cloneDependency(node.object),
			property: node.computed ? cloneDependency(node.property) : { ...node.property },
		};
	}
	return { ...node };
}

/** @param {any} ast @param {{ onlyImported?: boolean, hookRuntimeModules?: readonly string[], filename?: string, inferDependencies?: boolean }} options */
function analyzeInternal(ast, options) {
	const onlyImported = options.onlyImported === true;
	const shared = options.strongHookAnalysis ? analyzeStrongHookBindings(ast, options) : null;
	let analysis =
		shared?.analysis ??
		buildScopes(ast, onlyImported, new Set(['octane', ...(options.hookRuntimeModules || [])]));
	if (shared) {
		const callAnnotations = new Map(analysis.callAnnotations);
		const candidates = [];
		for (const { call, scope } of analysis.calls) {
			const name = shared.callNames.get(call);
			const config = DEPENDENCY_HOOKS.get(name);
			if (!config) continue;
			const annotation = { ...callAnnotations.get(call), _octaneImportedHook: name };
			delete annotation._octaneCustomHookCall;
			callAnnotations.set(call, annotation);
			const omitted = call.arguments[config.deps] === undefined;
			const replaceDependency = isUnshadowedUndefined(call.arguments[config.deps], scope);
			if (omitted || replaceDependency)
				candidates.push({ call, scope, name, config, replaceDependency });
		}
		analysis = { ...analysis, callAnnotations, candidates };
	}
	const inferred = new Map();
	// A hand-slotted module that is not Strong owns its authored dependency ABI.
	// The production memo-only pass still needs lexical import provenance, but
	// must not infer omitted lists or reject source the manual-slot path accepts.
	if (options.inferDependencies === false) return { analysis, inferred };
	markOmittedDependencyBindings(analysis);

	const findLate = lateDependencyFinder(analysis);
	for (const candidate of analysis.candidates) {
		const rawCallback = candidate.call.arguments[candidate.config.callback];
		const callback = unwrapValue(rawCallback);
		let dependencies;
		if (isFunction(callback)) {
			dependencies = collectDependencies(
				callback,
				analysis.functionScopes.get(callback) || null,
				analysis,
			);
		} else {
			dependencies = collectCallbackReference(callback, analysis);
			if (dependencies === null) {
				const loc = candidate.call.loc?.start;
				const at = loc ? ` at ${options.filename || 'source'}:${loc.line}:${loc.column}` : '';
				throw Object.assign(
					new Error(
						`Cannot infer dependencies for ${candidate.name}${at}: the callback must be an inline function or a stable reference. Pass an explicit dependency array, or \`null\` to run on every render.`,
					),
					{ code: 'OCTANE_HOOK_DEPENDENCIES_UNINFERABLE' },
				);
			}
		}
		// A list holding a value the callback may not see cannot track it, so run
		// every render, as an omitted list does in React.
		if (findLate(dependencies, candidate.call, candidate.scope) !== undefined) dependencies = null;
		inferred.set(candidate.call, {
			name: candidate.name,
			depsIndex: candidate.config.deps,
			...(candidate.call._octaneStrongOmittedDependency === true || candidate.replaceDependency
				? { replaceDependency: true }
				: {}),
			dependencies,
		});
	}
	return { analysis, inferred };
}

/**
 * Return authored declaration identifiers whose bindings have a write or a
 * competing value definition. This is a read-only, scope-aware proof for callers
 * that recreate lexical scopes per invocation. Absence from the set does not
 * make a mutable declaration kind immutable by itself.
 *
 * @param {any} ast
 * @returns {WeakSet<import('estree').Identifier>}
 */
export function collectReassignedBindings(ast) {
	const { declarationBindings } = buildScopes(ast, true, new Set(), true);
	/** @type {WeakSet<import('estree').Identifier>} */
	const reassigned = new WeakSet();
	for (const [node, binding] of declarationBindings ?? []) {
		if (binding.reassigned) reassigned.add(node);
	}
	return reassigned;
}

/**
 * Return inferred dependency expressions for every supported hook call whose
 * dependency argument is omitted, or null where the hook must run on every
 * render. Explicit arrays, `null`, and any other explicit dependency expression
 * are left untouched. Read-only: the input AST is never modified.
 */
export function analyzeHookDependencies(ast, options = {}) {
	return analyzeInternal(ast, options).inferred;
}

/**
 * Infer callback captures for compiler-owned lifetimes without manufacturing a
 * hook call. Results retain the hook collector's receiver-aware method records;
 * null means the expression is not an analyzable callback, never an empty list.
 * The supplied callbacks must belong to this AST so lexical bindings are shared.
 * `invariantCall` marks a `const` initialized by that call as one identity for
 * the lifetime of its scope, like a ref. `evaluatedAt` gives the source offset
 * where a callback's captures would be read eagerly, for a callback that runs
 * later. A capture initialized after that offset, including one whose own
 * initializer holds the callback, is in its temporal dead zone or still
 * undefined there, and a reassigned one may change before the callback reads
 * it, so such a callback reports null. `deferred` guards even unconditional
 * reads against getters and tracks the receivers of deferred writes.
 */
export function analyzeCallbackDependencies(ast, callbacks, options = {}) {
	const analysis = buildScopes(
		ast,
		options.onlyImported === true,
		new Set(['octane', ...(options.hookRuntimeModules || [])]),
	);
	markOmittedDependencyBindings(analysis, options.invariantCall ?? null);
	const declaredAt = options.evaluatedAt ? initializationEnds(analysis) : null;
	const inferred = new Map();
	for (const original of callbacks) {
		const callback = unwrapValue(original);
		let dependencies = isFunction(callback)
			? collectDependencies(
					callback,
					analysis.functionScopes.get(callback) || null,
					analysis,
					options.deferred,
				)
			: collectCallbackReference(callback, analysis);
		const at = declaredAt === null ? undefined : options.evaluatedAt(original);
		if (
			at !== undefined &&
			dependencies?.some(
				({ binding }) => binding.reassigned || (declaredAt.get(binding) ?? -1) > at,
			)
		)
			dependencies = null;
		inferred.set(original, dependencies);
	}
	return inferred;
}

// A dependency list is read where its hook is called, but the callback may read
// a capture later. Returns the first dependency whose value at the call can
// differ from the one the callback reads, with `assigned` saying why:
// - false: the calling function initializes it after the call, where it is in
//   its temporal dead zone or an undefined `var`;
// - true: the calling function assigns it after the call, or a function nested
//   in it assigns it at a time source order cannot place.
// Source order says nothing about when an enclosing function or the module
// initializes or assigns its bindings, so their bindings keep their inferred
// dependencies.
function lateDependencyFinder(analysis) {
	let initializedAt = null;
	return (dependencies, call, scope) => {
		const owner = nearestFunctionScope(scope);
		for (const dependency of dependencies) {
			const { binding } = dependency;
			if (nearestFunctionScope(binding.scope) !== owner) continue;
			initializedAt ??= initializationEnds(analysis);
			if ((initializedAt.get(binding) ?? -1) > call.start) return { dependency, assigned: false };
			const write = analysis.writes.get(binding);
			if (write !== undefined && (write.deferred || write.end > call.start))
				return { dependency, assigned: true };
		}
		return undefined;
	};
}

// Where each variable or class binding finishes initializing: the end of its
// last declarator, since a repeated `var` assigns again where it appears.
function initializationEnds(analysis) {
	const ends = new Map();
	for (const { decl, bindings } of analysis.declarators) {
		for (const { binding } of bindings)
			if (!(ends.get(binding) >= decl.end)) ends.set(binding, decl.end);
	}
	for (const { binding, end } of analysis.classes) if (!ends.has(binding)) ends.set(binding, end);
	return ends;
}

// Strong dependency policy deliberately shares inference's lexical graph and
// dependency collector. Comparing source strings, or independently collecting
// free names here, would disagree on stable hooks and Effect Event exclusions.
function strongHookNameResolver(analysis, onlyImported) {
	const aliases = new Map();
	for (const { decl, bindings, kind } of analysis.declarators) {
		if (kind !== 'const' || !decl.init) continue;
		const byPattern = new Map(bindings.map(({ pattern, binding }) => [pattern, binding]));
		function collect(pattern, path) {
			if (pattern?.type === 'Identifier') {
				const binding = byPattern.get(pattern);
				if (binding && !binding.reassigned) aliases.set(binding, { node: decl.init, path });
			} else if (pattern?.type === 'AssignmentPattern') {
				// Named namespace exports are defined, so their defaults cannot run.
				collect(pattern.left, path);
			} else if (pattern?.type === 'ObjectPattern') {
				for (const property of pattern.properties) {
					if (property.type === 'RestElement') continue;
					const name = propertyName(property.key, property.computed);
					if (typeof name === 'string') collect(property.value, [...path, name]);
				}
			}
		}
		collect(decl.id, []);
	}
	function resolve(node, scope, seen = new Set()) {
		const value = unwrapValue(node);
		if (value?.type === 'ChainExpression') return resolve(value.expression, scope, seen);
		if (value?.type === 'Identifier') {
			const binding = resolveBinding(scope, value.name);
			if (binding === null) return onlyImported ? null : value.name;
			if (binding.reassigned) return null;
			if (binding.hookRuntimeImport) return binding.hookRuntimeImport;
			if (binding.hookRuntimeNamespace) return '*';
			if (!aliases.has(binding) || seen.has(binding)) return null;
			seen.add(binding);
			const alias = aliases.get(binding);
			let name = resolve(alias.node, analysis.nodeScopes.get(alias.node) ?? binding.scope, seen);
			for (const property of alias.path) name = name === '*' ? property : null;
			return name;
		}
		if (value?.type === 'MemberExpression') {
			const name = propertyName(value.property, value.computed);
			return typeof name === 'string' && resolve(value.object, scope, seen) === '*' ? name : null;
		}
		return null;
	}
	// Optional calls still target defined, immutable Octane exports. Optional
	// syntax must not bypass Strong authoring policy for those proven imports.
	return (call, scope) => resolve(call.callee, scope);
}

/**
 * Shared authored hook identity and lexical proof for Strong analyses.
 * `builtinImports` reads the imports a bundler proved to be Octane built-ins
 * under another name as those built-ins. Only Strong diagnostics pass it, so
 * compiled output keeps import provenance; a call without it reuses whichever
 * analysis `options.strongHookAnalysis` carries.
 *
 * @param {any} ast
 * @param {any} [options]
 * @param {readonly { source: string, imported: string, hook: string }[] | null} [builtinImports]
 */
export function analyzeStrongHookBindings(ast, options = {}, builtinImports = null) {
	const onlyImported = options.onlyImported === true;
	const hookRuntimeModules = new Set([
		'octane',
		'octane/server',
		...(options.nativeReads ? ['octane/signals/client', 'octane/signals/server'] : []),
		...(options.hookRuntimeModules ?? []),
	]);
	const shared = options.strongHookAnalysis;
	if (
		shared?.ast === ast &&
		shared.onlyImported === onlyImported &&
		shared.hookRuntimeModules.size === hookRuntimeModules.size &&
		[...hookRuntimeModules].every((request) => shared.hookRuntimeModules.has(request)) &&
		(builtinImports === null || shared.builtinImports === builtinImports)
	)
		return shared;
	const analysis = buildScopes(ast, onlyImported, hookRuntimeModules, false, builtinImports);
	const nameFor = strongHookNameResolver(analysis, onlyImported);
	const callNames = new Map();
	for (const { call, scope } of analysis.calls) {
		const name = nameFor(call, scope);
		if (name !== null) callNames.set(call, name);
	}
	return { ast, analysis, callNames, onlyImported, hookRuntimeModules, builtinImports };
}

function dependencyExpressionKey(expression, analysis, ignoreOptional = false) {
	const node = unwrapValue(expression);
	if (node?.type === 'Identifier') {
		const scope = analysis.nodeScopes.get(node);
		const binding = scope ? resolveBinding(scope, node.name) : null;
		return binding === null ? `global:${node.name}` : `binding:${binding.id}`;
	}
	if (node?.type === 'ChainExpression') {
		return dependencyExpressionKey(node.expression, analysis, ignoreOptional);
	}
	if (node?.type === 'MemberExpression') {
		const object = dependencyExpressionKey(node.object, analysis, ignoreOptional);
		const property = node.computed ? unwrapValue(node.property) : null;
		const name = node.computed
			? property?.type === 'Literal' && ['string', 'number'].includes(typeof property.value)
				? String(property.value)
				: null
			: node.property?.name;
		return object === null || name == null
			? null
			: `${object}${!ignoreOptional && node.optional ? '?' : ''}[${JSON.stringify(name)}]`;
	}
	return null;
}

// Inference omits imported and module-invariant roots (including stable hook
// results) because they cannot change between renders. An authored entry for
// one adds nothing observable to a callback that ignores its arguments.
function dependencyInvariantRoot(expression, analysis) {
	const node = unwrapValue(expression);
	if (node?.type !== 'Identifier') return false;
	const scope = analysis.nodeScopes.get(node);
	const binding = scope ? resolveBinding(scope, node.name) : null;
	return (
		binding !== null &&
		(binding.imported === true ||
			binding.dependencyOmission === 'invariant' ||
			binding.dependencyOmission === 'ref')
	);
}

function equivalentStrongDependencies(authored, callback, inferred, analysis) {
	if (authored?.type !== 'ArrayExpression' || inferred === null) return false;
	const expected = [];
	for (const dependency of inferred) {
		// Inference selects either an own method or its receiver at runtime.
		// A handwritten member cannot prove equality with that conditional value.
		if (dependency.method) return false;
		const key = dependencyExpressionKey(dependency.node, analysis);
		if (key === null) return false;
		expected.push(key);
	}
	const actual = [];
	const reactive = [];
	for (const dependency of authored.elements) {
		const key = dependencyExpressionKey(dependency, analysis);
		if (key === null) return false;
		actual.push(key);
		if (!dependencyInvariantRoot(dependency, analysis)) reactive.push(key);
	}
	// Dependency values are also callback arguments in Octane. For callbacks
	// that observe those arguments (including opaque references), position and
	// duplicate entries are observable and cannot be reduced to a set.
	if (callback?.type !== 'ArrowFunctionExpression' || callback.params.length > 0) {
		return (
			actual.length === expected.length && actual.every((key, index) => key === expected[index])
		);
	}
	const actualSet = new Set(reactive);
	return actualSet.size === new Set(expected).size && expected.every((key) => actualSet.has(key));
}

function dependencyAncestorKeys(expression, analysis) {
	const keys = [];
	let current = unwrapValue(expression);
	while (current != null) {
		if (current.type === 'ChainExpression') {
			current = unwrapValue(current.expression);
			continue;
		}
		const key = dependencyExpressionKey(current, analysis, true);
		if (key !== null) keys.push(key);
		if (current.type === 'MemberExpression') {
			current = unwrapValue(current.object);
		} else {
			break;
		}
	}
	return keys;
}

function formatDependencyNode(expression) {
	const node = unwrapValue(expression);
	if (node?.type === 'Identifier') return node.name;
	if (node?.type === 'ChainExpression') return formatDependencyNode(node.expression);
	if (node?.type === 'MemberExpression') {
		const object = formatDependencyNode(node.object);
		if (object === null) return null;
		const optional = node.optional ? '?.' : '';
		if (!node.computed && node.property?.type === 'Identifier') {
			return `${object}${optional || '.'}${node.property.name}`;
		}
		const prop = unwrapValue(node.property);
		if (prop?.type === 'Literal' && ['string', 'number'].includes(typeof prop.value)) {
			return `${object}${optional}[${JSON.stringify(prop.value)}]`;
		}
	}
	return null;
}

function collectBindingReads(callback, targetBinding, analysis) {
	const reads = [];
	const callbackScope = analysis.functionScopes.get(callback) ?? null;

	function rootOfMemberChain(node) {
		let current = node;
		let deepestStatic = null;
		const chain = [];
		while (current != null) {
			const unwrapped = unwrapValue(current);
			if (unwrapped?.type === 'ChainExpression') {
				current = unwrapped.expression;
				continue;
			}
			if (unwrapped?.type === 'MemberExpression') {
				chain.push(unwrapped);
				current = unwrapped.object;
				continue;
			}
			if (unwrapped?.type === 'Identifier') {
				const scope = analysis.nodeScopes.get(unwrapped);
				const binding = scope ? resolveBinding(scope, unwrapped.name) : null;
				if (binding !== targetBinding) return null;
				deepestStatic = unwrapped;
				for (let i = chain.length - 1; i >= 0; i--) {
					const member = chain[i];
					if (dependencyExpressionKey(member, analysis, true) !== null) {
						deepestStatic = member;
					} else {
						break;
					}
				}
				return { staticNode: deepestStatic, chain };
			}
			return null;
		}
		return null;
	}

	function walkPattern(pattern) {
		if (!pattern || typeof pattern !== 'object') return;
		if (TS_VALUE_WRAPPERS.has(pattern.type)) {
			walkPattern(pattern.expression);
			return;
		}
		switch (pattern.type) {
			case 'AssignmentPattern':
				walkPattern(pattern.left);
				walk(pattern.right);
				return;
			case 'ArrayPattern':
				for (const element of pattern.elements || []) walkPattern(element);
				return;
			case 'ObjectPattern':
				for (const property of pattern.properties || []) {
					if (property?.type === 'Property') {
						if (property.computed) walk(property.key);
						walkPattern(property.value);
					} else if (property?.type === 'RestElement') {
						walkPattern(property.argument);
					}
				}
				return;
			case 'RestElement':
				walkPattern(pattern.argument);
				return;
			case 'MemberExpression':
				walk(pattern.object);
				if (pattern.computed) walk(pattern.property);
				return;
		}
	}

	function walk(node) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (TS_VALUE_WRAPPERS.has(node.type)) {
			walk(node.expression);
			return;
		}
		if (node.type?.startsWith('TS')) return;
		switch (node.type) {
			case 'ChainExpression':
			case 'MemberExpression': {
				const matched = rootOfMemberChain(node);
				if (matched !== null) {
					reads.push(matched.staticNode);
					for (const member of matched.chain) {
						if (member.computed) walk(member.property);
					}
					return;
				}
				if (node.type === 'ChainExpression') {
					walk(node.expression);
				} else {
					walk(node.object);
					if (node.computed) walk(node.property);
				}
				return;
			}
			case 'Identifier': {
				const scope = analysis.nodeScopes.get(node);
				if (scope && resolveBinding(scope, node.name) === targetBinding) {
					reads.push(node);
				}
				return;
			}
			case 'Property':
				if (node.computed) walk(node.key);
				walk(node.value);
				return;
			case 'VariableDeclarator':
				walkPattern(node.id);
				walk(node.init);
				return;
			case 'AssignmentExpression':
				if (node.operator === '=') walkPattern(node.left);
				else walk(node.left);
				walk(node.right);
				return;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				if (node !== callback && callbackScope !== null) {
					const innerScope = analysis.functionScopes.get(node);
					if (innerScope?.bindings.has(targetBinding.name)) return;
				}
				for (const param of node.params || []) walkPattern(param);
				walk(node.body);
				return;
			case 'ImportDeclaration':
			case 'ExportAllDeclaration':
			case 'MetaProperty':
			case 'PrivateIdentifier':
			case 'JSXIdentifier':
			case 'Literal':
			case 'ThisExpression':
			case 'Super':
				return;
			case 'JSXAttribute':
			case 'Attribute':
				walk(node.value);
				return;
			case 'JSXExpressionContainer':
			case 'TSRXExpression':
				walk(node.expression);
				return;
		}
		for (const key in node) {
			if (
				AST_META_KEYS.has(key) ||
				key === 'typeAnnotation' ||
				key === 'returnType' ||
				key === 'typeParameters'
			) {
				continue;
			}
			walk(node[key]);
		}
	}

	walk(isFunction(callback) ? callback.body : callback);
	return reads;
}

function missingExplicitDependencies(authored, callback, inferred, analysis) {
	if (authored?.type !== 'ArrayExpression' || inferred === null || inferred.length === 0) {
		return [];
	}
	const authoredKeys = new Set();
	for (const element of authored.elements) {
		if (element == null) continue;
		if (element.type === 'SpreadElement') return [];
		const key = dependencyExpressionKey(element, analysis, true);
		if (key !== null) authoredKeys.add(key);
	}
	const missing = [];
	for (const dependency of inferred) {
		const ancestors = dependencyAncestorKeys(dependency.node, analysis);
		if (ancestors.length === 0) continue;
		if (ancestors.some((key) => authoredKeys.has(key))) continue;
		const depKey = ancestors[0];
		const hasDeeperAuthored =
			dependency.binding != null &&
			isFunction(callback) &&
			[...authoredKeys].some((key) => key.startsWith(`${depKey}[`));
		if (hasDeeperAuthored) {
			const actualReads = collectBindingReads(callback, dependency.binding, analysis).filter(
				(read) => {
					const readKey = dependencyExpressionKey(read, analysis, true);
					return readKey === depKey || readKey?.startsWith(`${depKey}[`);
				},
			);
			if (actualReads.length === 0) {
				missing.push(formatDependencyNode(dependency.node) ?? dependency.binding.name ?? 'value');
				continue;
			}
			let matchedAll = true;
			for (const read of actualReads) {
				const readAncestors = dependencyAncestorKeys(read, analysis);
				if (readAncestors.length === 0 || !readAncestors.some((key) => authoredKeys.has(key))) {
					matchedAll = false;
					missing.push(formatDependencyNode(read) ?? dependency.binding.name ?? 'value');
				}
			}
			if (matchedAll) continue;
		} else {
			missing.push(formatDependencyNode(dependency.node) ?? dependency.binding?.name ?? 'value');
		}
	}
	return [...new Set(missing)];
}

/**
 * Read-only policy records for authored built-in hooks in an enabled Strong
 * module. The caller owns module opt-in, diagnostic locations, and severity.
 * Compatibility compilation never invokes this additional lexical analysis.
 * @param {any} ast
 * @param {{ onlyImported?: boolean, hookRuntimeModules?: readonly string[], nativeReads?: boolean }} [options]
 */
export function analyzeStrongHookPolicies(ast, options = {}) {
	const { analysis, callNames } = analyzeStrongHookBindings(ast, options);
	const diagnostics = [];
	let markedInvariants = false;
	const markInvariants = () => {
		if (markedInvariants) return;
		markOmittedDependencyBindings(analysis);
		markedInvariants = true;
	};
	const findLate = lateDependencyFinder(analysis);
	const inferredDependencies = (callback) =>
		isFunction(callback)
			? collectDependencies(callback, analysis.functionScopes.get(callback) ?? null, analysis)
			: collectCallbackReference(callback, analysis);
	for (const { call, scope } of analysis.calls) {
		const name = callNames.get(call);
		const config = DEPENDENCY_HOOKS.get(name);
		// Authored `useCallback` owns its dependencies; `useMemo` checks explicit arrays for missing captures.
		if (config === undefined || name === 'useCallback') continue;
		const argument = call.arguments[config.deps];
		if (name === 'useMemo') {
			if (argument === undefined || isUnshadowedUndefined(argument, scope)) continue;
			const authored = unwrapValue(argument);
			if (authored?.type !== 'ArrayExpression') continue;
			markInvariants();
			const callback = unwrapValue(call.arguments[config.callback]);
			const missing = missingExplicitDependencies(
				authored,
				callback,
				inferredDependencies(callback),
				analysis,
			);
			if (missing.length > 0) {
				const list = missing.map((item) => `\`${item}\``).join(', ');
				diagnostics.push({
					code: 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES',
					node: argument,
					severity: 'error',
					message: `Strong mode does not allow omitting captured values from an explicit \`useMemo\` dependency list (missing ${list}). Add the missing dependencies, or omit the dependency array so the compiler infers them.`,
				});
			}
			continue;
		}
		if (argument === undefined || isUnshadowedUndefined(argument, scope)) {
			// Inference would run this hook on every render, which is the
			// untracked form Strong rejects when authored as `null`.
			markInvariants();
			const dependencies = inferredDependencies(unwrapValue(call.arguments[config.callback]));
			const late = dependencies && findLate(dependencies, call, scope);
			if (late) {
				const variable = `\`${late.dependency.binding.name}\``;
				diagnostics.push({
					code: 'OCTANE_STRONG_UNTRACKED_EFFECT',
					node: late.dependency.node,
					severity: 'error',
					message: late.assigned
						? `Strong mode does not allow ${name} to read ${variable} while the component assigns it after the call or from a nested function. Its dependencies are read where the hook is called, so the compiler cannot track this value and the hook would run on every render. Finish assigning ${variable} before calling ${name}, or keep the value in state or a ref.`
						: `Strong mode does not allow ${name} to read ${variable} before its declaration. Its dependencies are read where the hook is called, so the compiler cannot track this value and the hook would run on every render. Declare ${variable} before calling ${name}.`,
				});
			}
			continue;
		}
		const authored = unwrapValue(argument);
		if (
			(authored?.type === 'Literal' && authored.value === null) ||
			authored?.type === 'NullLiteral'
		) {
			diagnostics.push({
				code: 'OCTANE_STRONG_UNTRACKED_EFFECT',
				node: argument,
				severity: 'error',
				message:
					'Strong mode does not allow null dependency lists. Omit the dependency argument so the compiler tracks the callback’s reactive inputs.',
			});
			continue;
		}
		let equivalent = false;
		if (authored?.type === 'ArrayExpression') {
			markInvariants();
			const callback = unwrapValue(call.arguments[config.callback]);
			equivalent = equivalentStrongDependencies(
				authored,
				callback,
				inferredDependencies(callback),
				analysis,
			);
		}
		diagnostics.push({
			code: 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES',
			node: argument,
			severity: equivalent ? 'hint' : 'error',
			message: equivalent
				? 'This dependency array is redundant: the compiler infers the same inputs. Omit the dependency argument.'
				: 'Strong mode owns dependency inference. Omit this dependency argument; its values are not proven equivalent to the callback’s inferred inputs.',
		});
	}

	return diagnostics;
}

function isHookCall(node, analysis) {
	return (
		node?.type === 'CallExpression' &&
		(analysis.trustedHookNames.has(node) ||
			/^use(?:[A-Z]|$)/.test((node.callee.property ?? node.callee).name))
	);
}

/**
 * The `const` declarators whose value changes in the render that computes it. A
 * cache would hand the changed value to the next render, which changes it again.
 *
 * Follows what a function runs while it renders: its setup, its output, and the
 * local functions and iteration callbacks those call. Handlers, effects, and
 * other callbacks run later, and may rely on the cached identity, so what they
 * change does not count. Neither does what a hook or a signal holds between
 * renders.
 *
 * A call with an unused result is there for its effect, so it may change its
 * receiver and arguments. A call with a used result is a projection, as cached
 * calls already assume, unless it names a built-in method that changes its receiver.
 */
function collectChangedDeclarators(analysis) {
	const functions = new Map();
	const named = new Map();
	for (const { node, scope, binding } of analysis.functions) {
		functions.set(scope, node);
		if (binding !== null && !binding.reassigned) named.set(binding, node);
	}
	const values = new Map();
	for (const { decl, bindings, kind } of analysis.declarators) {
		const init = unwrapValue(decl.init);
		const root = functions.get(nearestFunctionScope(analysis.nodeScopes.get(decl)));
		if (
			root === undefined ||
			kind !== 'const' ||
			decl.id.type !== 'Identifier' ||
			bindings.length === 0 ||
			init == null ||
			isFunction(init) ||
			isHookCall(init, analysis)
		)
			continue;
		if (!values.has(root)) values.set(root, new Map());
		values.get(root).set(bindings[0].binding, decl);
	}
	const result = new Set();
	// Each local's value is an expression's (`true`) or a part of it (`false`).
	let sources;
	// Each changed local changed itself (`true`) or only in its parts (`false`).
	let changed;
	let changes;
	// Each entered function was visited with its result used (`true`) or not.
	let entered;
	// Whether the function being visited has its result used.
	let returned;
	for (const [root, declarators] of values) {
		sources = new Map();
		changed = new Map();
		changes = [];
		entered = new Map([[root, false]]);
		returned = true;
		visit(root.body, true);
		for (const node of changes) change(node, true);
		for (const [binding, decl] of declarators) if (changed.has(binding)) result.add(decl);
	}
	return result;

	function bindingOf(node, scope = analysis.nodeScopes.get(node) ?? null) {
		return resolveBinding(scope, node.name);
	}

	function functionOf(node) {
		const value = unwrapValue(node);
		if (value?.type === 'Identifier') return named.get(bindingOf(value));
		return isFunction(value) ? value : undefined;
	}

	// `whole` is false when the target takes only a part of `value`.
	function assign(target, value, whole, scope) {
		target = unwrapValue(target);
		switch (target?.type) {
			case 'Identifier': {
				const binding = bindingOf(target, scope);
				if (!sources.has(binding)) sources.set(binding, []);
				sources.get(binding).push([value, whole]);
				return;
			}
			case 'MemberExpression':
				changes.push(target.object);
				return;
			case 'AssignmentPattern':
				assign(target.left, value, whole, scope);
				assign(target.left, target.right, whole, scope);
				return;
			case 'ObjectPattern':
				for (const prop of target.properties)
					assign(prop.argument ?? prop.value, value, false, scope);
				return;
			case 'ArrayPattern':
				for (const item of target.elements) assign(item?.argument ?? item, value, false, scope);
		}
	}

	// `args` holds each argument and whether its parameter takes all of it. An
	// unused call can change more than a used one, so it visits the body again.
	function enter(fn, args, used) {
		const scope = analysis.functionScopes.get(fn);
		for (const [index, param] of fn.params.entries()) {
			if (param.type !== 'RestElement') assign(param, ...(args[index] ?? [null, true]), scope);
			else for (const [value] of args.slice(index)) assign(param.argument, value, false, scope);
		}
		const seen = entered.get(fn);
		if (seen === false || seen === used) return;
		entered.set(fn, used);
		const outer = returned;
		returned = used;
		visit(fn.body, used);
		returned = outer;
	}

	function visit(node, used) {
		if (node === null || typeof node !== 'object' || isFunction(node)) return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, used);
			return;
		}
		switch (node.type) {
			case 'VariableDeclarator':
				assign(node.id, node.init, true, analysis.nodeScopes.get(node));
				break;
			case 'ForInStatement':
			case 'ForOfStatement':
			case 'JSXForExpression': {
				const decl = node.left.declarations?.[0];
				assign(
					decl?.id ?? node.left,
					node.right,
					false,
					analysis.nodeScopes.get(decl ?? node.left),
				);
				break;
			}
			case 'AssignmentExpression':
				assign(node.left, node.right, true);
				break;
			case 'UpdateExpression':
				assign(node.argument, null, true);
				break;
			case 'UnaryExpression':
				if (node.operator === 'delete') assign(node.argument, null, true);
				else if (node.operator === 'void') used = false;
				break;
			case 'SequenceExpression':
				for (const [index, expression] of node.expressions.entries())
					visit(expression, used && index === node.expressions.length - 1);
				return;
			case 'ReturnStatement':
				visit(node.argument, returned);
				return;
			case 'CallExpression':
				visitCall(node, used);
		}
		const wrapper = RESULT_WRAPPERS.has(node.type);
		for (const key in node) {
			if (AST_META_KEYS.has(key) || key === 'typeAnnotation') continue;
			visit(
				node[key],
				node.type !== 'ExpressionStatement' &&
					(!wrapper || key === 'left' || key === 'test' || used),
			);
		}
	}

	function visitCall(node, used) {
		const callee = unwrapValue(node.callee);
		const receiver = callee.type === 'MemberExpression' ? callee.object : null;
		const method = receiver && propertyName(callee.property, callee.computed);
		const local = functionOf(callee);
		if (local !== undefined)
			enter(
				local,
				node.arguments.map((argument) => [argument, true]),
				used,
			);
		else if (MUTATING_METHODS.has(method)) changes.push(receiver);
		else if (method === 'assign') changes.push(node.arguments[0]);
		else if (!used && !READING_METHODS.has(method) && !takesSnapshots(node))
			changes.push(receiver, ...node.arguments);
		if (!CALLING_METHODS.has(method) && analysis.trustedHookNames.get(node) !== 'useMemo') return;
		const initial = method === 'reduce' || method === 'reduceRight' ? node.arguments[1] : undefined;
		// forEach discards each result. The others use it, or pass it on.
		const result = method !== 'forEach' && (used || !FEEDING_METHODS.has(method));
		for (const argument of node.arguments) {
			const callback = functionOf(argument);
			if (callback !== undefined)
				enter(
					callback,
					callback.params.map((_, index) =>
						index === 0 && initial ? [initial, true] : [node, false],
					),
					result,
				);
		}
	}

	// Hooks, and the state setters and other functions they return, only read what
	// they are given. So does logging.
	function takesSnapshots(call) {
		const root = callbackReferenceRoot(call.callee);
		return (
			isHookCall(call, analysis) ||
			root?.name === 'console' ||
			(root !== null &&
				sources.get(bindingOf(root))?.some(([value]) => isHookCall(unwrapValue(value), analysis)))
		);
	}

	// Mark every local that shares what changed in this expression's value: the
	// value itself when `own`, otherwise something it holds.
	function change(node, own) {
		const value = unwrapValue(node);
		if (value == null || isDirectSignalHandleExpression(value)) return;
		switch (value.type) {
			case 'Identifier': {
				const binding = bindingOf(value);
				const known = changed.get(binding);
				if (known === true || known === own) return;
				changed.set(binding, own);
				for (const [source, whole] of sources.get(binding) ?? []) change(source, own && whole);
				return;
			}
			case 'MemberExpression':
				change(value.object, false);
				return;
			case 'CallExpression': {
				const callee = unwrapValue(value.callee);
				if (isHookCall(value, analysis)) return;
				if (callee.type !== 'MemberExpression') {
					changeAll(value.arguments, own);
					return;
				}
				const method = propertyName(callee.property, callee.computed);
				if (method === 'assign') {
					// The result is the target, which now holds its sources' parts.
					change(value.arguments[0], own);
					if (!own) changeAll(value.arguments.slice(1), false);
				} else if (!READING_METHODS.has(method)) change(callee.object, false);
				else if (!own) changeAll([callee.object, ...value.arguments], false);
				return;
			}
			// These hold their operands' values in a new object.
			case 'ArrayExpression':
				if (!own) changeAll(value.elements, false);
				return;
			case 'NewExpression':
				if (!own) changeAll(value.arguments, false);
				return;
			case 'ObjectExpression':
				if (!own) changeAll(value.properties, false);
				return;
			case 'Property':
				change(value.value, own);
				return;
			case 'SpreadElement':
				change(value.argument, false);
				return;
			case 'AwaitExpression':
				change(value.argument, own);
				return;
			case 'ChainExpression':
				change(value.expression, own);
				return;
			case 'SequenceExpression':
				change(value.expressions.at(-1), own);
				return;
			case 'AssignmentExpression':
				change(value.right, own);
				return;
			case 'LogicalExpression':
				changeAll([value.left, value.right], own);
				return;
			case 'ConditionalExpression':
				changeAll([value.consequent, value.alternate], own);
		}
	}

	function changeAll(nodes, own) {
		for (const node of nodes) change(node, own);
	}
}

/**
 * Strong locals whose members may change after a callback captures them.
 *
 * Props, state, and other hook results are immutable snapshots, so only a direct
 * member write changes one. Any other local may hold an object this render
 * created, which setup can change through an alias, a helper, or an accessor.
 * The exception is a plain literal whose every use copies it or reads one member:
 * nothing else can reach that object.
 */
function collectChangingLocals(ast, analysis) {
	const changing = new Set();
	const literals = new Set();
	const bindingOf = (node) => resolveBinding(analysis.nodeScopes.get(node) ?? null, node.name);
	const isSnapshot = (node) => {
		const value = unwrapValue(node);
		switch (value?.type) {
			case undefined:
				return true;
			case 'Identifier': {
				const binding = bindingOf(value);
				return !changing.has(binding) && !literals.has(binding);
			}
			case 'ChainExpression':
				return isSnapshot(value.expression);
			case 'MemberExpression':
				return isSnapshot(value.object);
			case 'LogicalExpression':
				return isSnapshot(value.left) && isSnapshot(value.right);
			case 'ConditionalExpression':
				return isSnapshot(value.consequent) && isSnapshot(value.alternate);
			case 'CallExpression':
				return isHookCall(value, analysis);
			default:
				return false;
		}
	};
	for (const { decl, bindings, kind } of analysis.declarators) {
		const init = unwrapValue(decl.init);
		const literal =
			kind === 'const' &&
			decl.id.type === 'Identifier' &&
			(init?.type === 'ArrayExpression' ||
				(init?.type === 'ObjectExpression' &&
					init.properties.every((prop) => prop.kind !== 'get')));
		const snapshot = !literal && isSnapshot(init);
		for (const { binding } of bindings) {
			if (literal) literals.add(binding);
			else if (!snapshot || binding.reassigned) changing.add(binding);
		}
	}
	visit(ast, null);
	return changing;

	function visit(node, use) {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, use);
			return;
		}
		if (node.type === 'Identifier') {
			const binding = bindingOf(node);
			if (binding !== null && (use === 'write' || (use !== 'read' && literals.has(binding))))
				changing.add(binding);
			return;
		}
		if (node.type === 'MemberExpression') {
			// Only a use of `data.x` itself reaches `data`; `data.x.y = 1` reads it.
			const direct = unwrapValue(node.object)?.type === 'Identifier';
			visit(node.object, (direct && use) || 'read');
			if (node.computed) visit(node.property, null);
			return;
		}
		const uses = CHILD_USES[node.type];
		const inherited = USE_WRAPPERS.has(node.type) ? use : null;
		for (const key in node) {
			if (AST_META_KEYS.has(key) || (key === 'key' && !node.computed)) continue;
			visit(node[key], node.operator === 'delete' ? 'write' : (uses?.[key] ?? inherited));
		}
	}
}

// Returns the stamps that tell a generated cache what it cannot see itself.
//
// A nested function reads its captures when it runs, so their values where it is
// created cannot always stand for them:
// - `_octaneLateRead`: a capture initialized or assigned after the function, or
//   assigned by another function at a time source order cannot place;
// - `_octaneDeferredWrite`: an owner-local read of a binding another function can assign;
//   moving a directive arm to a helper can snapshot it before a render-time call.
// - `_octaneAssigned`: an owner-local read of a binding that is assigned again; a
//   directive value that renders later copies it where the value is written. Not a
//   `let` declared further down: reading it there would throw, even for an idle arm.
//   Every `var` counts: it can be read anywhere, and a loop or a repeat assigns it.
// - `_octaneLateMembers`: a capture whose members may change (Strong only).
//
// `_octaneSafeRead` marks a field read that cannot fail while its row or component
// renders. `_octaneChanged` marks a declarator whose value changes while it renders.
function cacheStampFinder(ast, analysis, strong) {
	const changing = strong ? collectChangingLocals(ast, analysis) : new Set();
	const changed = collectChangedDeclarators(analysis);
	const initializedAt = initializationEnds(analysis);
	const vars = new Set();
	for (const { bindings, kind } of analysis.declarators)
		if (kind === 'var') for (const { binding } of bindings) vars.add(binding);
	return (node) => {
		if (changed.has(node)) return { _octaneChanged: true };
		if (node.type === 'MemberExpression' && !node.computed) {
			const object = readPath(node.object, analysis.nodeScopes.get(node) ?? null);
			return object?.binding.objectPaths?.has(object.names.join('.')) &&
				!analysis.writes.has(object.binding)
				? { _octaneSafeRead: true }
				: null;
		}
		// A component tag reads its binding as an identifier does.
		if (node.type !== 'Identifier' && node.type !== 'JSXIdentifier') return null;
		const scope = analysis.nodeScopes.get(node) ?? null;
		const binding = resolveBinding(scope, node.name);
		if (binding === null) return null;
		const owner = nearestFunctionScope(binding.scope);
		const write = analysis.writes.get(binding);
		if (nearestFunctionScope(scope) === owner) {
			const assigned =
				vars.has(binding) || (write !== undefined && !(initializedAt.get(binding) > node.start));
			const deferred = write !== undefined && write.deferred;
			return assigned || deferred
				? { _octaneAssigned: assigned, _octaneDeferredWrite: deferred }
				: null;
		}
		if (
			(write !== undefined && (write.deferred || write.end > node.start)) ||
			// The module finishes initializing before a component renders.
			(owner !== analysis.moduleScope && initializedAt.get(binding) > node.start)
		)
			return { _octaneLateRead: true };
		return changing.has(binding) ? { _octaneLateMembers: true } : null;
	};
}

/**
 * Copy-on-write rebuild carrying hook metadata: every call the scope walk
 * annotated is replaced by a shallow copy stamped with its `_octane*` props
 * (so later `{ ...node }` lowering keeps them), and — when `insertDeps` —
 * candidate calls also receive their inferred dependency `ArrayExpression`.
 * Untouched subtrees stay shared with the input by reference. Returns the
 * rebuilt module plus the inference map re-keyed to the rebuilt call nodes.
 */
/** @param {any} ast @param {any} analysis @param {Map<any, any>} inferred @param {boolean} insertDeps @param {boolean} nativeReads @param {string} helperLocal @param {((node: any) => object | null) | null} cacheStamp */
function rebuildWithHookMetadata(
	ast,
	analysis,
	inferred,
	insertDeps,
	nativeReads = false,
	helperLocal = `_$${METHOD_DEP_IMPORT}`,
	cacheStamp = null,
) {
	const annotations = analysis.callAnnotations;
	const rekeyedInferred = new Map();
	/** @param {any} node @returns {any} */
	function rebuild(node) {
		if (node === null || typeof node !== 'object') return node;
		if (Array.isArray(node)) {
			let out = null;
			for (let i = 0; i < node.length; i++) {
				const mapped = rebuild(node[i]);
				if (out === null && mapped !== node[i]) out = node.slice(0, i);
				if (out !== null) out.push(mapped);
			}
			return out ?? node;
		}
		let out = null;
		for (const key in node) {
			if (AST_META_KEYS.has(key)) continue;
			const mapped = rebuild(node[key]);
			if (mapped !== node[key]) {
				if (out === null) out = { ...node };
				out[key] = mapped;
			}
		}
		if (
			insertDeps &&
			node.type === 'MemberExpression' &&
			(node.computed ? unwrapValue(node.property)?.value : node.property.name) === 'current'
		) {
			const root = unwrapValue(node.object);
			if (
				root?.type === 'Identifier' &&
				resolveBinding(analysis.nodeScopes.get(root) ?? null, root.name)?.dependencyOmission ===
					'ref'
			)
				out = { ...(out ?? node), _octaneRefCurrent: true };
		}
		const stamp = cacheStamp?.(node) ?? null;
		if (stamp !== null) out = { ...(out ?? node), ...stamp };
		const props = annotations.get(node);
		const result = inferred.get(node);
		if (props !== undefined || result !== undefined) {
			if (out === null) out = { ...node };
			if (props !== undefined) Object.assign(out, props);
			if (result !== undefined) {
				// Only an omission (including Strong’s proven undefined placeholder) grants
				// this capability. Arrays, null, and forwarded dependencies stay ordinary,
				// and so does an omission inferred as null.
				if (nativeReads && result.name === 'useMemo' && result.dependencies !== null)
					out._octaneNativeInferredMemo = true;
				if (insertDeps) {
					const args = out.arguments.slice();
					// The synthesized list maps to the hook call it belongs to; each
					// dependency clone keeps its authored position.
					args.splice(result.depsIndex, result.replaceDependency ? 1 : 0, {
						...(result.dependencies === null
							? b.literal(null)
							: b.array(
									result.dependencies.map((/** @type {any} */ dependency) =>
										dependency.method
											? methodDepNode(dependency, helperLocal)
											: cloneDependency(dependency.node),
									),
								)),
						start: node.start,
						end: node.end,
						loc: node.loc,
					});
					out.arguments = args;
				}
				rekeyedInferred.set(out, result);
			}
		}
		return out ?? node;
	}
	return { ast: rebuild(ast), inferred: rekeyedInferred };
}

/**
 * Annotation-only rebuild for the surgical plain-TS pass: returns a rebuilt
 * module whose hook calls carry their `_octane*` props, plus the inference map
 * keyed by the rebuilt calls. Dependency arrays are NOT inserted — that pass
 * edits source text from the inference results instead of reprinting the tree.
 */
/** @param {any} ast @param {{ onlyImported?: boolean, hookRuntimeModules?: readonly string[], filename?: string, inferDependencies?: boolean, nativeReads?: boolean }} [options] */
export function annotateHookCalls(ast, options = {}) {
	const { analysis, inferred } = analyzeInternal(ast, options);
	if (options.onlyImported === true) {
		if (options.nativeReads !== true) elideLocalHookBoundaries(ast, analysis);
		markStableMemoDependencies(analysis, inferred);
	}
	return rebuildWithHookMetadata(ast, analysis, inferred, false, options.nativeReads === true);
}

/**
 * Full-compiler entry: rebuild the module with hook annotations AND inferred
 * dependency arrays inserted at each candidate call. Copy-on-write — the input
 * AST is never modified; callers must use the returned module.
 */
/** @param {any} ast @param {{ onlyImported?: boolean, hookRuntimeModules?: readonly string[], filename?: string, onRuntimeHelper?: (name: string) => string | void, nativeReads?: boolean, strong?: boolean }} [options] */
export function applyHookDependencies(ast, options = {}) {
	const { analysis, inferred } = analyzeInternal(ast, options);
	// The caller owns the runtime import and can allocate an alias that avoids
	// authored bindings and helper imports introduced by earlier passes.
	let helperLocal = `_$${METHOD_DEP_IMPORT}`;
	if (options.onRuntimeHelper !== undefined) {
		outer: for (const result of inferred.values()) {
			for (const dependency of result.dependencies ?? []) {
				if (dependency.method) {
					helperLocal = options.onRuntimeHelper(METHOD_DEP_IMPORT) ?? helperLocal;
					break outer;
				}
			}
		}
	}
	return rebuildWithHookMetadata(
		ast,
		analysis,
		inferred,
		true,
		options.nativeReads === true,
		helperLocal,
		cacheStampFinder(ast, analysis, options.strong === true),
	).ast;
}

/**
 * Candidates for Strong's declaration-level caching. Hook inference owns the
 * lexical and capture proof so generated caches use the same dependency ABI as
 * authored hooks. Mutable local objects and late-bound captures retain normal
 * JavaScript evaluation; caching them would change their lifetime or read TDZs.
 */
export function analyzeStrongMemoCandidates(ast, options = {}) {
	const shared = analyzeStrongHookBindings(ast, options);
	const analysis = shared.analysis;
	const callNames = shared.callNames;
	markOmittedDependencyBindings(analysis);
	const hookName = (call) => callNames.get(call) ?? null;
	const hookCalls = new Map();
	const omittedDependencies = new Set();
	for (const { call, scope, trustedConfig } of analysis.calls) {
		const name = callNames.get(call);
		const config = DEPENDENCY_HOOKS.get(name);
		if (!config) continue;
		if (!trustedConfig || call.optional) hookCalls.set(call, name);
		if (isUnshadowedUndefined(call.arguments[config.deps], scope)) omittedDependencies.add(call);
	}
	const owners = new Map(analysis.functions.map((record) => [record.scope, record]));
	const functions = new Map(
		analysis.functions.filter((record) => record.binding).map((record) => [record.binding, record]),
	);
	const declarations = new Map();
	const aliases = new Map();
	function connectAlias(binding, target) {
		if (!binding || !target || binding === target) return;
		if (!aliases.has(binding)) aliases.set(binding, new Set());
		if (!aliases.has(target)) aliases.set(target, new Set());
		aliases.get(binding).add(target);
		aliases.get(target).add(binding);
	}
	function sharedBindings(node, targets) {
		const value = unwrapValue(node);
		if (!value) return;
		if (['Identifier', 'MemberExpression', 'ChainExpression'].includes(value.type)) {
			const target = rootBinding(value);
			if (target) targets.add(target);
		} else if (value.type === 'ObjectExpression')
			for (const prop of value.properties) sharedBindings(prop.argument ?? prop.value, targets);
		else if (value.type === 'ArrayExpression')
			for (const item of value.elements) sharedBindings(item?.argument ?? item, targets);
		else if (value.type === 'ConditionalExpression') {
			sharedBindings(value.consequent, targets);
			sharedBindings(value.alternate, targets);
		} else if (value.type === 'LogicalExpression') {
			sharedBindings(value.left, targets);
			sharedBindings(value.right, targets);
		} else if (['CallExpression', 'NewExpression'].includes(value.type))
			for (const arg of value.arguments) sharedBindings(arg.argument ?? arg, targets);
	}

	for (const record of analysis.declarators) {
		for (const { binding } of record.bindings) declarations.set(binding, record.decl);
		const initial = unwrapValue(record.decl.init);
		if (record.kind === 'const') {
			const targets = new Set();
			sharedBindings(initial, targets);
			for (const { binding } of record.bindings)
				for (const target of targets) connectAlias(binding, target);
		}
	}
	const names = new Set();
	const referenced = new Set();
	const reads = new Map();
	const parents = new WeakMap();
	const bindingNodes = new WeakSet();
	function markBindingNodes(pattern) {
		if (!pattern) return;
		if (pattern.type === 'Identifier') bindingNodes.add(pattern);
		else if (pattern.type === 'ObjectPattern')
			for (const prop of pattern.properties) markBindingNodes(prop.argument ?? prop.value);
		else if (pattern.type === 'ArrayPattern')
			for (const item of pattern.elements) markBindingNodes(item);
		else if (pattern.type === 'AssignmentPattern') markBindingNodes(pattern.left);
		else if (pattern.type === 'RestElement') markBindingNodes(pattern.argument);
	}
	for (const { decl } of analysis.declarators) markBindingNodes(decl.id);
	for (const { node } of analysis.functions) {
		if (node.id) bindingNodes.add(node.id);
		for (const param of node.params) markBindingNodes(param);
	}

	const mutated = new Set();
	const inLoop = new WeakSet();
	function rootBinding(node) {
		let value = unwrapValue(node);
		while (value?.type === 'MemberExpression' || value?.type === 'ChainExpression')
			value = unwrapValue(value.object ?? value.expression);
		return value?.type === 'Identifier'
			? resolveBinding(analysis.nodeScopes.get(value) ?? null, value.name)
			: null;
	}
	function markMutation(target) {
		const value = unwrapValue(target);
		if (!value) return;
		if (value.type === 'ArrayPattern') for (const item of value.elements) markMutation(item);
		else if (value.type === 'ObjectPattern')
			for (const prop of value.properties) markMutation(prop.argument ?? prop.value);
		else if (value.type === 'AssignmentPattern') markMutation(value.left);
		else if (value.type === 'RestElement') markMutation(value.argument);
		else {
			const binding = rootBinding(value);
			if (binding) mutated.add(binding);
		}
	}
	function scan(node, loop = false, parent = null, parentKey = null) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) scan(child, loop, parent, parentKey);
			return;
		}
		if (parent) parents.set(node, parent);
		if (node.type === 'Identifier') {
			names.add(node.name);
			const structural =
				bindingNodes.has(node) ||
				parent?.type?.startsWith('Import') ||
				(parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) ||
				(['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent?.type) &&
					parentKey === 'key' &&
					!parent.computed) ||
				(parent?.type === 'LabeledStatement' && parentKey === 'label') ||
				['BreakStatement', 'ContinueStatement', 'MetaProperty'].includes(parent?.type);
			if (!structural) {
				const binding = resolveBinding(analysis.nodeScopes.get(node) ?? null, node.name);
				if (binding) {
					referenced.add(binding);
					if (!reads.has(binding)) reads.set(binding, []);
					reads.get(binding).push(node);
				}
			}
		}

		// A template `@for` body runs once per row, and this analysis does not
		// model the row bindings, so its declarations keep plain evaluation.
		if (
			[
				'ForStatement',
				'ForInStatement',
				'ForOfStatement',
				'WhileStatement',
				'DoWhileStatement',
				'JSXForExpression',
			].includes(node.type)
		)
			loop = true;
		if (loop && node.type === 'VariableDeclarator') inLoop.add(node);
		if (node.type === 'ClassDeclaration' && node.id) {
			// A class binding stays in its temporal dead zone until the declaration
			// runs, so a cache input naming a later class would read it eagerly.
			const binding = resolveBinding(
				analysis.nodeScopes.get(node.id) ?? analysis.nodeScopes.get(node) ?? null,
				node.id.name,
			);
			if (binding) declarations.set(binding, node);
		}
		if (
			node.type === 'AssignmentExpression' ||
			node.type === 'UpdateExpression' ||
			(node.type === 'UnaryExpression' && node.operator === 'delete')
		) {
			markMutation(node.left ?? node.argument);
		}
		if (
			['ForInStatement', 'ForOfStatement'].includes(node.type) &&
			node.left?.type !== 'VariableDeclaration'
		)
			markMutation(node.left);
		if (node.type === 'CallExpression') {
			const member = unwrapValue(node.callee);
			const property = unwrapValue(member?.property);
			const receiver = unwrapValue(member?.object);
			const method = member?.computed
				? property?.type === 'Literal'
					? property.value
					: null
				: property?.name;
			// Preserve the conservative treatment of same-named local objects:
			// a shadowed Object/Reflect implementation can also mutate its target.
			if (
				receiver?.type === 'Identifier' &&
				((receiver.name === 'Object' &&
					['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf'].includes(method)) ||
					(receiver.name === 'Reflect' &&
						['set', 'deleteProperty', 'defineProperty', 'setPrototypeOf'].includes(method)))
			)
				markMutation(node.arguments[0]);
			if (member?.type === 'MemberExpression' && MUTATING_METHODS.has(method)) {
				const binding = rootBinding(member.object);
				if (binding) mutated.add(binding);
			}
		}
		for (const key in node)
			if (!AST_META_KEYS.has(key) && key !== 'typeAnnotation' && key !== 'returnType')
				scan(node[key], loop, node, key);
	}
	scan(ast);
	const mutationQueue = [...mutated];
	for (let index = 0; index < mutationQueue.length; index++) {
		for (const related of aliases.get(mutationQueue[index]) ?? []) {
			if (!mutated.has(related)) {
				mutated.add(related);
				mutationQueue.push(related);
			}
		}
	}
	const hookSummaries = new Map();
	// Nested functions count: a callback argument may run its hook synchronously
	// (`compute(() => useContext(Ctx))`), and caching that declaration would run
	// the hook only on cache misses.
	function executesHook(node, active = new Set(), root = true) {
		if (!node || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some((child) => executesHook(child, active, false));
		if (node.type === 'CallExpression') {
			const name = hookName(node, analysis.nodeScopes.get(node));
			if (/^use(?:[A-Z]|$)/.test(name ?? '')) return true;
			const callee = unwrapValue(node.callee);

			const binding = directCallBinding(node, analysis.nodeScopes.get(node));
			if (binding?.customHookImport) return true;
			const record = functions.get(binding);
			if (record && active.has(record)) return true;
			if (record) {
				if (!hookSummaries.has(record)) {
					active.add(record);
					hookSummaries.set(record, executesHook(record.node.body, active));
					active.delete(record);
				}
				if (hookSummaries.get(record)) return true;
			}
			if (isFunction(callee) && executesHook(callee.body, active)) return true;
		}
		for (const key in node)
			if (!AST_META_KEYS.has(key) && executesHook(node[key], active, false)) return true;
		return false;
	}
	function prohibited(node, root = true) {
		if (!node || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some((child) => prohibited(child, false));
		if (!root && isFunction(node)) return false;
		if (
			[
				'AwaitExpression',
				'YieldExpression',
				'AssignmentExpression',
				'UpdateExpression',
				'ThisExpression',
				'Super',
				'ImportExpression',
				'CallExpression',
				'NewExpression',
				'TaggedTemplateExpression',
				'SpreadElement',
			].includes(node.type) ||
			node.type?.startsWith('JSX')
		)
			return true;
		if (node.type === 'Identifier' && node.name === 'arguments') return true;
		for (const key in node)
			if (!AST_META_KEYS.has(key) && prohibited(node[key], false)) return true;
		return false;
	}
	function capturesLexicalReceiver(node, root = true) {
		if (!node || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some((child) => capturesLexicalReceiver(child, false));
		if (!root && ['FunctionExpression', 'FunctionDeclaration'].includes(node.type)) return false;
		if (['ThisExpression', 'Super', 'MetaProperty'].includes(node.type)) return true;
		for (const key in node)
			if (!AST_META_KEYS.has(key) && capturesLexicalReceiver(node[key], false)) return true;
		return false;
	}
	function createsIdentity(node) {
		const value = unwrapValue(node);
		if (!value) return false;
		if (
			[
				'ObjectExpression',
				'ArrayExpression',
				'FunctionExpression',
				'ArrowFunctionExpression',
				'CallExpression',
				'NewExpression',
				'TaggedTemplateExpression',
			].includes(value.type)
		)
			return true;
		if (value.type === 'ChainExpression') return createsIdentity(value.expression);
		if (value.type === 'ConditionalExpression')
			return createsIdentity(value.consequent) || createsIdentity(value.alternate);
		if (value.type === 'LogicalExpression')
			return createsIdentity(value.left) || createsIdentity(value.right);
		return false;
	}
	// A cache inherits an existing authored hook's render scope. Merely
	// producing JSX (or being named useX) never creates that ownership proof.
	function effectOwnerForRead(read) {
		let child = read;
		for (let node = parents.get(child); node; child = node, node = parents.get(node)) {
			if (node.type !== 'CallExpression') continue;
			const name = callNames.get(node);
			const config = DEPENDENCY_HOOKS.get(name);
			if (!config || ['useMemo', 'useCallback'].includes(name)) continue;
			if (node.arguments[config.callback] !== child && node.arguments[config.deps] !== child)
				continue;
			return owners.get(nearestFunctionScope(analysis.nodeScopes.get(node)));
		}
		return null;
	}
	const reflectiveOwners = new Map();
	function reflectiveOwner(record) {
		if (!reflectiveOwners.has(record))
			reflectiveOwners.set(record, hasInlineMemoDirectEval(record.node));
		return reflectiveOwners.get(record);
	}
	// A local custom hook can forward an input into an authored effect without
	// exposing that value during setup. Full compilation already supplies a
	// call-site boundary to direct useX calls. Plain modules deliberately do
	// not slot local custom calls, so only their own builtin effects qualify.
	const effectParameters = new Map();
	if (!shared.onlyImported)
		for (const record of analysis.functions) {
			if (
				!record.binding ||
				record.binding.reassigned ||
				!record.stableDefinition ||
				record.node.async ||
				record.node.generator ||
				reflectiveOwner(record) ||
				nearestFunctionScope(record.scope.parent)?.kind !== 'module'
			)
				continue;
			const indices = new Set();
			for (let index = 0; index < record.parameters.length; index++) {
				const binding = record.parameters[index];
				const uses = reads.get(binding) ?? [];
				if (
					binding &&
					!binding.reassigned &&
					!mutated.has(binding) &&
					uses.length &&
					uses.every((read) => effectOwnerForRead(read) === record)
				)
					indices.add(index);
			}
			if (indices.size) effectParameters.set(record.binding, indices);
		}
	function inputOwnerForRead(read) {
		const effectOwner = effectOwnerForRead(read);
		if (effectOwner) return effectOwner;
		let child = read;
		for (let node = parents.get(child); node; child = node, node = parents.get(node)) {
			if (node.type !== 'CallExpression') continue;
			if (
				node.optional ||
				node.callee?.type !== 'Identifier' ||
				!/^use[A-Z]/.test(node.callee.name)
			)
				return null;
			const indices = effectParameters.get(directCallBinding(node, analysis.nodeScopes.get(node)));
			if (!indices || !indices.has(node.arguments.indexOf(child)) || unwrapValue(child) !== read)
				return null;
			return owners.get(nearestFunctionScope(analysis.nodeScopes.get(node)));
		}
		return null;
	}
	function ownsReads(record, bindings) {
		if (record.node.async || record.node.generator || reflectiveOwner(record)) return false;
		// Nested callbacks and local JSX factories are value invocations. A
		// module function with its own authored slotted effect is already a hook
		// owner independently of how its name or returned values are spelled.
		if (nearestFunctionScope(record.scope.parent)?.kind !== 'module') return false;
		return bindings.every(({ binding }) =>
			(reads.get(binding) ?? []).every((read) => inputOwnerForRead(read) === record),
		);
	}
	const candidateDependencies = new Map();
	const candidates = new Map();
	for (const { decl, kind, bindings } of analysis.declarators) {
		const initial = unwrapValue(decl.init);
		if (
			!bindings.some(({ binding }) => referenced.has(binding)) ||
			kind !== 'const' ||
			!createsIdentity(initial) ||
			inLoop.has(decl) ||
			bindings.some(({ binding }) => binding.reassigned || mutated.has(binding))
		)
			continue;
		if (['Identifier', 'Literal', 'MemberExpression', 'ChainExpression'].includes(initial.type)) {
			if (
				initial.type !== 'ChainExpression' ||
				!['CallExpression', 'NewExpression'].includes(initial.expression?.type)
			)
				continue;
		}
		const owner = owners.get(nearestFunctionScope(analysis.nodeScopes.get(decl)));
		if (!owner || !ownsReads(owner, bindings) || hasInlineMemoDirectEval(initial)) continue;
		const callback = isFunction(initial);
		if (
			(!callback && prohibited(initial)) ||
			executesHook(initial) ||
			(initial.type === 'ArrowFunctionExpression' && capturesLexicalReceiver(initial))
		)
			continue;
		const dependencies = collectDependencies(
			initial,
			callback ? (analysis.functionScopes.get(initial) ?? null) : null,
			analysis,
		);
		if (
			dependencies.some(({ binding }) => {
				const enclosingFunction = owners.get(nearestFunctionScope(binding.scope));
				if (
					!callback &&
					enclosingFunction &&
					enclosingFunction.node.start >= initial.start &&
					enclosingFunction.node.end <= initial.end
				)
					return false;
				const declaration = declarations.get(binding);
				if (
					!callback &&
					declaration &&
					declaration.start >= initial.start &&
					declaration.end <= initial.end
				)
					return false;
				return (
					binding.reassigned ||
					mutated.has(binding) ||
					(declaration && declaration.start >= decl.start)
				);
			})
		)
			continue;
		markStableDependencyReads(dependencies);
		candidates.set(decl, callback ? 'useCallback' : 'useMemo');
		candidateDependencies.set(decl, dependencies);
	}
	return { candidates, names, hookCalls, omittedDependencies, candidateDependencies };
}
