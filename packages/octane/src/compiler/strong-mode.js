import { builders as b } from '@tsrx/core';
import {
	analyzeStrongHookBindings,
	analyzeStrongHookPolicies,
	collectReassignedBindings,
} from './hook-deps.js';
import { LAYOUT_SNAPSHOT_HOOKS, REF_HOOKS } from './hook-names.js';
import { isDirectSignalHandleExpression } from './native-attribute-reads.js';
import { createRendererRegionResolver } from './renderer-boundaries.js';
import { analyzeStrongHTML } from './strong-html.js';
import { analyzeStrongDOM, classifyDomWrite } from './strong-dom.js';
import { analyzeNativeChangeDiagnostics } from './native-change-diagnostics.js';
import { createStrongTemplatePolicy } from './strong-template-policy.js';
import { createStrongEffectPolicy, STRONG_EFFECT_RESOURCE_LEAK } from './strong-effects.js';
import { analyzeStrongWorkerNotes } from './strong-worker.js';
import { moveToWorker } from './strong-worker-move.js';
import {
	STRONG_IMPURE_UPDATER,
	createStrongStatePolicy,
	SNAPSHOT_MUTATION_MESSAGE,
	STRONG_SNAPSHOT_MUTATION,
} from './strong-state.js';
import { analyzeStrongStateUsage } from './strong-state-usage.js';
import { analyzeStrongExternalStore } from './strong-external-store.js';
import {
	analyzeStrongReact,
	STRONG_REACT_HOOK_ORDER,
	STRONG_WRONG_RENDERER_HOOK,
} from './strong-react.js';
import { createStrongRenderPolicy } from './strong-render-policy.js';
import {
	collectLazyRefIdioms,
	lazyRefSuggestion,
	layoutSnapshotEdits,
	hookImportEditor,
	readsLayout,
} from './strong-fixes.js';
import { strongDocsUrl } from './docs-url.js';

export {
	STRONG_EFFECT_DATA_FETCH,
	STRONG_EFFECT_HIDDEN_DEPENDENCY,
	STRONG_EFFECT_RESOURCE_LEAK,
} from './strong-effects.js';
export { STRONG_REACT_HOOK_ORDER, STRONG_WRONG_RENDERER_HOOK };

const LINKED_STATE_EXAMPLE =
	'For an editable title, useLinkedState(item.id, () => item.title) keeps edits for the same id and resets to the new title when the id changes.';
const STATE_HOOKS = new Set(['useState', 'useReducer', 'useLinkedState']);
const EFFECT_HOOKS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
const SIGNAL_MODULES = new Set([
	'octane/signals',
	'octane/signals/client',
	'octane/signals/server',
	'octane/signals/core',
]);
const DOCUMENT_ELEMENT_PROPERTIES = new Set(['body', 'documentElement', 'head']);
const DOCUMENT_QUERY_METHODS = new Set(['getElementById', 'querySelector']);
const DOCUMENT_WRITE_PROPERTIES = new Set(['title', 'cookie']);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'any', 'race']);
const ARRAY_MUTATORS = new Set([
	'copyWithin',
	'fill',
	'pop',
	'push',
	'reverse',
	'shift',
	'sort',
	'splice',
	'unshift',
]);
const LOCAL_VALUE_HOOKS = new Set([
	...STATE_HOOKS,
	'useMemo',
	'useCallback',
	'useRef',
	'useLazyRef',
	'useInitialValue',
	'useId',
	'useEffectEvent',
	'useDebouncedValue',
	'useDeferredValue',
	'useTransition',
	'useSyncExternalStore',
	...LAYOUT_SNAPSHOT_HOOKS,
	'useActionState',
	'useFormState',
	'useFormStatus',
	'useOptimistic',
]);
const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
]);
const TRANSPARENT_EXPRESSIONS = new Set([
	'ChainExpression',
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSInstantiationExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
]);
const UNDEFINED_VALUE = 1;
const NULL_VALUE = 2;
const NULLISH_VALUE = UNDEFINED_VALUE | NULL_VALUE;
const FALSY_VALUE = 4;
const TRUTHY_VALUE = 8;
const UNKNOWN_VALUE = NULLISH_VALUE | FALSY_VALUE | TRUTHY_VALUE;
// Ways a statement can finish before its first guaranteed await: by throwing, by
// return/break/continue, or by completing normally.
const SYNC_THROW = 1;
const SYNC_EXIT = 2;
const SYNC_NORMAL = 4;
const SYNC_ANY = SYNC_THROW | SYNC_EXIT | SYNC_NORMAL;
const UNKNOWN_PRIMITIVE = Symbol('unknown primitive');
const NO_RETURN_VALUE = Symbol('no return value');
const NORMAL_COMPLETIONS = new Set(['normal']);
const OTHER_BINDING = { kind: 'other' };
const SNAPSHOT_BINDING = { kind: 'snapshot' };
const STATE_GETTER_BINDING = { kind: 'getter' };
const PROP_BINDING = { kind: 'prop' };
const DIRECT_PROP_BINDING = { kind: 'prop', direct: true };
const HELPER_PROP_BINDING = { kind: 'prop-ref' };
const COLLECTION_MUTATORS = new Map([
	['Map', new Set(['set', 'delete', 'clear'])],
	['Set', new Set(['add', 'delete', 'clear'])],
]);
const TARGET_MUTATORS = new Map([
	['Object', new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf'])],
	['Reflect', new Set(['set', 'deleteProperty', 'defineProperty', 'setPrototypeOf'])],
]);
const TRANSITION_START_BINDING = { kind: 'transition-start' };
const TRANSITION_TUPLE_BINDING = { kind: 'transition-tuple' };
const UNDEFINED_BINDING = { kind: 'constant', value: UNDEFINED_VALUE, primitive: undefined };
const GLOBAL_OBJECT_BINDING = { kind: 'global-object' };
const FETCH_BINDING = { kind: 'fetch' };
// `handle$.set(value)` writes a signal. It follows the state setter rules, but
// belongs to no state tuple.
const SIGNAL_SETTER_BINDING = { kind: 'setter', state: null, signal: true };
// Array callbacks receive (item, index, array) or (accumulator, item, index, array).
const DEFINED_ARGUMENT = {
	kind: 'constant',
	value: TRUTHY_VALUE,
	primitive: UNKNOWN_PRIMITIVE,
};
const ARRAY_CALLBACK_ARGUMENTS = [OTHER_BINDING, OTHER_BINDING, OTHER_BINDING, OTHER_BINDING];
// Promise supplies both functions, so defaults for resolve and reject never run.
const PROMISE_RESOLVER = { kind: 'constant', value: TRUTHY_VALUE, primitive: UNKNOWN_PRIMITIVE };
const EXECUTOR_ARGUMENTS = [PROMISE_RESOLVER, PROMISE_RESOLVER];
const AMBIENT_GLOBAL_BINDINGS = new Map(
	[
		'window',
		'document',
		'localStorage',
		'sessionStorage',
		'navigator',
		'location',
		'matchMedia',
	].map((name) => [name, { kind: 'ambient', name }]),
);
// Reading a standard language builtin is permitted here. Its calls still
// follow the separate clock/randomness rules; this is not a purity whitelist.
const LANGUAGE_GLOBALS = new Set([
	'undefined',
	'NaN',
	'Infinity',
	'globalThis',
	'Object',
	'Function',
	'Boolean',
	'Symbol',
	'Error',
	'AggregateError',
	'EvalError',
	'RangeError',
	'ReferenceError',
	'SyntaxError',
	'TypeError',
	'URIError',
	'Number',
	'BigInt',
	'Math',
	'Date',
	'String',
	'RegExp',
	'Array',
	'Int8Array',
	'Uint8Array',
	'Uint8ClampedArray',
	'Int16Array',
	'Uint16Array',
	'Int32Array',
	'Uint32Array',
	'BigInt64Array',
	'BigUint64Array',
	'Float16Array',
	'Float32Array',
	'Float64Array',
	'Map',
	'Set',
	'WeakMap',
	'WeakSet',
	'ArrayBuffer',
	'SharedArrayBuffer',
	'DataView',
	'Atomics',
	'JSON',
	'Promise',
	'Reflect',
	'Proxy',
	'WeakRef',
	'FinalizationRegistry',
	'Intl',
	'Iterator',
	'AsyncIterator',
	'DisposableStack',
	'AsyncDisposableStack',
	'isFinite',
	'isNaN',
	'parseFloat',
	'parseInt',
	'decodeURI',
	'decodeURIComponent',
	'encodeURI',
	'encodeURIComponent',
	'escape',
	'unescape',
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
]);

export const STRONG_RENDER_STATE_UPDATE = 'OCTANE_STRONG_RENDER_STATE_UPDATE';
export const STRONG_RENDER_STATE_GETTER_CALL = 'OCTANE_STRONG_RENDER_STATE_GETTER_CALL';
export const STRONG_RENDER_MODULE_STATE_READ = 'OCTANE_STRONG_RENDER_MODULE_STATE_READ';
export const STRONG_RENDER_MODULE_STATE_WRITE = 'OCTANE_STRONG_RENDER_MODULE_STATE_WRITE';
export const STRONG_RENDER_AMBIENT_READ = 'OCTANE_STRONG_RENDER_AMBIENT_READ';
export const STRONG_EFFECT_STATE_UPDATE = 'OCTANE_STRONG_EFFECT_STATE_UPDATE';
export const STRONG_REF_STATE_UPDATE = 'OCTANE_STRONG_REF_STATE_UPDATE';
export const STRONG_FLUSH_SYNC = 'OCTANE_STRONG_FLUSH_SYNC';
export const STRONG_RENDER_REF_WRITE = 'OCTANE_STRONG_RENDER_REF_WRITE';
export const STRONG_RENDER_REF_READ = 'OCTANE_STRONG_RENDER_REF_READ';
export const STRONG_RENDER_SNAPSHOT_MUTATION = 'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION';
export const STRONG_RENDER_PROP_MUTATION = 'OCTANE_STRONG_RENDER_PROP_MUTATION';
export const STRONG_RETAINED_ROW_MUTATION = 'OCTANE_STRONG_RETAINED_ROW_MUTATION';
export const STRONG_RENDER_IMPURE_CALL = 'OCTANE_STRONG_RENDER_IMPURE_CALL';
export const STRONG_RENDER_EFFECT_EVENT_CALL = 'OCTANE_STRONG_RENDER_EFFECT_EVENT_CALL';
export const STRONG_EFFECT_EVENT_DEPENDENCY = 'OCTANE_STRONG_EFFECT_EVENT_DEPENDENCY';
export const STRONG_EFFECT_CHAIN = 'OCTANE_STRONG_EFFECT_CHAIN';
export const STRONG_LAYOUT_SNAPSHOT_ASYNC = 'OCTANE_STRONG_LAYOUT_SNAPSHOT_ASYNC';
export const STRONG_UNLINKED_PROP_STATE = 'OCTANE_STRONG_UNLINKED_PROP_STATE';
export const STRONG_DIRECTIVE_PLACEMENT = 'OCTANE_STRONG_DIRECTIVE_PLACEMENT';
export const STRONG_TSX_MODULE = 'OCTANE_STRONG_TSX_MODULE';
export const STRONG_HOOK_LOCALITY = 'OCTANE_STRONG_HOOK_LOCALITY';
export const STRONG_EVENT_HANDLER_LOCALITY = 'OCTANE_STRONG_EVENT_HANDLER_LOCALITY';
export const STRONG_NESTED_COMPONENT = 'OCTANE_STRONG_NESTED_COMPONENT';
export const STRONG_TRY_JSX = 'OCTANE_STRONG_TRY_JSX';
export const STRONG_DERIVED_WRITE = 'OCTANE_STRONG_DERIVED_WRITE';
// What an importer hears about the body of an export it calls, and about a
// function that call returned, where the rules depend on when the importer runs it.
const CALLED_CODES = new Set([STRONG_RENDER_IMPURE_CALL, STRONG_RENDER_AMBIENT_READ]);
const RETURNED_CODES = new Set([
	...CALLED_CODES,
	STRONG_RENDER_STATE_UPDATE,
	STRONG_RENDER_STATE_GETTER_CALL,
	STRONG_RENDER_EFFECT_EVENT_CALL,
	STRONG_RENDER_MODULE_STATE_READ,
	STRONG_RENDER_MODULE_STATE_WRITE,
	STRONG_RENDER_REF_READ,
	STRONG_RENDER_REF_WRITE,
	STRONG_RENDER_SNAPSHOT_MUTATION,
	STRONG_RENDER_PROP_MUTATION,
	'OCTANE_STRONG_RENDER_SIDE_EFFECT',
	'OCTANE_STRONG_RENDER_LOCALE_FORMAT',
	STRONG_SNAPSHOT_MUTATION,
	STRONG_IMPURE_UPDATER,
	STRONG_EFFECT_STATE_UPDATE,
	STRONG_REF_STATE_UPDATE,
	STRONG_FLUSH_SYNC,
	STRONG_DERIVED_WRITE,
	STRONG_EFFECT_RESOURCE_LEAK,
]);
const LEAK_CODES = new Set([STRONG_EFFECT_RESOURCE_LEAK]);
const CLEANUP_CODES = new Set([STRONG_EFFECT_RESOURCE_LEAK, STRONG_FLUSH_SYNC]);
const NO_CODES = new Set();
const NO_FINDINGS = [];
export const STRONG_LOCAL_REASSIGNMENT = 'OCTANE_STRONG_LOCAL_REASSIGNMENT';

function primitiveValueMask(value) {
	return value === undefined
		? UNDEFINED_VALUE
		: value === null
			? NULL_VALUE
			: value
				? TRUTHY_VALUE
				: FALSY_VALUE;
}

function unwrap(node) {
	let value = node;
	while (value && TRANSPARENT_EXPRESSIONS.has(value.type)) value = value.expression;
	return value;
}

function optionalChainCanSkip(node, present) {
	let current = node;
	while (current != null) {
		// Grouping ends a chain before an outer call or property access evaluates.
		if (current.type === 'ChainExpression') return false;
		if (TRANSPARENT_EXPRESSIONS.has(current.type)) {
			current = current.expression;
			continue;
		}
		if (current.type !== 'CallExpression' && current.type !== 'MemberExpression') return false;
		const target = current.type === 'CallExpression' ? current.callee : current.object;
		if (current.optional === true && !present?.(target)) return true;
		current = target;
	}
	return false;
}

function addPatternNames(pattern, bindings, value, overwrite = true) {
	if (pattern == null) return;
	switch (pattern.type) {
		case 'Identifier':
			if (overwrite || !bindings.has(pattern.name)) bindings.set(pattern.name, value);
			break;
		case 'RestElement':
			addPatternNames(pattern.argument, bindings, value, overwrite);
			break;
		case 'AssignmentPattern':
			addPatternNames(pattern.left, bindings, value, overwrite);
			break;
		case 'TSParameterProperty':
			addPatternNames(pattern.parameter, bindings, value, overwrite);
			break;
		case 'ArrayPattern':
			for (const element of pattern.elements ?? [])
				addPatternNames(element, bindings, value, overwrite);
			break;
		case 'ObjectPattern':
			for (const property of pattern.properties ?? []) {
				addPatternNames(property.argument ?? property.value, bindings, value, overwrite);
			}
	}
}

// Whether a declaration, parameter, import, namespace or catch binding anywhere
// in the tree binds `name`.
function bindsName(root, name) {
	const bindings = new Map();
	(function collect(node) {
		if (Array.isArray(node)) {
			for (const child of node) collect(child);
			return;
		}
		if (node === null || typeof node !== 'object' || typeof node.type !== 'string') return;
		switch (node.type) {
			case 'VariableDeclarator':
				addPatternNames(node.id, bindings, true);
				break;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				addPatternNames(node.id, bindings, true);
				for (const parameter of node.params ?? []) addPatternNames(parameter, bindings, true);
				break;
			case 'ClassDeclaration':
			case 'ClassExpression':
			case 'TSEnumDeclaration':
			case 'TSModuleDeclaration':
			case 'TSImportEqualsDeclaration':
				addPatternNames(node.id, bindings, true);
				break;
			case 'ImportSpecifier':
			case 'ImportDefaultSpecifier':
			case 'ImportNamespaceSpecifier':
				addPatternNames(node.local, bindings, true);
				break;
			case 'CatchClause':
				addPatternNames(node.param, bindings, true);
				break;
		}
		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) collect(node[key]);
		}
	})(root);
	return bindings.has(name);
}

// A part of a state value keeps its state identity and stale tag.
function childSnapshot(value) {
	if (!value.state) return SNAPSHOT_BINDING;
	return value.stale === true
		? { kind: 'snapshot', state: value.state, stale: true }
		: { kind: 'snapshot', state: value.state };
}

function bindSnapshotPattern(pattern, value, bind, property = null) {
	if (pattern?.type === 'Identifier') {
		bind(pattern, value);
	} else if (pattern?.type === 'ObjectPattern') {
		for (const entry of pattern.properties ?? []) {
			if (entry.type === 'Property') {
				bindSnapshotPattern(
					entry.value,
					property?.(value, entry) ?? childSnapshot(value),
					bind,
					property,
				);
			}
		}
	} else if (pattern?.type === 'ArrayPattern') {
		for (const element of pattern.elements ?? []) {
			bindSnapshotPattern(element, childSnapshot(value), bind, property);
		}
	}
	// Rest copies and default expressions can produce new mutable values.
}

function declarationOf(statement) {
	return statement?.type === 'ExportNamedDeclaration' ||
		statement?.type === 'ExportDefaultDeclaration'
		? statement.declaration
		: statement;
}

function nearestFunctionScope(scope) {
	let current = scope;
	while (current?.parent && current.kind !== 'function' && current.kind !== 'retained-row') {
		current = current.parent;
	}
	return current;
}

function declarationScope(scope, kind) {
	return kind === 'var' ? nearestFunctionScope(scope) : scope;
}

class BindingMap extends Map {
	constructor(clock) {
		super();
		this.clock = clock;
		this.revision = 0;
	}

	set(name, value) {
		if (!super.has(name) || super.get(name) !== value) this.revision = ++this.clock.value;
		return super.set(name, value);
	}

	delete(name) {
		const deleted = super.delete(name);
		if (deleted) this.revision = ++this.clock.value;
		return deleted;
	}

	clear() {
		if (this.size !== 0) this.revision = ++this.clock.value;
		super.clear();
	}
}

function scopeRevision(scope) {
	let revision = 0;
	for (let current = scope; current; current = current.parent) {
		revision = Math.max(revision, current.bindings.revision);
	}
	return revision;
}

function predeclareStatements(statements, scope) {
	for (const original of statements ?? []) {
		const node = declarationOf(original);
		if (node?.type === 'ImportDeclaration') {
			const request = node.source?.value;
			const octane =
				(request === 'octane' || request === 'octane/server') && node.importKind !== 'type';
			const signals = SIGNAL_MODULES.has(request) && node.importKind !== 'type';
			for (const specifier of node.specifiers ?? []) {
				if (!specifier.local?.name || specifier.importKind === 'type') continue;
				if (octane && specifier.type === 'ImportNamespaceSpecifier') {
					scope.bindings.set(specifier.local.name, { kind: 'namespace' });
				} else if (octane && specifier.type === 'ImportSpecifier') {
					const hook = specifier.imported?.name ?? specifier.imported?.value;
					scope.bindings.set(specifier.local.name, { kind: 'hook', hook });
				} else if (signals && specifier.type === 'ImportNamespaceSpecifier') {
					scope.bindings.set(specifier.local.name, { kind: 'signal-namespace' });
				} else if (signals && specifier.type === 'ImportSpecifier') {
					const factory = specifier.imported?.name ?? specifier.imported?.value;
					if (factory === 'derived$' || factory === 'signal$') {
						scope.bindings.set(specifier.local.name, { kind: 'signal-factory', factory });
					} else {
						scope.bindings.set(specifier.local.name, { kind: 'other' });
					}
				} else {
					const imported =
						specifier.type === 'ImportSpecifier'
							? (specifier.imported?.name ?? specifier.imported?.value)
							: specifier.type === 'ImportNamespaceSpecifier'
								? '*'
								: 'default';
					scope.bindings.set(specifier.local.name, { kind: 'other', request, imported });
				}
			}
		} else if (node?.type === 'VariableDeclaration') {
			const target = declarationScope(scope, node.kind);
			const mutable = (node.kind === 'let' || node.kind === 'var') && node.declare !== true;
			if (mutable && target.mutableNames === undefined) target.mutableNames = new Map();
			for (const declaration of node.declarations ?? []) {
				addPatternNames(declaration.id, target.bindings, OTHER_BINDING, node.kind !== 'var');
				if (mutable) addPatternNames(declaration.id, target.mutableNames, true);
			}
		} else if (node?.type === 'FunctionDeclaration' && node.id?.name) {
			scope.bindings.set(node.id.name, { kind: 'callback', node, scope });
		} else if (node?.type === 'ClassDeclaration' && node.id?.name) {
			scope.bindings.set(node.id.name, { kind: 'other' });
		}
	}
}

function createScope(
	parent,
	kind,
	statements = [],
	params = [],
	isReassigned = parent?.isReassigned,
) {
	const scope = {
		parent,
		kind,
		bindings: new BindingMap(parent?.bindings.clock ?? { value: 0 }),
		isReassigned,
		hookNames: parent?.hookNames,
	};
	for (const param of params) addPatternNames(param, scope.bindings, { kind: 'other' });
	predeclareStatements(statements, scope);
	return scope;
}

function resolve(scope, name) {
	for (let current = scope; current; current = current.parent) {
		if (!current.bindings.has(name)) continue;
		const binding = current.bindings.get(name);
		// Function declarations are writable, unlike const callback aliases.
		// The source-binding proof is shared by every lexical activation.
		if (
			binding?.kind === 'callback' &&
			binding.node.type === 'FunctionDeclaration' &&
			current.isReassigned?.(binding.node.id)
		) {
			return OTHER_BINDING;
		}
		return binding;
	}
	return null;
}

function resolveScope(scope, name) {
	for (let current = scope; current; current = current.parent) {
		if (current.bindings.has(name)) return current;
	}
	return null;
}

function importedHook(callee, scope) {
	if (scope.hookNames !== undefined) return scope.hookNames.get(callee) ?? null;
	const value = unwrap(callee);
	if (value?.type === 'Identifier') {
		const binding = resolve(scope, value.name);
		return binding?.kind === 'hook' ? binding.hook : null;
	}
	// An imported namespace is never nullish. Optional access to its known
	// hooks has the same execution phase as ordinary namespace access.
	if (value?.type !== 'MemberExpression') return null;
	const object = unwrap(value.object);
	if (object?.type !== 'Identifier' || resolve(scope, object.name)?.kind !== 'namespace') {
		return null;
	}
	if (!value.computed) {
		return value.property?.type === 'Identifier' ? value.property.name : null;
	}
	const property = unwrap(value.property);
	return property?.type === 'Literal' ? property.value : null;
}

function currentRef(member, scope) {
	const value = unwrap(member);
	if (value?.type !== 'MemberExpression' || value.optional === true) return false;
	const object = unwrap(value.object);
	if (object?.type !== 'Identifier' || resolve(scope, object.name)?.kind !== 'ref') return false;
	if (!value.computed) {
		return value.property?.type === 'Identifier' && value.property.name === 'current';
	}
	const property = unwrap(value.property);
	return property?.type === 'Literal' && property.value === 'current';
}

function sourcePosition(node, boundary) {
	const offset = boundary === 'end' ? (node?.end ?? node?.start ?? 0) : (node?.start ?? 0);
	const position = boundary === 'end' ? (node?.loc?.end ?? node?.loc?.start) : node?.loc?.start;
	return {
		offset,
		line: position?.line ?? 1,
		column: position?.column ?? 0,
	};
}

function diagnostic(code, filename, node, message, suggestions = []) {
	return {
		code,
		severity: 'error',
		filename,
		start: sourcePosition(node, 'start'),
		end: sourcePosition(node, 'end'),
		message,
		suggestions,
	};
}

/**
 * Does the module's directive prologue contain `"use strong"`? A directive
 * anywhere else does not enable Strong mode; compilation reports it as
 * misplaced instead.
 *
 * @param {any} ast
 * @returns {boolean}
 */
export function declaresStrongMode(ast) {
	for (const statement of ast?.body ?? []) {
		if (statement.type !== 'ExpressionStatement' || typeof statement.directive !== 'string') {
			return false;
		}
		if (statement.directive === 'use strong') return true;
	}
	return false;
}

function strongDirectives(ast, source) {
	const enabled = declaresStrongMode(ast);
	let misplaced = null;
	let prologue = true;
	for (const statement of ast?.body ?? []) {
		if (
			prologue &&
			statement.type === 'ExpressionStatement' &&
			typeof statement.directive === 'string'
		) {
			continue;
		}
		prologue = false;
		if (misplaced === null && isStrongDirectiveStatement(statement)) {
			misplaced = statement.expression;
		}
	}
	let nested = null;
	const first = source.indexOf('use strong');
	if (
		misplaced === null &&
		first !== -1 &&
		(!enabled || source.indexOf('use strong', first + 1) !== -1)
	) {
		for (const statement of ast?.body ?? []) {
			if (isStrongDirectiveStatement(statement)) continue;
			nested = nestedStrongDirective(statement);
			if (nested !== null) break;
		}
	}
	return { enabled, misplaced: misplaced ?? nested, nested: nested !== null };
}

function isStrongDirectiveStatement(statement) {
	return (
		statement.type === 'ExpressionStatement' &&
		statement.expression?.value === 'use strong' &&
		(statement.expression.raw === '"use strong"' || statement.expression.raw === "'use strong'")
	);
}

// Strong applies per module. A function-body directive would otherwise be ignored
// and leave the whole module in compat mode with no diagnostic.
function nestedStrongDirective(node) {
	if (node === null || typeof node !== 'object') return null;
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = nestedStrongDirective(child);
			if (found !== null) return found;
		}
		return null;
	}
	if (isStrongDirectiveStatement(node)) return node.expression;
	for (const key in node) {
		if (SKIP_KEYS.has(key) || key.startsWith('_octane')) continue;
		const found = nestedStrongDirective(node[key]);
		if (found !== null) return found;
	}
	return null;
}

// Template arms create their own hook lifetimes. A value used only by one arm
// can be declared there; a value used by siblings belongs to their parent.
// Keep this source-level check separate from the phase analysis above: it never
// annotates the parser tree or changes the code emitted for a valid module.
function strongLocalityDiagnostics(ast, source, filename, isReassigned, hookNames) {
	const diagnostics = [];
	const values = [];
	const effects = [];
	const handlers = [];
	const effectByCall = new WeakMap();
	const valueByCall = new WeakMap();
	const hostAttributes = new WeakSet();
	const componentHandlers = new WeakSet();
	const moduleScope = createScope(null, 'module', ast.body ?? []);
	moduleScope.hookNames = hookNames;
	const mayHaveHoistedVars = source.includes('var');
	let activeHandler = null;
	let activeDerivedValue = null;

	function predeclareNestedVars(node, functionScope, root = true) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) predeclareNestedVars(child, functionScope, false);
			return;
		}
		if (
			FUNCTION_TYPES.has(node.type) ||
			(!root && node.type === 'JSXCodeBlock') ||
			node.type === 'JSXIfExpression' ||
			node.type === 'JSXForExpression' ||
			node.type === 'JSXSwitchExpression' ||
			node.type === 'JSXTryExpression' ||
			node.type === 'ClassDeclaration' ||
			node.type === 'ClassExpression' ||
			node.type === 'StaticBlock' ||
			(node.type?.startsWith('TS') && !TRANSPARENT_EXPRESSIONS.has(node.type))
		)
			return;
		if (node.type === 'VariableDeclaration' && node.kind === 'var') {
			for (const declaration of node.declarations ?? []) {
				addPatternNames(declaration.id, functionScope.bindings, OTHER_BINDING, false);
			}
		}
		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) {
				predeclareNestedVars(node[key], functionScope, false);
			}
		}
	}

	function templateArm(node, parent, label, sameLifetime = false) {
		return { node, parent, label, sameLifetime };
	}

	function register(statements, scope, region) {
		if (region === null) return;
		for (const statement of statements ?? []) {
			const node = declarationOf(statement);
			if (node?.type === 'FunctionDeclaration' && node.id?.name) {
				const handler = { kind: 'locality-handler', node, region, uses: [] };
				scope.bindings.set(node.id.name, handler);
				handlers.push(handler);
			} else if (node?.type === 'VariableDeclaration' && node.kind === 'const') {
				for (const declaration of node.declarations ?? []) {
					const init = unwrap(declaration.init);
					const hook = init?.type === 'CallExpression' ? importedHook(init.callee, scope) : null;
					if (hook !== null && LOCAL_VALUE_HOOKS.has(hook)) {
						const value = {
							kind: 'locality-value',
							node: init,
							hook,
							region,
							uses: [],
							dependencies: new Set(),
							helpers: new Set(),
						};
						valueByCall.set(init, value);
						addPatternNames(declaration.id, scope.bindings, value);
						values.push(value);
					} else if (declaration.id?.type === 'Identifier' && FUNCTION_TYPES.has(init?.type)) {
						const handler = { kind: 'locality-handler', node: declaration, region, uses: [] };
						scope.bindings.set(declaration.id.name, handler);
						handlers.push(handler);
					}
				}
			} else if (node?.type === 'ExpressionStatement') {
				const call = unwrap(node.expression);
				if (call?.type !== 'CallExpression') continue;
				const hook = importedHook(call.callee, scope);
				if (!EFFECT_HOOKS.has(hook)) continue;
				const effect = { node: call, hook, region, dependencies: new Set(), helpers: new Set() };
				effectByCall.set(call, effect);
				effects.push(effect);
			}
		}
	}

	function block(body, parentScope, region, effect = null, template = false, event = null) {
		const scope = createScope(parentScope, template ? 'function' : 'block', body?.body ?? []);
		if (template && mayHaveHoistedVars) predeclareNestedVars(body, scope);
		register(body?.body, scope, region);
		for (const statement of body?.body ?? []) walk(statement, scope, region, effect, event);
		if (body?.render) walk(body.render, scope, region, effect, event);
	}

	function arm(body, scope, parent, directive, label) {
		if (body == null) return;
		if (body.type === 'BlockStatement' || body.type === 'JSXCodeBlock') {
			block(body, scope, templateArm(directive, parent, label), null, true);
		} else {
			walk(body, scope, parent);
		}
	}

	function conditionalArms(node, scope, region, effect) {
		walk(node.test, scope, region, effect);
		arm(node.consequent, scope, region, node, '@if arm');
		if (node.alternate?.type === 'IfStatement') {
			conditionalArms(node.alternate, scope, region, effect);
		} else {
			arm(node.alternate, scope, region, node, '@else arm');
		}
	}

	function useBinding(name, scope, region, effect, event) {
		const binding = resolve(scope, name);
		if (binding?.kind === 'locality-value') {
			if (effect !== null) {
				effect.dependencies.add(binding);
			} else if (activeDerivedValue !== null && activeDerivedValue !== binding) {
				activeDerivedValue.dependencies.add(binding);
			} else {
				binding.uses.push(activeHandler ? { viaHandler: activeHandler } : region);
			}
		} else if (binding?.kind === 'locality-handler') {
			if (activeDerivedValue !== null && effect === null) {
				binding.uses.push({ region, viaHandler: activeHandler, viaDerived: activeDerivedValue });
				activeDerivedValue.helpers.add(binding);
			} else {
				binding.uses.push({ region, event, viaHandler: activeHandler, effect });
				if (effect !== null) effect.helpers.add(binding);
			}
		}
	}

	function ownsTemplate(body, name) {
		body = unwrap(body);
		if (body?.type === 'JSXCodeBlock') return true;
		if (!/^[A-Z]/.test(name ?? '')) return false;
		if (body?.type === 'JSXElement' || body?.type === 'JSXFragment') return true;
		return (
			body?.type === 'BlockStatement' &&
			(body.body ?? []).some((statement) => {
				const argument = statement.type === 'ReturnStatement' ? unwrap(statement.argument) : null;
				return argument?.type === 'JSXElement' || argument?.type === 'JSXFragment';
			})
		);
	}

	function walkPatternExpressions(pattern, scope, region, effect) {
		if (pattern == null) return;
		switch (pattern.type) {
			case 'AssignmentPattern':
				walkPatternExpressions(pattern.left, scope, region, effect);
				walk(pattern.right, scope, region, effect);
				return;
			case 'ArrayPattern':
				for (const element of pattern.elements ?? []) {
					walkPatternExpressions(element, scope, region, effect);
				}
				return;
			case 'ObjectPattern':
				for (const property of pattern.properties ?? []) {
					if (property.type === 'Property') {
						if (property.computed) walk(property.key, scope, region, effect);
						walkPatternExpressions(property.value, scope, region, effect);
					} else walkPatternExpressions(property, scope, region, effect);
				}
				return;
			case 'RestElement':
				walkPatternExpressions(pattern.argument, scope, region, effect);
				return;
			case 'TSParameterProperty':
				walkPatternExpressions(pattern.parameter, scope, region, effect);
				return;
		}
	}

	function walk(node, scope, region, effect = null, event = null) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child, scope, region, effect, event);
			return;
		}
		if (TRANSPARENT_EXPRESSIONS.has(node.type)) {
			walk(node.expression, scope, region, effect, event);
			return;
		}
		if (node.type === 'TSEnumDeclaration') {
			for (const member of node.body?.members ?? node.members ?? []) {
				walk(member.initializer, scope, region, effect);
			}
			return;
		}
		if (node.type === 'TSModuleDeclaration') {
			walk(node.body, scope, region, effect);
			return;
		}
		if (node.type === 'TSModuleBlock') {
			const namespaceScope = createScope(scope, 'block', node.body ?? []);
			for (const statement of node.body ?? []) walk(statement, namespaceScope, region, effect);
			return;
		}
		if (node.type?.startsWith('TS')) return;
		switch (node.type) {
			case 'ImportDeclaration':
			case 'JSXIdentifier':
			case 'Literal':
				return;
			case 'Identifier': {
				useBinding(node.name, scope, region, effect, event);
				return;
			}
			case 'ExportNamedDeclaration':
			case 'ExportDefaultDeclaration':
				walk(node.declaration, scope, region, effect);
				return;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				const previousHandler = activeHandler;
				const declared =
					node.type === 'FunctionDeclaration' && node.id?.name
						? resolve(scope, node.id.name)
						: null;
				const ownTemplate = ownsTemplate(node.body, node.id?.name ?? activeHandler?.node.id?.name);
				if (ownTemplate) activeHandler = null;
				else if (declared?.kind === 'locality-handler') activeHandler = declared;
				try {
					const body = node.body;
					// A new component owns its own template; ordinary closures retain the
					// owner's region so inline event callbacks count as local uses.
					const owner =
						ownTemplate || region === null ? templateArm(node, null, 'component') : region;
					const statements =
						body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock' ? body.body : [];
					const functionScope = createScope(scope, 'function', statements, node.params ?? []);
					if (mayHaveHoistedVars) predeclareNestedVars(body, functionScope);
					if (node.id?.name) functionScope.bindings.set(node.id.name, OTHER_BINDING);
					if (ownTemplate || region === null) register(statements, functionScope, owner);
					const parameterScope = createScope(scope, 'function', [], node.params ?? []);
					for (const parameter of node.params ?? []) {
						walkPatternExpressions(parameter, parameterScope, region, effect);
					}
					if (body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock') {
						for (const statement of statements ?? [])
							walk(statement, functionScope, owner, effect, event);
						if (body.render) walk(body.render, functionScope, owner, effect, event);
					} else {
						walk(body, functionScope, owner, effect, event);
					}
					return;
				} finally {
					activeHandler = previousHandler;
				}
			}
			case 'BlockStatement':
				block(node, scope, region, effect, false, event);
				return;
			case 'JSXCodeBlock':
				block(node, scope, templateArm(node, region, '@{} block', true), effect, true, event);
				return;
			case 'CatchClause': {
				const catchScope = createScope(scope, 'block', [], [node.param]);
				walkPatternExpressions(node.param, catchScope, region, effect);
				walk(node.body, catchScope, region, effect);
				return;
			}
			case 'ForStatement': {
				const loopScope = createScope(
					scope,
					'block',
					node.init?.type === 'VariableDeclaration' ? [node.init] : [],
				);
				walk(node.init, loopScope, region, effect);
				walk(node.test, loopScope, region, effect);
				walk(node.update, loopScope, region, effect);
				walk(node.body, loopScope, region, effect);
				return;
			}
			case 'ForInStatement':
			case 'ForOfStatement': {
				walk(node.right, scope, region, effect);
				const loopScope = createScope(
					scope,
					'block',
					node.left?.type === 'VariableDeclaration' ? [node.left] : [],
				);
				walk(node.left, loopScope, region, effect);
				walk(node.body, loopScope, region, effect);
				return;
			}
			case 'SwitchStatement': {
				walk(node.discriminant, scope, region, effect);
				const statements = (node.cases ?? []).flatMap((branch) => branch.consequent ?? []);
				const switchScope = createScope(scope, 'block', statements);
				register(statements, switchScope, region);
				for (const branch of node.cases ?? []) {
					walk(branch.test, switchScope, region, effect);
					for (const statement of branch.consequent ?? []) {
						walk(statement, switchScope, region, effect);
					}
				}
				return;
			}
			case 'StaticBlock': {
				const staticScope = createScope(scope, 'block', node.body ?? []);
				register(node.body, staticScope, region);
				for (const statement of node.body ?? []) walk(statement, staticScope, region, effect);
				return;
			}
			case 'ClassDeclaration':
			case 'ClassExpression': {
				walk(node.superClass, scope, region, effect);
				const classScope = createScope(scope, 'block', [], node.id ? [node.id] : []);
				walk(node.body, classScope, region, effect);
				return;
			}
			case 'MethodDefinition':
			case 'PropertyDefinition':
			case 'AccessorProperty':
				if (node.computed) walk(node.key, scope, region, effect);
				walk(node.value, scope, region, effect);
				return;
			case 'LabeledStatement':
				walk(node.body, scope, region, effect);
				return;
			case 'BreakStatement':
			case 'ContinueStatement':
				return;
			case 'JSXIfExpression':
				conditionalArms(node, scope, region, effect);
				return;
			case 'JSXForExpression': {
				walk(node.right, scope, region, effect);
				const rowScope = createScope(scope, 'function', [node.left]);
				addPatternNames(node.index, rowScope.bindings, OTHER_BINDING);
				for (const declaration of node.left?.declarations ?? []) {
					walkPatternExpressions(declaration.id, rowScope, region, effect);
				}
				walkPatternExpressions(node.index, rowScope, region, effect);
				walk(node.key, rowScope, region, effect);
				arm(node.body, rowScope, region, node, '@for row');
				arm(node.empty, scope, region, node, '@empty arm');
				return;
			}
			case 'JSXSwitchExpression':
				walk(node.discriminant, scope, region, effect);
				for (const branch of node.cases ?? []) {
					walk(branch.test, scope, region, effect);
					const owner = templateArm(
						branch,
						region,
						branch.test == null ? '@default arm' : '@case arm',
					);
					const caseScope = createScope(scope, 'function', branch.consequent ?? []);
					if (mayHaveHoistedVars) predeclareNestedVars(branch.consequent, caseScope);
					register(branch.consequent, caseScope, owner);
					for (const statement of branch.consequent ?? []) walk(statement, caseScope, owner);
				}
				return;
			case 'JSXTryExpression':
				arm(node.block, scope, region, node, '@try arm');
				arm(node.pending, scope, region, node, '@pending arm');
				if (node.handler) {
					const catchScope = createScope(
						scope,
						'block',
						[],
						[node.handler.param, node.handler.resetParam],
					);
					arm(node.handler.body, catchScope, region, node, '@catch arm');
				}
				return;
			case 'VariableDeclaration':
				for (const declaration of node.declarations ?? []) {
					walkPatternExpressions(declaration.id, scope, region, effect);
					const previousHandler = activeHandler;
					const declared =
						declaration.id?.type === 'Identifier' ? resolve(scope, declaration.id.name) : null;
					if (declared?.kind === 'locality-handler' && declared.node === declaration) {
						activeHandler = declared;
					}
					try {
						walk(declaration.init, scope, region, effect);
					} finally {
						activeHandler = previousHandler;
					}
				}
				return;
			case 'Property':
				if (node.computed) walk(node.key, scope, region, effect);
				walk(node.value, scope, region, effect);
				return;
			case 'MemberExpression':
				walk(node.object, scope, region, effect);
				if (node.computed) walk(node.property, scope, region, effect);
				return;
			case 'JSXElement': {
				const name = node.openingElement?.name;
				if (name?.type === 'JSXIdentifier' && /^[a-z]/.test(name.name)) {
					for (const attribute of node.openingElement.attributes ?? []) {
						if (attribute.type === 'JSXAttribute') hostAttributes.add(attribute);
					}
				}
				walk(node.openingElement, scope, region, effect);
				walk(node.children, scope, region, effect);
				return;
			}
			case 'JSXOpeningElement': {
				let tag = node.name;
				const member = tag?.type === 'JSXMemberExpression';
				while (tag?.type === 'JSXMemberExpression') tag = tag.object;
				if (tag?.type === 'JSXIdentifier' && (member || /^[A-Z]/.test(tag.name))) {
					const binding = resolve(scope, tag.name);
					if (!member && binding?.kind === 'locality-handler') componentHandlers.add(binding);
					useBinding(tag.name, scope, region, effect, null);
				}
				walk(node.attributes, scope, region, effect);
				return;
			}
			case 'JSXAttribute': {
				const name = node.name?.name;
				const expression = unwrap(node.value?.expression);
				const attribute =
					hostAttributes.has(node) &&
					typeof name === 'string' &&
					/^on[A-Z]/.test(name) &&
					(expression?.type === 'Identifier' || FUNCTION_TYPES.has(expression?.type))
						? node
						: null;
				walk(node.value, scope, region, effect, attribute);
				return;
			}
			case 'CallExpression': {
				const localEffect = effectByCall.get(node) ?? effect;
				const previousDerived = activeDerivedValue;
				activeDerivedValue = valueByCall.get(node) ?? previousDerived;
				try {
					walk(node.callee, scope, region, localEffect, event);
					walk(node.arguments, scope, region, localEffect, event);
				} finally {
					activeDerivedValue = previousDerived;
				}
				return;
			}
			case 'MetaProperty':
				return;
		}
		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) {
				walk(node[key], scope, region, effect, event);
			}
		}
	}

	for (const statement of ast.body ?? []) walk(statement, moduleScope, null);

	function within(region, ancestor) {
		for (let current = region; current !== null; current = current.parent) {
			if (current === ancestor) return true;
		}
		return false;
	}

	// A hook, the callbacks that capture it, and effects that observe it must
	// agree on one owner. Grouping these dependencies once avoids repeatedly
	// recalculating every owner for a chain of effects.
	// Only referenced helpers constrain ownership. An unused closure can read
	// several hooks needed by separate blocks without sharing their lifetime.
	const consumedHandlers = new Set();
	const capturedHandlers = new Map();
	for (const handler of handlers) {
		if (componentHandlers.has(handler)) consumedHandlers.add(handler);
		for (const use of handler.uses) {
			if (use.viaHandler) {
				let captured = capturedHandlers.get(use.viaHandler);
				if (captured === undefined) capturedHandlers.set(use.viaHandler, (captured = []));
				captured.push(handler);
			} else {
				consumedHandlers.add(handler);
			}
		}
	}
	const reachable = [...consumedHandlers];
	for (let index = 0; index < reachable.length; index++) {
		for (const captured of capturedHandlers.get(reachable[index]) ?? []) {
			if (consumedHandlers.has(captured)) continue;
			consumedHandlers.add(captured);
			reachable.push(captured);
		}
	}
	const unusedCaptures = new Map();
	const nodes = [...values, ...effects, ...handlers];
	const edges = new Map(nodes.map((node) => [node, new Set()]));
	const directUses = new Map(nodes.map((node) => [node, []]));
	function connect(left, right) {
		if (left === right || !edges.has(left) || !edges.has(right)) return;
		edges.get(left).add(right);
		edges.get(right).add(left);
	}
	for (const value of values) {
		for (const use of value.uses) {
			if (use?.viaHandler) {
				if (consumedHandlers.has(use.viaHandler)) {
					connect(value, use.viaHandler);
				} else {
					let unused = unusedCaptures.get(value);
					if (unused === undefined) unusedCaptures.set(value, (unused = new Set()));
					unused.add(use.viaHandler);
				}
			} else directUses.get(value).push(use?.region ?? use);
		}
		for (const dependency of value.dependencies) connect(value, dependency);
		for (const helper of value.helpers) connect(value, helper);
	}
	for (const effect of effects) {
		for (const dependency of effect.dependencies) connect(effect, dependency);
		for (const helper of effect.helpers) connect(effect, helper);
		// An effect already declared in a nested block uses its dependencies
		// there. A parent effect can instead move with its dependencies.
		if (effect.region?.sameLifetime) directUses.get(effect).push(effect.region);
	}
	for (const handler of handlers) {
		for (const use of handler.uses) {
			if (use.viaHandler) {
				if (consumedHandlers.has(use.viaHandler)) connect(handler, use.viaHandler);
			} else if (use.viaDerived) connect(handler, use.viaDerived);
			else if (use.effect) connect(handler, use.effect);
			else directUses.get(handler).push(use.region);
		}
		// An unused helper does not consume its captured hooks in this region;
		// keep an actual component reference anchored to its own lifetime.
		if (componentHandlers.has(handler)) {
			directUses.get(handler).push(handler.region);
		}
	}

	function commonAncestor(left, right) {
		for (let current = left; current !== null; current = current.parent) {
			if (within(right, current)) return current;
		}
		return null;
	}

	function canMoveInto(owner, declarationRegion) {
		for (let current = owner; current !== null; current = current.parent) {
			if (current === declarationRegion) return true;
			// A directive arm or keyed row changes hook lifetime. Only a
			// nested @{} block within the same lifetime can own this value.
			if (!current.sameLifetime) return false;
		}
		return false;
	}

	const visited = new Set();
	for (const node of nodes) {
		if (visited.has(node)) continue;
		const group = [];
		const pending = [node];
		visited.add(node);
		while (pending.length > 0) {
			const member = pending.pop();
			group.push(member);
			for (const neighbor of edges.get(member)) {
				if (visited.has(neighbor)) continue;
				visited.add(neighbor);
				pending.push(neighbor);
			}
		}
		let common;
		for (const member of group) {
			for (const use of directUses.get(member)) {
				common = common === undefined ? use : commonAncestor(common, use);
			}
		}
		if (common == null) continue;
		let owner = common;
		while (owner !== null && !group.every((member) => canMoveInto(owner, member.region))) {
			owner = owner.parent;
		}
		if (owner === null) continue;
		// A rewritten function declaration is not a stable capture of the hook
		// values seen in its original body. Check this only for candidate moves,
		// leaving the expensive reassignment scan lazy on ordinary modules.
		if (
			group.some(
				(member) =>
					member.kind === 'locality-handler' &&
					member.region !== owner &&
					member.node.type === 'FunctionDeclaration' &&
					isReassigned(member.node.id),
			)
		)
			continue;

		const toMove = group.filter(
			(member) => member.kind === 'locality-handler' && member.region !== owner,
		);
		const names = toMove
			.slice(0, 3)
			.map((helper) => helper.node.id?.name)
			.filter(Boolean);
		const helperText =
			toMove.length === 0
				? ''
				: ` and ${toMove.length === 1 ? 'its helper' : 'its helpers'} ${names.join(', ')}${toMove.length > 3 ? ` and ${toMove.length - 3} more` : ''}`;
		for (const member of group) {
			if (member.region === owner) continue;
			if (member.kind === 'locality-value') {
				const unused = unusedCaptures.get(member);
				const unusedNames = unused
					? [...unused].slice(0, 3).map((helper) => helper.node.id.name)
					: [];
				const unusedText =
					unusedNames.length === 0
						? ''
						: ` Remove unused ${unused.size === 1 ? 'helper' : 'helpers'} ${unusedNames.join(', ')}${unused.size > 3 ? ` and ${unused.size - 3} more` : ''}, which still ${unused.size === 1 ? 'captures' : 'capture'} this value, before moving it.`;
				diagnostics.push(
					diagnostic(
						STRONG_HOOK_LOCALITY,
						filename,
						member.node,
						`Move ${member.hook}${helperText} into the ${owner.label} at line ${owner.node.loc?.start?.line ?? 1}, before the JSX or local effect that uses its value.${unusedText}`,
					),
				);
			} else if (
				member.kind !== 'locality-handler' &&
				(member.dependencies.size > 0 || member.helpers.size > 0)
			) {
				diagnostics.push(
					diagnostic(
						STRONG_HOOK_LOCALITY,
						filename,
						member.node,
						`Move ${member.hook} into the ${owner.label} at line ${owner.node.loc?.start?.line ?? 1}, beside the local hook values it reads and before that scope's JSX output.`,
					),
				);
			}
		}
	}
	// A callback may safely move beside its sole event even when a hook it
	// captures is also consumed by the parent or by a sibling block. Determine
	// handler placement from handler uses separately from hook ownership.
	const eventHandlers = handlers.filter((handler) => handler.uses.some((use) => use.event != null));
	if (eventHandlers.length === 0) return diagnostics;

	function mergeOwner(left, right) {
		if (left === undefined) return right;
		if (right === undefined) return left;
		return commonAncestor(left, right);
	}
	const eventOwners = new Map();
	if (
		eventHandlers.length <= 2 ||
		!handlers.some((handler) => handler.uses.some((use) => use.viaHandler))
	) {
		// A couple of walks, or independent handlers, cost less than building
		// a graph in the common case.
		for (const handler of eventHandlers) {
			const seen = new Set();
			const pending = [handler];
			let owner;
			while (pending.length > 0) {
				const current = pending.pop();
				if (seen.has(current)) continue;
				seen.add(current);
				if (componentHandlers.has(current) || current.uses.length === 0) {
					owner = mergeOwner(owner, current.region);
					continue;
				}
				for (const use of current.uses) {
					if (use.viaHandler) pending.push(use.viaHandler);
					else owner = mergeOwner(owner, use.viaDerived ? current.region : use.region);
				}
			}
			eventOwners.set(handler, owner);
		}
	} else {
		// A helper can be used by several callbacks, including a recursive cycle.
		// Collapse those cycles, then inherit the common use region through the
		// resulting DAG once instead of retraversing a chain for every event.
		const handlerIndex = new Map(handlers.map((handler, index) => [handler, index]));
		const dependencies = handlers.map(() => []);
		const dependents = handlers.map(() => []);
		const directOwners = new Array(handlers.length);
		for (let index = 0; index < handlers.length; index++) {
			const handler = handlers[index];
			if (componentHandlers.has(handler) || handler.uses.length === 0) {
				directOwners[index] = handler.region;
				continue;
			}
			for (const use of handler.uses) {
				if (use.viaHandler) {
					const target = handlerIndex.get(use.viaHandler);
					if (target !== undefined) {
						dependencies[index].push(target);
						dependents[target].push(index);
					}
				} else {
					directOwners[index] = mergeOwner(
						directOwners[index],
						use.viaDerived ? handler.region : use.region,
					);
				}
			}
		}
		const visitedHandlers = new Uint8Array(handlers.length);
		const nextDependency = new Uint32Array(handlers.length);
		const finishOrder = [];
		for (let index = 0; index < handlers.length; index++) {
			if (visitedHandlers[index]) continue;
			visitedHandlers[index] = 1;
			const pending = [index];
			while (pending.length > 0) {
				const current = pending[pending.length - 1];
				const target = dependencies[current][nextDependency[current]++];
				if (target !== undefined) {
					if (!visitedHandlers[target]) {
						visitedHandlers[target] = 1;
						pending.push(target);
					}
				} else {
					finishOrder.push(current);
					pending.pop();
				}
			}
		}
		const componentByHandler = new Int32Array(handlers.length).fill(-1);
		const componentOwners = [];
		for (let index = finishOrder.length - 1; index >= 0; index--) {
			const start = finishOrder[index];
			if (componentByHandler[start] !== -1) continue;
			const component = componentOwners.length;
			let owner;
			const pending = [start];
			componentByHandler[start] = component;
			while (pending.length > 0) {
				const current = pending.pop();
				owner = mergeOwner(owner, directOwners[current]);
				for (const previous of dependents[current]) {
					if (componentByHandler[previous] !== -1) continue;
					componentByHandler[previous] = component;
					pending.push(previous);
				}
			}
			componentOwners.push(owner);
		}
		const componentDependencies = componentOwners.map(() => new Set());
		const componentDependents = componentOwners.map(() => []);
		for (let index = 0; index < handlers.length; index++) {
			const from = componentByHandler[index];
			for (const target of dependencies[index]) {
				const to = componentByHandler[target];
				if (from === to || componentDependencies[from].has(to)) continue;
				componentDependencies[from].add(to);
				componentDependents[to].push(from);
			}
		}
		const remainingDependencies = componentDependencies.map((targets) => targets.size);
		const ready = [];
		for (let index = 0; index < remainingDependencies.length; index++) {
			if (remainingDependencies[index] === 0) ready.push(index);
		}
		for (let index = 0; index < ready.length; index++) {
			const current = ready[index];
			for (const previous of componentDependents[current]) {
				componentOwners[previous] = mergeOwner(componentOwners[previous], componentOwners[current]);
				if (--remainingDependencies[previous] === 0) ready.push(previous);
			}
		}
		for (const handler of eventHandlers) {
			eventOwners.set(handler, componentOwners[componentByHandler[handlerIndex.get(handler)]]);
		}
	}
	for (const handler of eventHandlers) {
		let owner = eventOwners.get(handler);
		while (owner != null && !canMoveInto(owner, handler.region)) owner = owner.parent;
		if (owner == null || owner === handler.region) continue;
		if (handler.node.type === 'FunctionDeclaration' && isReassigned(handler.node.id)) continue;
		const name = handler.node.id?.name;
		const inlineAlternative =
			handler.uses.length === 1
				? ' Alternatively, define the callback inline at that event attribute.'
				: '';
		diagnostics.push(
			diagnostic(
				STRONG_EVENT_HANDLER_LOCALITY,
				filename,
				handler.node,
				`Move the ${name ?? 'event'} handler into the ${owner.label} at line ${owner.node.loc?.start?.line ?? 1}, before the JSX event attribute that uses it.${inlineAlternative}`,
			),
		);
	}
	return diagnostics;
}

/**
 * Analyze only modules that explicitly opted in. The authored parser tree is
 * read-only: scope information stays in local maps instead of annotating AST
 * nodes, so compile, SSR, hydration extraction, and Volar share one contract.
 *
 * With `exportedCalls`, it returns only `checkExportedCall`, which answers what
 * another module's call to an export reaches and returns. `importedCall`
 * answers the same for the calls this module makes; without it, imports are trusted.
 *
 * @param {any} ast
 * @param {string} source
 * @param {string | undefined} filename
 * @param {{ strong?: boolean, exportedCalls?: boolean, importedCall?: ImportedCall }} [options]
 */
export function analyzeStrongMode(ast, source, filename, options = {}) {
	if (options.strong !== true && !source.includes('use strong')) {
		return { enabled: false, diagnostics: [] };
	}
	const diagnostics = [];
	const directives = strongDirectives(ast, source);
	if (directives.misplaced !== null) {
		diagnostics.push(
			diagnostic(
				STRONG_DIRECTIVE_PLACEMENT,
				filename,
				directives.misplaced,
				directives.nested
					? '"use strong" applies to a whole module, not one function. Move it to the top of the file, before imports or other code.'
					: 'Place "use strong" at the top of the file, before imports or other code.',
			),
		);
	}
	const enabled = options.strong === true || directives.enabled;
	if (!enabled) return { enabled: false, diagnostics };
	// Strong code renders through compiled templates, and `.tsx`/`.jsx` JSX
	// lowers to element descriptors. The rest of the analysis still runs, so
	// tooling lists everything the converted module has to fix.
	if (/\.[jt]sx(?:[?#]|$)/.test(filename)) {
		diagnostics.push(
			diagnostic(
				STRONG_TSX_MODULE,
				filename,
				ast.body?.find((statement) => statement.directive === 'use strong')?.expression,
				'`.tsx` and `.jsx` modules cannot be Strong: their JSX lowers to element descriptors instead of compiled templates. Rename the module to `.tsrx` and write its markup as template JSX, with `@if`, `@for`, `@switch`, and `@try` blocks for control flow. A module without JSX can be `.ts`; `root.render(App, props)` renders an entry point without JSX.',
			),
		);
	}
	// Compiled output keeps import provenance. Diagnostics also check calls
	// through imports a bundler proved to be built-ins under another name.
	const emittedHookAnalysis = analyzeStrongHookBindings(ast, options);
	const strongHookAnalysis = options.builtinHookImports?.length
		? analyzeStrongHookBindings(ast, options, options.builtinHookImports)
		: emittedHookAnalysis;
	const hookNames = new WeakMap();
	for (const [call, name] of strongHookAnalysis.callNames) {
		if (
			LOCAL_VALUE_HOOKS.has(name) ||
			EFFECT_HOOKS.has(name) ||
			name === 'useImperativeHandle' ||
			name === 'memo' ||
			name === 'lazy'
		)
			hookNames.set(call.callee, name);
	}
	options = {
		...options,
		strongHookAnalysis,
		rendererRegionResolver:
			options.rendererRegionResolver ??
			createRendererRegionResolver(ast, source, filename, options),
	};

	let reassignedBindings;
	function isReassigned(identifier) {
		reassignedBindings ??= collectReassignedBindings(ast);
		return reassignedBindings.has(identifier);
	}
	const moduleScope = createScope(null, 'module', ast.body ?? [], [], isReassigned);
	moduleScope.hookNames = hookNames;
	const mutableModuleDeclarations = new Map();
	const moduleDeclaredBindings = new Set();
	const moduleCollectionKinds = new Map();
	const reassignedModuleNames = new Map();
	const moduleAmbientAliases = new Map();
	const activeAmbientAliases = new Set();
	function recordModuleAmbientAliases(pattern, initializer, properties = []) {
		if (pattern?.type === 'Identifier') {
			moduleAmbientAliases.set(pattern.name, { initializer, properties });
		} else if (pattern?.type === 'AssignmentPattern') {
			recordModuleAmbientAliases(pattern.left, initializer, properties);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type === 'Property') {
					recordModuleAmbientAliases(property.value, initializer, [...properties, property]);
				}
			}
		}
	}
	function recordModulePattern(pattern, mutable = false) {
		if (pattern?.type === 'Identifier') {
			moduleDeclaredBindings.add(pattern.name);
			if (mutable) {
				let declarations = mutableModuleDeclarations.get(pattern.name);
				if (declarations === undefined) {
					mutableModuleDeclarations.set(pattern.name, (declarations = []));
				}
				declarations.push(pattern);
			}
		} else if (pattern?.type === 'AssignmentPattern' || pattern?.type === 'RestElement') {
			recordModulePattern(pattern.left ?? pattern.argument, mutable);
		} else if (pattern?.type === 'ArrayPattern') {
			for (const element of pattern.elements ?? []) recordModulePattern(element, mutable);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				recordModulePattern(property.argument ?? property.value, mutable);
			}
		}
	}
	function recordMutableModulePattern(pattern) {
		recordModulePattern(pattern, true);
	}
	function moduleCollectionKindOf(expression) {
		const node = unwrap(expression);
		if (node?.type === 'ArrayExpression') return 'array';
		if (node?.type === 'NewExpression') {
			const callee = unwrap(node.callee);
			if (callee?.type === 'Identifier') {
				if (callee.name === 'Array') return 'array';
				if (callee.name === 'Map' || callee.name === 'Set') return callee.name;
			}
		}
		return null;
	}
	const activeCallbacks = new Set();
	const activeReturnCallbacks = new Set();
	const callResults = new WeakMap();
	const stateTuples = new WeakMap();
	const effectRecords = [];
	const effectBranchExits = new WeakMap();
	const unlinkedPropInitializers = new Set();
	// A synchronous call to a local function records what it returned, so a
	// custom hook's state tuple or updater keeps its provenance in the caller.
	const callShapes = new WeakMap();
	// Each call of a local function owns the state it creates. `stateOwners`
	// holds the calls whose function bodies are being visited, innermost last.
	const derivedStates = new WeakMap();
	const derivedTuples = new WeakMap();
	const stateOwners = [];
	let returnCollector = null;
	let renderOwner = null;
	let currentEffect = null;
	// Enclosing switches and loops of the function being visited, innermost
	// first. Each collects the abort-proof flows that break out of it and, for
	// a loop, those that continue to its next test.
	let jumpTargets = null;
	let pendingLabels = null;
	let currentFunction = null;
	let collectEffectReads = true;
	let effectOwnsWrites = true;
	const reportedDiagnostics = new WeakMap();
	const hoistedVarNames = new WeakMap();
	const mayHaveHoistedVars = source.includes('var');
	const renderRoots = new WeakSet();
	let hasNestedCodeBlock = false;
	const renderOutputs = new WeakMap();
	function hasRenderOutput(fn) {
		if (!FUNCTION_TYPES.has(fn?.type)) return false;
		const known = renderOutputs.get(fn);
		if (known !== undefined) return known;
		function containsJsx(value) {
			if (value == null || typeof value !== 'object') return false;
			if (Array.isArray(value)) return value.some(containsJsx);
			if (
				FUNCTION_TYPES.has(value.type) ||
				value.type === 'ClassDeclaration' ||
				value.type === 'ClassExpression'
			) {
				return false;
			}
			if (
				value.type === 'JSXCodeBlock' ||
				value.type === 'JSXElement' ||
				value.type === 'JSXFragment'
			) {
				return true;
			}
			for (const key in value) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane') && containsJsx(value[key]))
					return true;
			}
			return false;
		}
		const result = containsJsx(fn.body);
		renderOutputs.set(fn, result);
		return result;
	}
	// Hook-named module functions keep unknown arguments even when they build
	// JSX: their callers, not props, supply the values.
	const hookNamedRoots = new WeakSet();
	function addNamedRenderRoot(fn, name) {
		if (FUNCTION_TYPES.has(fn?.type) && /^(?:unstable_)?use[A-Z0-9]/.test(name)) {
			hookNamedRoots.add(fn);
		}
		if (
			FUNCTION_TYPES.has(fn?.type) &&
			(/^(?:unstable_)?use[A-Z0-9]/.test(name) || (/^[A-Z]/.test(name) && hasRenderOutput(fn)))
		) {
			renderRoots.add(fn);
		}
	}
	for (const statement of ast.body ?? []) {
		const declaration = declarationOf(statement);
		if (declaration?.type === 'VariableDeclaration') {
			if (declaration.declare !== true) {
				for (const binding of declaration.declarations ?? []) {
					recordModulePattern(binding.id, declaration.kind === 'let');
					if (binding.id?.type === 'Identifier') {
						const collectionKind = moduleCollectionKindOf(binding.init);
						if (collectionKind !== null) moduleCollectionKinds.set(binding.id.name, collectionKind);
					}
				}
			}
			for (const binding of declaration.declarations ?? []) {
				const initial = unwrap(binding.init);
				if (
					declaration.kind === 'const' &&
					(initial?.type === 'Identifier' ||
						initial?.type === 'MemberExpression' ||
						initial?.type === 'Literal' ||
						initial?.type === 'TemplateLiteral' ||
						initial?.type === 'BinaryExpression')
				) {
					recordModuleAmbientAliases(binding.id, initial);
				}
				if (binding.id?.type === 'Identifier') {
					addNamedRenderRoot(unwrap(binding.init), binding.id.name);
				}
			}
		} else {
			addNamedRenderRoot(declaration, declaration?.id?.name ?? '');
			if (statement.type === 'ExportDefaultDeclaration' && hasRenderOutput(declaration)) {
				renderRoots.add(declaration);
			}
		}
	}
	let returnCycles = 0;
	let currentFunctionIsAsync = false;
	let currentFunctionChecksImpureCalls = false;
	let currentFunctionChecksRenderReads = false;
	let insideDerivedCallback = false;
	let currentRetainedRowScope = null;
	const templatePolicy = createStrongTemplatePolicy({
		ast,
		createFunctionScope,
		report,
		resolve,
		unwrap,
		callableValue,
		staticPrimitiveValue,
		source,
		filename,
		options,
	});
	function isGlobalObject(node, scope) {
		const object = ambientReference(node, scope);
		return object === GLOBAL_OBJECT_BINDING || object === AMBIENT_GLOBAL_BINDINGS.get('window');
	}
	// Module aliases must see hoisted bindings that shadow a global.
	predeclareHoistedVars(ast, moduleScope);
	const renderPolicy = createStrongRenderPolicy({
		ast,
		moduleScope,
		report,
		reportImpureCall,
		resolve,
		resolveScope,
		unwrap,
		staticPrimitiveValue,
		ambientPropertyKey,
		isReassigned,
		isGlobalObject,
	});
	const effectPolicy = createStrongEffectPolicy({
		ast,
		optionalChainCanSkip,
		analysis: strongHookAnalysis.analysis,
		callNames: strongHookAnalysis.callNames,
		report,
	});
	// Updaters and reducers run while their owner renders, and deferred code
	// reads a render snapshot that later updates may already have replaced.
	let insidePureCallback = false;
	// Functions running synchronously inside an Effect Event invocation. An
	// Effect Event reads the latest committed values, so state these bodies
	// capture is current; a snapshot passed in from deferred code is tagged stale.
	const freshFunctions = new Set();
	const statePolicy = createStrongStatePolicy({
		report,
		resolve,
		unwrap,
		createScope,
		snapshotBinding,
		callableValue,
		staticPrimitiveValue,
		ambientPropertyKey,
		scheduler: renderPolicy.scheduler,
		argumentAt,
		fetchFunction,
		hookOf: stateHook,
	});

	function predeclareHoistedVars(node, scope) {
		if (!mayHaveHoistedVars || node == null) return;
		let names = hoistedVarNames.get(node);
		if (names === undefined) {
			names = new Map();
			function collect(value, root = true) {
				if (value == null || typeof value !== 'object') return;
				if (Array.isArray(value)) {
					for (const child of value) collect(child, false);
					return;
				}
				if (
					FUNCTION_TYPES.has(value.type) ||
					(!root && value.type === 'JSXCodeBlock') ||
					value.type === 'JSXIfExpression' ||
					value.type === 'JSXForExpression' ||
					value.type === 'JSXSwitchExpression' ||
					value.type === 'JSXTryExpression' ||
					value.type === 'ClassDeclaration' ||
					value.type === 'ClassExpression' ||
					value.type === 'StaticBlock' ||
					(value.type?.startsWith('TS') && !TRANSPARENT_EXPRESSIONS.has(value.type))
				) {
					return;
				}
				if (value.type === 'VariableDeclaration' && value.kind === 'var') {
					for (const declaration of value.declarations ?? []) {
						addPatternNames(declaration.id, names, OTHER_BINDING);
						if (scope === moduleScope && value.declare !== true) {
							recordMutableModulePattern(declaration.id);
						}
					}
				}
				for (const key in value) {
					if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) collect(value[key], false);
				}
			}
			collect(node);
			hoistedVarNames.set(node, names);
		}
		if (names.size !== 0 && scope.mutableNames === undefined) scope.mutableNames = new Map();
		for (const name of names.keys()) {
			if (!scope.bindings.has(name)) scope.bindings.set(name, OTHER_BINDING);
			scope.mutableNames.set(name, true);
		}
	}

	// While an importer's call is checked, what it reaches belongs to that call.
	let exportedFindings = null;
	let exportedCodes = CALLED_CODES;
	/** Whether the importer passed the called export a function its effects may run. */
	let exportedEffects = false;
	/** The import running a function this module passed it: its callee, request, and phase. */
	let passedTo = null;
	/** Calls whose result nothing uses. */
	const droppedCalls = new WeakSet();
	/** Where a declaration's initializer resolves its names. */
	const initialScopes = new WeakMap();

	/** `reached` is the finding in another module that an imported call leads to. */
	function report(code, node, message, suggestions = [], severity = 'error', reached = null) {
		if (insidePureCallback) {
			const pure = statePolicy.pureDiagnostic(code);
			// An importer that hears nothing about updaters still hears what one reaches.
			if (pure !== null && (exportedFindings === null || exportedCodes.has(pure.code))) {
				code = pure.code;
				message = pure.message;
				suggestions = [];
			}
		}
		if (exportedFindings !== null) {
			if (exportedCodes.has(code) && !exportedFindings.some((finding) => finding.code === code)) {
				exportedFindings.push({
					code,
					message,
					source: reached?.source ?? source.slice(node.start, node.end),
					location: reached?.location ?? `${filename}:${sourcePosition(node, 'start').line}`,
				});
			}
			return;
		}
		const cause = reached && { message, source: reached.source, location: reached.location };
		if (reached !== null) {
			message += ` \`${source.slice(node.start, node.end)}()\` from ${JSON.stringify(reached.request)} reaches \`${reached.source}\` at ${reached.location}.`;
		}
		if (passedTo !== null) {
			const { callee, request, phase } = passedTo;
			const when =
				phase === 'render' ? ' during render' : phase === 'effect' ? ' during effect setup' : '';
			message += ` The function passed to \`${source.slice(callee.start, callee.end)}()\` from ${JSON.stringify(request)} runs${when}.`;
		}
		let codes = reportedDiagnostics.get(node);
		if (codes?.has(code)) return;
		if (codes === undefined) reportedDiagnostics.set(node, (codes = new Set()));
		codes.add(code);
		const found = { ...diagnostic(code, filename, node, message, suggestions), severity };
		diagnostics.push(cause === null ? found : { ...found, cause });
	}

	function reportDerivedWrite(node, kind, detail) {
		const what =
			kind === 'signal'
				? 'writing a signal inside `derived$`'
				: kind === 'state'
					? 'updating component state inside `derived$`'
					: `mutating the DOM (\`${detail}\`) inside \`derived$\``;
		report(
			STRONG_DERIVED_WRITE,
			node,
			`Strong mode does not allow ${what}. A \`derived$\` computation must return a derived value without writing to signals, state, or the DOM. Perform writes from an \`action$\`, event handler, or effect instead.`,
		);
	}

	function importedSignalFactory(callee, scope) {
		const node = unwrap(callee);
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return binding?.kind === 'signal-factory' ? binding.factory : null;
		}
		if (node?.type === 'MemberExpression') {
			const object = unwrap(node.object);
			const key = node.computed ? staticPrimitiveValue(node.property, scope) : node.property?.name;
			if (
				object?.type === 'Identifier' &&
				resolve(scope, object.name)?.kind === 'signal-namespace' &&
				(key === 'derived$' || key === 'signal$')
			) {
				return key;
			}
		}
		return null;
	}

	function isDocumentExpression(expression, scope) {
		const ambient = ambientReference(expression, scope);
		return ambient?.kind === 'ambient' && ambient.name === 'document';
	}

	function isDomElementExpression(expression, scope) {
		const node = unwrap(expression);
		if (node == null) return false;
		if (currentRef(node, scope)) return true;
		if (node.type === 'Identifier') {
			return resolve(scope, node.name)?.kind === 'dom-element';
		}
		if (node.type === 'MemberExpression') {
			const prop = node.computed ? staticPrimitiveValue(node.property, scope) : node.property?.name;
			if (DOCUMENT_ELEMENT_PROPERTIES.has(prop) && isDocumentExpression(node.object, scope)) {
				return true;
			}
		}
		if (node.type === 'CallExpression') {
			const callee = unwrap(node.callee);
			if (callee?.type === 'MemberExpression') {
				const prop = callee.computed
					? staticPrimitiveValue(callee.property, scope)
					: callee.property?.name;
				if (DOCUMENT_QUERY_METHODS.has(prop) && isDocumentExpression(callee.object, scope)) {
					return true;
				}
			}
		}
		return false;
	}

	function derivedWritePhaseActive(phase) {
		return insideDerivedCallback && (phase === 'render' || phase === 'deferred');
	}

	function checkDerivedDomWrite(target, reportNode, args, scope, phase) {
		if (!derivedWritePhaseActive(phase)) return;
		const path = [];
		let current = unwrap(target);
		while (current?.type === 'MemberExpression') {
			const prop = current.computed
				? staticPrimitiveValue(current.property, scope)
				: current.property?.name;
			if (typeof prop !== 'string') return;
			path.unshift(prop);
			current = unwrap(current.object);
			if (isDomElementExpression(current, scope)) {
				if (classifyDomWrite(path, args) !== null) {
					reportDerivedWrite(reportNode, 'dom', path.join('.'));
				}
				return;
			}
		}
		if (
			args === null &&
			path.length === 1 &&
			DOCUMENT_WRITE_PROPERTIES.has(path[0]) &&
			isDocumentExpression(current, scope)
		) {
			reportDerivedWrite(reportNode, 'dom', `document.${path[0]}`);
		}
	}

	function reportSetter(node, phase, signal) {
		if (signal) {
			if (phase !== 'effect') {
				// Unlike a state setter, a module signal is in scope for every module
				// helper, and an ordinary helper may run only from events.
				if (currentFunctionChecksRenderReads)
					report(
						STRONG_RENDER_STATE_UPDATE,
						node,
						'Strong mode does not allow signal writes during render. Write the signal from an event handler, or compute the value with derived$ instead of storing it.',
					);
			} else if (currentEffect?.ref === true) {
				report(
					STRONG_REF_STATE_UPDATE,
					node,
					'Strong mode does not allow synchronous signal writes in a callback ref. Octane calls it while the element commits, before paint, like layout effect setup, so callbacks it defers with startTransition, queueMicrotask, Promise.resolve().then, setTimeout, requestAnimationFrame, or requestIdleCallback count too. Pass a ref object to keep the element, and read it from effects and event handlers. Render from a DOM measurement with useLayoutSnapshot.',
				);
			} else {
				report(
					STRONG_EFFECT_STATE_UPDATE,
					node,
					'Strong mode does not allow synchronous signal writes inside effect setup. startTransition, a useTransition start function, queueMicrotask, Promise.resolve().then, setTimeout, requestAnimationFrame, requestIdleCallback, and awaiting a value that is not a pending promise only defer the write, so they count as setup too. Write the signal from the event handler that causes the change, starting any delay there, compute the value with derived$, load it with query$, or render from a DOM measurement with useLayoutSnapshot. Writes from external subscription and interval callbacks stay valid.',
				);
			}
			return;
		}
		if (phase !== 'effect') {
			report(
				STRONG_RENDER_STATE_UPDATE,
				node,
				'Strong mode does not allow state updates during render. Use useLinkedState when state needs to reset or change with another value. Reconcile in the same render. Include each input that changes the result in the source. For an editable title, const [title, setTitle] = useLinkedState<typeof item, string>(item, (next, previous) => previous && previous.source.id === next.id ? previous.value : next.title) keeps edits for the same item and resets on a change of owner.',
				[{ hook: 'useLinkedState', message: 'Follow the source value with useLinkedState.' }],
			);
			return;
		}
		// Copying a measurement of the committed DOM into state is the job
		// useLayoutSnapshot does before paint. The read may sit
		// in the effect's own setup, or in the function the update runs in: a
		// helper setup calls, or a microtask or transition callback that still
		// counts as setup. A setter passed directly as the callback runs in no
		// function of its own, so the enclosing component's reads do not count.
		const effect = currentEffect;
		const measures =
			effect !== null &&
			!effect.snapshot &&
			((effect.callback?.kind === 'callback' && measuresLayout(effect.callback.node)) ||
				(currentFunction !== effect.caller && measuresLayout(currentFunction)));
		if (effect?.ref === true) {
			report(
				STRONG_REF_STATE_UPDATE,
				node,
				measures
					? 'Strong mode does not allow synchronous state updates in a callback ref. Octane calls it while the element commits, before paint, like layout effect setup, and this one copies a DOM measurement into state. Pass a ref object and render from the measurement with useLayoutSnapshot(() => measure(), { initial }) instead: it measures after layout and re-renders before paint only when the value changes.'
					: 'Strong mode does not allow synchronous state updates in a callback ref. Octane calls it while the element commits, before paint, like layout effect setup, so callbacks it defers with startTransition, queueMicrotask, Promise.resolve().then, setTimeout, requestAnimationFrame, or requestIdleCallback count too. Pass a ref object to keep the element, and read it from effects and event handlers. Render from a DOM measurement with useLayoutSnapshot.',
				[
					measures
						? {
								hook: 'useLayoutSnapshot',
								message:
									'Replace the state and the callback ref with a ref object and useLayoutSnapshot.',
							}
						: { hook: 'useRef', message: 'Keep the element in a ref object.' },
				],
			);
			return;
		}
		if (measures) {
			const edits = layoutSnapshotEdits(
				effect,
				source,
				strongHookAnalysis.callNames,
				snapshotImport,
			);
			report(
				STRONG_EFFECT_STATE_UPDATE,
				node,
				'Strong mode does not allow synchronous state updates inside effect setup. This effect copies a DOM measurement into state. Render from the measurement with useLayoutSnapshot(() => measure(), { initial }) instead: it measures after layout and re-renders before paint only when the value changes. To measure only when the values the measurement reads change, use useTrackedLayoutSnapshot.',
				[
					{
						hook: 'useLayoutSnapshot',
						message: 'Replace the state and the effect with useLayoutSnapshot.',
						...(edits && { edits }),
					},
				],
			);
			return;
		}
		report(
			STRONG_EFFECT_STATE_UPDATE,
			node,
			`Strong mode does not allow synchronous state updates inside effect setup. startTransition, a useTransition start function, queueMicrotask, Promise.resolve().then, setTimeout, requestAnimationFrame, requestIdleCallback, and awaiting a value that is not a pending promise only defer the update, so they count as setup too. Update state from the event handler that causes the change, or from the reducer or transition that handler starts, and start any delay there. To debounce a scalar, use useDebouncedValue(value, delayMs). Derive computed values during render. ${LINKED_STATE_EXAMPLE} Render from a DOM measurement with useLayoutSnapshot.`,
			[{ hook: 'useLinkedState', message: 'Derive the value, or follow it with useLinkedState.' }],
		);
	}

	// flushSync commits so that later code in the same task observes an update.
	// Render and the lifecycle callbacks of a commit are not such code: the
	// runtime reports the call there in development too.
	function reportFlushSync(node, phase) {
		const where =
			phase === 'render'
				? 'during render: Octane cannot commit while a component renders'
				: phase === 'cleanup'
					? 'in effect cleanup, a lifecycle callback of the commit'
					: `in ${currentEffect.ref ? 'a callback ref' : 'effect setup'}, a lifecycle callback of the commit. Callbacks it defers with startTransition, queueMicrotask, Promise.resolve().then, setTimeout, requestAnimationFrame, or requestIdleCallback count too`;
		report(
			STRONG_FLUSH_SYNC,
			node,
			`Strong mode does not allow flushSync ${where}. Call flushSync from the event handler that causes the update, or from an interval, external subscription, or pending promise callback, when later code in the same task must observe the commit.`,
		);
	}

	function reportStateGetterCall(node) {
		report(
			STRONG_RENDER_STATE_GETTER_CALL,
			node,
			'Strong mode does not allow calling a state getter during render. Render from the state tuple snapshot; call the getter in an event, effect, or deferred callback for the latest scheduled state.',
		);
	}

	function reportModuleStateRead(node) {
		report(
			STRONG_RENDER_MODULE_STATE_READ,
			node,
			'Strong mode does not allow reading a reassigned module variable during render. Move the value into state or context, or pass an immutable snapshot as a prop.',
		);
	}

	function reportModuleStateWrite(node) {
		report(
			STRONG_RENDER_MODULE_STATE_WRITE,
			node,
			'Strong mode does not allow writing to a module-level variable during render. Renders can run more than once or concurrently across instances; keep per-instance data in state or a ref, or update module state in an event handler or effect.',
		);
	}

	function moduleTargetRoot(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			return resolveScope(scope, node.name) === moduleScope &&
				moduleDeclaredBindings.has(node.name) &&
				ambientReference(node, scope) === null &&
				!isDirectSignalHandleExpression(node)
				? node
				: null;
		}
		if (node?.type === 'MemberExpression') {
			return isDirectSignalHandleExpression(node.object)
				? null
				: moduleTargetRoot(node.object, scope);
		}
		return null;
	}

	function reportModuleTargetWrite(target, scope) {
		if (!currentFunctionChecksRenderReads) return;
		const node = unwrap(target);
		if (node?.type === 'Identifier' || node?.type === 'MemberExpression') {
			if (moduleTargetRoot(node, scope) !== null) reportModuleStateWrite(node);
		}
	}

	function reportModulePatternWrite(pattern, scope) {
		if (!currentFunctionChecksRenderReads || pattern == null) return;
		const node = unwrap(pattern);
		if (node?.type === 'Identifier' || node?.type === 'MemberExpression') {
			reportModuleTargetWrite(node, scope);
		} else if (node?.type === 'AssignmentPattern') {
			reportModulePatternWrite(node.left, scope);
		} else if (node?.type === 'RestElement') {
			reportModulePatternWrite(node.argument, scope);
		} else if (node?.type === 'ArrayPattern') {
			for (const element of node.elements ?? []) reportModulePatternWrite(element, scope);
		} else if (node?.type === 'ObjectPattern') {
			for (const property of node.properties ?? []) {
				reportModulePatternWrite(property.argument ?? property.value, scope);
			}
		}
	}

	const declaredLocalCallbacks = new WeakSet();
	const escapedLocalCallbacks = new Set();
	const localHelperCallEdges = new Map();
	const syncCallIdentifiers = new WeakSet();
	const syncInlineCallbacks = new WeakSet();
	const pendingLocalReassignments = [];
	let currentDeferredLocalCallback = null;

	function recordLocalHelperCallEdge(caller, calleeFn) {
		if (!caller || !calleeFn || caller === calleeFn) return;
		let edges = localHelperCallEdges.get(caller);
		if (!edges) {
			edges = new Set();
			localHelperCallEdges.set(caller, edges);
		}
		edges.add(calleeFn);
	}

	function markSynchronousCall(callee, scope, phase) {
		const local = phase === 'event' && currentDeferredLocalCallback !== null;
		if (callee?.type === 'Identifier' && (phase === 'render' || local)) {
			syncCallIdentifiers.add(callee);
			if (currentDeferredLocalCallback !== null) {
				const target = resolve(scope, callee.name);
				if (target?.kind === 'callback') {
					recordLocalHelperCallEdge(currentDeferredLocalCallback, target.node);
				}
			}
		} else if (local && FUNCTION_TYPES.has(callee?.type) && !callee.async && !callee.generator) {
			syncInlineCallbacks.add(callee);
		}
	}

	function isComponentOrHookScope(scope) {
		for (let current = scope; current && current !== moduleScope; current = current.parent) {
			if (current.kind === 'function') return current.componentOrHookScope === true;
		}
		return false;
	}

	function isComponentOrHookMutableLocal(name, scope) {
		const owner = resolveScope(scope, name);
		return (
			owner !== null &&
			owner !== moduleScope &&
			owner.mutableNames?.has(name) === true &&
			isComponentOrHookScope(owner)
		);
	}

	function reportLocalReassignment(node) {
		report(
			STRONG_LOCAL_REASSIGNMENT,
			node,
			`Strong mode does not allow reassigning \`${node.name}\` after render; the assignment does not trigger a re-render and the next render resets it. Use \`useState\` or \`useSignal$\` if rendering reads it, or \`useRef\` if only events and effects read it.`,
		);
	}

	function reportLocalTargetReassignment(target, scope, phase) {
		if (phase === 'render' || phase === 'module') return;
		const node = unwrap(target);
		if (node?.type !== 'Identifier') return;
		if (!isComponentOrHookMutableLocal(node.name, scope)) return;
		pendingLocalReassignments.push({
			fn: phase === 'deferred' ? null : currentDeferredLocalCallback,
			node,
		});
	}

	function reportLocalPatternReassignment(pattern, scope, phase) {
		if (phase === 'render' || phase === 'module' || pattern == null) return;
		const node = unwrap(pattern);
		if (node?.type === 'Identifier') {
			reportLocalTargetReassignment(node, scope, phase);
		} else if (node?.type === 'AssignmentPattern') {
			reportLocalPatternReassignment(node.left, scope, phase);
		} else if (node?.type === 'RestElement') {
			reportLocalPatternReassignment(node.argument, scope, phase);
		} else if (node?.type === 'ArrayPattern') {
			for (const element of node.elements ?? [])
				reportLocalPatternReassignment(element, scope, phase);
		} else if (node?.type === 'ObjectPattern') {
			for (const property of node.properties ?? []) {
				reportLocalPatternReassignment(property.argument ?? property.value, scope, phase);
			}
		}
	}

	function reportAmbientRead(node) {
		report(
			STRONG_RENDER_AMBIENT_READ,
			node,
			'Strong mode does not allow reading browser globals during render. Use useSyncExternalStore with a server snapshot for live browser state, or read it in an effect or a lazy state initializer. Lazy initializers still need to handle server rendering.',
		);
	}

	function ambientMemberBinding(object, key) {
		if (object === GLOBAL_OBJECT_BINDING || object === AMBIENT_GLOBAL_BINDINGS.get('window')) {
			if (key === 'globalThis') return GLOBAL_OBJECT_BINDING;
			return AMBIENT_GLOBAL_BINDINGS.get(key) ?? null;
		}
		return null;
	}

	function ambientKeyValue(expression, scope) {
		const node = unwrap(expression);
		if (node?.type !== 'Identifier' || resolveScope(scope, node.name) !== moduleScope)
			return UNKNOWN_PRIMITIVE;
		const alias = moduleAmbientAliases.get(node.name);
		if (
			alias === undefined ||
			alias.properties.length !== 0 ||
			activeAmbientAliases.has(node.name)
		) {
			return UNKNOWN_PRIMITIVE;
		}
		// A render root can appear before the module constant used as its key.
		activeAmbientAliases.add(node.name);
		try {
			return staticPrimitiveValue(alias.initializer, moduleScope, true);
		} finally {
			activeAmbientAliases.delete(node.name);
		}
	}

	function ambientPropertyKey(property, scope) {
		const key = property.type === 'Property' ? property.key : property.property;
		return property.computed ? staticPrimitiveValue(key, scope, true) : (key?.name ?? key?.value);
	}

	function ambientReference(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier' || node?.type === 'JSXIdentifier') {
			const binding = resolve(scope, node.name);
			if (binding?.kind === 'ambient' || binding === GLOBAL_OBJECT_BINDING) return binding;
			if (binding === null) {
				return node.name === 'globalThis'
					? GLOBAL_OBJECT_BINDING
					: (AMBIENT_GLOBAL_BINDINGS.get(node.name) ?? null);
			}
			const alias = moduleAmbientAliases.get(node.name);
			if (
				alias !== undefined &&
				resolveScope(scope, node.name) === moduleScope &&
				!activeAmbientAliases.has(node.name)
			) {
				// Module functions can precede their const aliases. Resolve only
				// browser handles, never taint a copied scalar module snapshot.
				activeAmbientAliases.add(node.name);
				try {
					let value = ambientReference(alias.initializer, moduleScope);
					for (const property of alias.properties) {
						value = ambientMemberBinding(value, ambientPropertyKey(property, moduleScope));
					}
					return value;
				} finally {
					activeAmbientAliases.delete(node.name);
				}
			}
			return null;
		}
		if (node?.type === 'MemberExpression' || node?.type === 'JSXMemberExpression') {
			const object = ambientReference(node.object, scope);
			return object === GLOBAL_OBJECT_BINDING || object === AMBIENT_GLOBAL_BINDINGS.get('window')
				? ambientMemberBinding(object, ambientPropertyKey(node, scope))
				: null;
		}
		return null;
	}

	function isAmbientMemberRead(node, scope) {
		const value = unwrap(node);
		if (value?.type !== 'MemberExpression' && value?.type !== 'JSXMemberExpression') return false;
		return (
			ambientReference(value.object, scope) === GLOBAL_OBJECT_BINDING &&
			!LANGUAGE_GLOBALS.has(ambientPropertyKey(value, scope))
		);
	}

	function bindAmbientPattern(pattern, value, scope, bind) {
		if (value !== GLOBAL_OBJECT_BINDING && value?.kind !== 'ambient') return;
		if (pattern?.type === 'Identifier') {
			bind(pattern, value);
		} else if (pattern?.type === 'AssignmentPattern') {
			bindAmbientPattern(pattern.left, value, scope, bind);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type !== 'Property') continue;
				bindAmbientPattern(
					property.value,
					ambientMemberBinding(value, ambientPropertyKey(property, scope)),
					scope,
					bind,
				);
			}
		}
	}

	function mutableModuleRead(name, scope) {
		const declarations = mutableModuleDeclarations.get(name);
		if (declarations === undefined || resolveScope(scope, name) !== moduleScope) {
			return false;
		}
		let reassigned = reassignedModuleNames.get(name);
		if (reassigned === undefined) {
			reassigned = declarations.some(isReassigned);
			reassignedModuleNames.set(name, reassigned);
		}
		return reassigned;
	}

	function definitelySkippedOptionalContinuation(expression, scope) {
		let node = expression;
		while (node != null) {
			// Grouping ends the chain; the caller decides whether a grouped
			// undefined value is itself behind an optional access.
			if (node.type === 'ChainExpression') return false;
			if (TRANSPARENT_EXPRESSIONS.has(node.type)) {
				node = node.expression;
				continue;
			}
			if (node.type !== 'CallExpression' && node.type !== 'MemberExpression') return false;
			const target = node.type === 'CallExpression' ? node.callee : node.object;
			if (node.optional === true && definitelyNullishOptionalValue(target, scope)) return true;
			node = target;
		}
		return false;
	}

	function definitelyNullishOptionalValue(expression, scope) {
		return (
			(staticExpressionValue(expression, scope) & ~NULLISH_VALUE) === 0 ||
			definitelySkippedOptionalContinuation(unwrap(expression), scope)
		);
	}

	let snapshotImports;
	function snapshotImport(scope, state, effect) {
		const existing = resolve(scope, 'useLayoutSnapshot');
		if (existing && (existing.kind !== 'hook' || existing.hook !== 'useLayoutSnapshot'))
			return false;
		snapshotImports ??= hookImportEditor(ast, source, 'useLayoutSnapshot', [
			'useState',
			'useLayoutEffect',
		]);
		return snapshotImports([state, effect], existing);
	}

	const layoutReaders = new WeakMap();
	function measuresLayout(fn) {
		if (fn == null) return false;
		let reads = layoutReaders.get(fn);
		if (reads === undefined) layoutReaders.set(fn, (reads = readsLayout(fn)));
		return reads;
	}

	// React's lazy ref idiom reads and writes `current` during render. Both
	// reports name useLazyRef; only the first carries the edit, so applying
	// every suggestion in a file rewrites the idiom once.
	let lazyRefIdioms = null;
	const suggestedLazyRefs = new Set();
	function reportLazyRef(code, node) {
		lazyRefIdioms ??= collectLazyRefIdioms(ast);
		const idiom = lazyRefIdioms.get(unwrap(node));
		if (idiom === undefined) return false;
		const suggestion = suggestedLazyRefs.has(idiom)
			? { message: 'Create the value once with useLazyRef.' }
			: lazyRefSuggestion(idiom, ast, source);
		suggestedLazyRefs.add(idiom);
		report(
			code,
			node,
			`Strong mode does not allow initializing ${idiom.name}.current during render. Use useLazyRef(() => value) in place of useRef: it creates the value once, when the ref's hook cell is created.`,
			[{ hook: 'useLazyRef', ...suggestion }],
		);
		return true;
	}

	function reportRef(node) {
		if (reportLazyRef(STRONG_RENDER_REF_WRITE, node)) return;
		report(
			STRONG_RENDER_REF_WRITE,
			node,
			'Strong mode does not allow writing to useRef.current during render. Move the write to an event or effect, or express the value as state. To create a value once, use useLazyRef(() => value).',
		);
	}

	function reportRefRead(node) {
		if (reportLazyRef(STRONG_RENDER_REF_READ, node)) return;
		report(
			STRONG_RENDER_REF_READ,
			node,
			'Strong mode does not allow reading useRef.current during render. Read the ref in an event or effect, or use state or useLinkedState for values that drive render output. Render from a DOM measurement with useLayoutSnapshot.',
		);
	}

	function isRefObject(value, scope) {
		const object = unwrap(value);
		if (object?.type === 'Identifier') return resolve(scope, object.name)?.kind === 'ref';
		if (object?.type === 'SequenceExpression') {
			return isRefObject(object.expressions?.[object.expressions.length - 1], scope);
		}
		return object?.type === 'CallExpression' && REF_HOOKS.has(importedHook(object.callee, scope));
	}

	// The argument a call receives at `position`, seen through literal array
	// spreads: `useState(...[init])` passes `init` exactly as `useState(init)`
	// does. An opaque spread at or before the position hides it.
	function argumentAt(args, position) {
		let current = 0;
		for (const argument of args ?? []) {
			if (argument.type !== 'SpreadElement') {
				if (current++ === position) return argument;
				continue;
			}
			const array = unwrap(argument.argument);
			if (array?.type !== 'ArrayExpression') return null;
			for (const element of array.elements) {
				if (element?.type === 'SpreadElement') return null;
				if (current++ === position) return element;
			}
		}
		return null;
	}

	function readCurrentRef(member, scope) {
		const value = unwrap(member);
		if (value?.type !== 'MemberExpression') return false;
		const isCurrent = value.computed
			? staticPrimitiveValue(value.property, scope) === 'current'
			: value.property?.type === 'Identifier' && value.property.name === 'current';
		return isCurrent && isRefObject(value.object, scope);
	}

	function reportSnapshotMutation(node) {
		report(
			STRONG_RENDER_SNAPSHOT_MUTATION,
			node,
			'Strong mode does not allow mutating a state snapshot during render. Derive a local copy, or pass a new value to the state updater from an event.',
		);
	}

	function reportSnapshotMutationIn(node, phase) {
		if (phase === 'render') reportSnapshotMutation(node);
		else if (phase !== 'module') report(STRONG_SNAPSHOT_MUTATION, node, SNAPSHOT_MUTATION_MESSAGE);
	}

	function reportPropMutation(node) {
		report(
			STRONG_RENDER_PROP_MUTATION,
			node,
			'Strong mode does not allow mutating props during render. Props are read-only inputs owned by the parent; derive a local copy instead (for example `{ ...item }` or `[...items]`), or update the value through a callback prop.',
		);
	}

	function directPropBinding(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return binding === DIRECT_PROP_BINDING || binding === HELPER_PROP_BINDING ? binding : null;
		}
		if (node?.type === 'MemberExpression') {
			return directPropBinding(node.object, scope);
		}
		if (node?.type === 'SequenceExpression') {
			return directPropBinding(node.expressions?.at(-1), scope);
		}
		if (node?.type === 'ConditionalExpression') {
			return directPropBinding(node.consequent, scope) ?? directPropBinding(node.alternate, scope);
		}
		if (node?.type === 'LogicalExpression') {
			return (
				(node.operator !== '&&' ? directPropBinding(node.left, scope) : null) ??
				directPropBinding(node.right, scope)
			);
		}
		return null;
	}

	function isInRenderScope(scope) {
		for (let current = scope; current && current !== moduleScope; current = current.parent) {
			if (current.kind === 'function') return current.renderScope === true;
		}
		return false;
	}

	function checkTryJsx(node) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) checkTryJsx(child);
			return;
		}
		if (
			FUNCTION_TYPES.has(node.type) ||
			node.type === 'ClassDeclaration' ||
			node.type === 'ClassExpression' ||
			node.type === 'JSXTryExpression' ||
			(node.type?.startsWith('TS') && !TRANSPARENT_EXPRESSIONS.has(node.type))
		) {
			return;
		}
		if (node.type === 'JSXElement' || node.type === 'JSXFragment' || node.type === 'JSXCodeBlock') {
			report(
				STRONG_TRY_JSX,
				node,
				'Strong mode does not allow creating JSX inside a JavaScript `try`/`catch` during render; `try`/`catch` cannot catch errors thrown while rendering child components. Use a `@try`/`@catch` template boundary or `<ErrorBoundary>` instead, and keep `try`/`catch` around ordinary non-JSX code.',
			);
			return;
		}
		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) checkTryJsx(node[key]);
		}
	}

	function reportSnapshotWrite(target, scope, phase) {
		const member = unwrap(target);
		if (member?.type !== 'MemberExpression') return;
		if (snapshotBinding(member.object, scope) !== null) {
			reportSnapshotMutationIn(member, phase);
		} else if (
			phase === 'render' &&
			currentFunctionChecksRenderReads &&
			directPropBinding(member.object, scope) !== null
		) {
			reportPropMutation(member);
		}
	}

	function reportRetainedRowMutation(target, scope) {
		if (currentRetainedRowScope === null) return;
		const identifiers = [];
		function collectWriteRoots(value) {
			const node = unwrap(value);
			if (node?.type === 'Identifier') {
				identifiers.push(node);
			} else if (node?.type === 'MemberExpression') {
				collectWriteRoots(node.object);
			} else if (node?.type === 'AssignmentPattern') {
				collectWriteRoots(node.left);
			} else if (node?.type === 'ArrayPattern') {
				for (const element of node.elements ?? []) collectWriteRoots(element);
			} else if (node?.type === 'ObjectPattern') {
				for (const property of node.properties ?? []) {
					collectWriteRoots(property.argument ?? property.value);
				}
			} else if (node?.type === 'RestElement' || node?.type === 'TSParameterProperty') {
				collectWriteRoots(node.argument ?? node.parameter);
			}
		}
		collectWriteRoots(target);
		for (const identifier of identifiers) {
			const owner = resolveScope(scope, identifier.name);
			for (let outer = currentRetainedRowScope.parent; outer; outer = outer.parent) {
				if (owner !== outer) continue;
				report(
					STRONG_RETAINED_ROW_MUTATION,
					identifier,
					'Strong mode does not allow a keyed @for row to mutate a binding declared outside that row. Build mutable data before the @for, or derive each row only from its item and witnessed snapshots.',
				);
				return;
			}
		}
	}

	function reportImpureCall(
		node,
		message = 'Strong mode does not allow nondeterministic calls during render. Read time or randomness outside render and pass the result as a prop or state snapshot.',
	) {
		report(STRONG_RENDER_IMPURE_CALL, node, renderPolicy.impureMessage(node, message));
	}

	/** The module request and export an unshadowed imported callee names, or null. */
	function importedCallee(callee, scope) {
		const node = unwrap(callee);
		const object = node?.type === 'MemberExpression' ? unwrap(node.object) : node;
		if (object?.type !== 'Identifier') return null;
		const binding = resolve(scope, object.name);
		if (binding?.request === undefined || (object === node) === (binding.imported === '*'))
			return null;
		if (object === node) return binding;
		const imported = ambientPropertyKey(node, scope);
		return typeof imported === 'string' ? { request: binding.request, imported } : null;
	}

	/**
	 * What a call's arguments prove to a function in another module, or `null`
	 * for nothing. A spread proves nothing. A function goes along as a way to run
	 * it here, and one it passes on is reported at `nodes` or, without them, `origin`,
	 * the function of `request` that gets it.
	 */
	function exportedArguments(values, nodes, origin, request) {
		const importer = { callee: origin, request };
		return (
			values &&
			values.map((value, index) => {
				if (value?.kind === 'constant') return { value: value.value, primitive: value.primitive };
				const node = nodes ? unwrap(nodes[index]) : origin;
				if (isCallableValue(value)) return passedFunction(value, node, importer);
				if (value?.kind === 'snapshot') return passedSnapshot(value);
				if (value?.kind === 'state-tuple') {
					const setter = passedFunction(value.setter, node, importer);
					return { ...passedSnapshot(value.snapshot), kind: 'state-tuple', setter, tuple: value };
				}
				if (value?.kind === 'ref') return { kind: 'ref' };
				if (value === HELPER_PROP_BINDING) return { kind: 'prop' };
				return definitelyDefined(value)
					? { value: TRUTHY_VALUE, primitive: UNKNOWN_PRIMITIVE }
					: null;
			})
		);
	}

	/** Only this module knows the state itself, so just its rules go along. */
	function passedSnapshot({ array, shape }) {
		return { kind: 'snapshot', array, shape };
	}

	function passedFunction(value, origin, importer) {
		const updates = value.kind === 'setter' ? updatedValue(value) : value.updates;
		return {
			kind: 'function',
			updates: updates?.kind === 'snapshot' ? passedSnapshot(updates) : updates,
			value: callableTruthiness(value),
			run: (_callback, phase, args, caller) => {
				const enclosing = passedTo;
				passedTo = { ...importer, phase };
				try {
					const received = args && args.map((argument) => receivedFrom(importer.request, argument));
					return runPassed(value, origin, phase, received, caller);
				} finally {
					passedTo = enclosing;
				}
			},
		};
	}

	/** An argument an import gives a function of this module, whose functions are that import's. */
	function receivedFrom(request, argument) {
		if (argument?.kind === 'function') return { ...argument, request };
		if (argument?.kind !== 'state-tuple') return argument;
		return { ...argument, setter: { ...argument.setter, request } };
	}

	/** Runs a function this module passed to another, where that module calls it. */
	function runPassed(value, origin, phase, args, caller) {
		preservingCaller(() => {
			if (caller.dropped === undefined) runFor(caller, value, origin, phase, args);
			else {
				const parameters = args && args.map(exportedParameter);
				for (const callback of cleanupFunctions(value, [])) {
					const found = leaksOf(callback, args, caller);
					if (found.length === 0) continue;
					const effect = { callback, ref: false, dropsReturn: caller.dropped };
					const leaks = found.some(({ code }) => code === STRONG_EFFECT_RESOURCE_LEAK);
					const record = runSetup(effect, origin, phase, parameters, leaks);
					if (!leaks) finishImportedSetups(record);
				}
			}
		});
		// What it reaches is reported here, in its own body.
		return NO_FINDINGS;
	}

	/**
	 * Reports what running an imported `callee` reaches in its own module: during
	 * render, or in `context`. Returns what a render call returns, or null when
	 * that is unknown.
	 */
	function checkImportedCall(callee, scope, args, nodes, context) {
		const target = importedCallee(callee, scope);
		if (target === null) return null;
		const { request, imported } = target;
		const values = exportedArguments(args, nodes, callee, request);
		const result = options.importedCall(request, imported, values, context);
		reportReached(callee, result.found, request);
		return result.returned && { ...result, request };
	}

	/**
	 * Follows an imported call outside a checked render. An effect or cleanup runs
	 * it as setup does; elsewhere only a state value or a function it gets matters.
	 */
	function followImportedCall(node, callee, scope, phase) {
		const setup = phase === 'effect' && currentEffect !== null;
		const target = importedCallee(callee, scope);
		if (target === null) {
			const value = setup ? callableValue(callee, scope) : null;
			for (const { callback, module } of cleanupFunctions(value, [], 'imported-callback')) {
				trackImportedSetup(node, callee, argumentValues(node.arguments, scope), {
					request: module.request,
					check: (args, context) => module.run(callback, phase, args, context),
				});
			}
			return;
		}
		const args = argumentValues(node.arguments, scope);
		const passes = args?.some(runsImporter);
		if (exportedCodes === NO_CODES && exportedFindings !== null && !passes) return;
		if (
			!setup &&
			phase !== 'cleanup' &&
			!(phase === 'render' && (passes || args?.includes(HELPER_PROP_BINDING))) &&
			!args?.some((value) => value?.kind === 'snapshot' || value?.kind === 'state-tuple')
		)
			return;
		checkImportedCall(callee, scope, args, node.arguments, { phase, caller: callerState() });
		if (setup) trackImportedSetup(node, callee, args, importedSetup(target));
	}

	/** Whether a call that gets `value` can run a function of this module. */
	function runsImporter(value) {
		return isCallableValue(value) || value?.kind === 'state-tuple';
	}

	/** The state a function another module runs for this one has to keep. */
	function callerState(setup = false) {
		return {
			ref: currentEffect && currentEffect.ref === true,
			setup,
			effectOwnsWrites,
			insidePureCallback,
			insideDerivedCallback,
			currentFunctionChecksImpureCalls,
			currentFunctionChecksRenderReads,
		};
	}

	function importedSetup({ request, imported }) {
		return {
			request,
			check: (args, context) => options.importedCall(request, imported, args, context).found,
		};
	}

	/** Remembers a call that may acquire a resource until its effect is complete. */
	function trackImportedSetup(node, callee, args, target) {
		if (currentEffect.ref || currentEffect.snapshot || currentEffect.iteration) return;
		// Whether it runs the functions it got was already checked.
		const values = args?.map((value) => (runsImporter(value) ? DEFINED_ARGUMENT : value));
		(currentEffect.setups ??= []).push({
			node,
			callee,
			target,
			args: exportedArguments(values ?? null),
		});
	}

	/**
	 * Reports the resources an effect's imported calls leave acquired. Any cleanup
	 * but the one such a call returns may release them where this module cannot see.
	 */
	function finishEffect(record) {
		const { callback } = record;
		effectPolicy.finishEffect(
			record,
			callback?.kind === 'callback' && callback.node.async === true,
		);
		finishImportedSetups(record);
	}

	function finishImportedSetups({ setups, returned = [], dropsReturn }) {
		for (const { node, callee, target, args } of setups ?? []) {
			if (returned.some((value) => value !== node)) continue;
			const dropped = returned.length > 0 ? dropsReturn === true : droppedCalls.has(node);
			const cleans = returned.length > 0 && !dropped;
			reportReached(callee, target.check(args, { dropped, cleans }), target.request);
		}
	}

	function reportReached(node, found, request) {
		for (const finding of found) {
			const message =
				finding.code === STRONG_RENDER_IMPURE_CALL && exportedFindings === null
					? renderPolicy.impureMessage(node, finding.message)
					: finding.message;
			report(finding.code, node, message, [], 'error', { ...finding, request });
		}
	}

	function unshadowedGlobal(node, scope, name) {
		const value = unwrap(node);
		return value?.type === 'Identifier' && value.name === name && resolve(scope, name) === null;
	}

	function reportEffectEventCall(node) {
		report(
			STRONG_RENDER_EFFECT_EVENT_CALL,
			node,
			'Strong mode does not allow calling an Effect Event during render. Call it from an effect or a later event or subscription callback.',
		);
	}

	// Every path through `await argument` waits on work that may be pending:
	// the path's own evaluation awaits, or the value it awaits may not be settled.
	// Like `if (c) await work;`, a path that resumes in a microtask keeps the
	// following code in synchronous setup. A local `const` keeps the paths of
	// its initializer, which ran earlier in the same function; `followedInits`
	// stops a self-referencing initializer.
	const followedInits = new Set();
	function awaitYields(argument) {
		const node = unwrap(argument);
		if (node?.type === 'Identifier') {
			const init = effectPolicy.localInit(node);
			if (init !== null && !followedInits.has(init)) {
				followedInits.add(init);
				try {
					return awaitYields(init);
				} finally {
					followedInits.delete(init);
				}
			}
		}
		if (alwaysAwaits(node)) return true;
		if (node?.type === 'ConditionalExpression' || node?.type === 'LogicalExpression') {
			const only = effectPolicy.selected(node);
			if (only !== null) return awaitYields(only);
			// A falsy left operand of `&&` is the awaited value, and it is never a
			// thenable: that path resumes in a microtask.
			if (node.operator === '&&') return false;
			return node.type === 'ConditionalExpression'
				? awaitYields(node.consequent) && awaitYields(node.alternate)
				: awaitYields(node.left) && awaitYields(node.right);
		}
		if (node?.type === 'SequenceExpression') return awaitYields(node.expressions?.at(-1));
		return !effectPolicy.zeroDelayAwait(node);
	}

	function alwaysAwaits(expression) {
		const node = unwrap(expression);
		if (node == null) return false;
		switch (node.type) {
			case 'AwaitExpression':
				// Inside effect-owned work, awaiting a settled value resumes in a
				// microtask, before the next paint: it does not end synchronous setup.
				return currentEffect === null || awaitYields(node.argument);
			case 'SequenceExpression':
				return (node.expressions ?? []).some(alwaysAwaits);
			case 'CallExpression':
			case 'NewExpression':
				return (
					alwaysAwaits(node.callee) ||
					(node.optional !== true &&
						(node.arguments ?? []).some(alwaysAwaits) &&
						!optionalChainCanSkip(node.callee))
				);
			case 'ClassExpression':
				return alwaysAwaits(node.superClass);
			case 'AssignmentExpression':
				return (
					alwaysAwaits(node.left) ||
					(node.operator !== '&&=' &&
						node.operator !== '||=' &&
						node.operator !== '??=' &&
						alwaysAwaits(node.right))
				);
			case 'BinaryExpression':
				return alwaysAwaits(node.left) || alwaysAwaits(node.right);
			case 'LogicalExpression': {
				// A known left operand decides whether the right one runs.
				const left = effectPolicy.literal(node.left);
				const right =
					left !== null &&
					(node.operator === '??'
						? left.value == null
						: node.operator === '&&'
							? Boolean(left.value)
							: !left.value);
				return alwaysAwaits(node.left) || (right && alwaysAwaits(node.right));
			}
			case 'ConditionalExpression': {
				const test = effectPolicy.literal(node.test);
				return (
					alwaysAwaits(node.test) ||
					(test === null
						? alwaysAwaits(node.consequent) && alwaysAwaits(node.alternate)
						: alwaysAwaits(test.value ? node.consequent : node.alternate))
				);
			}
			case 'UnaryExpression':
			case 'UpdateExpression':
				return alwaysAwaits(node.argument);
			case 'MemberExpression':
				return (
					alwaysAwaits(node.object) ||
					(node.optional !== true &&
						node.computed === true &&
						alwaysAwaits(node.property) &&
						!optionalChainCanSkip(node.object))
				);
			case 'ArrayExpression':
				return (node.elements ?? []).some(alwaysAwaits);
			case 'ObjectExpression':
				return (node.properties ?? []).some((property) =>
					property.type === 'SpreadElement'
						? alwaysAwaits(property.argument)
						: (property.computed === true && alwaysAwaits(property.key)) ||
							(property.kind === 'init' &&
								property.method !== true &&
								alwaysAwaits(property.value)),
				);
			case 'SpreadElement':
				return alwaysAwaits(node.argument);
			case 'TemplateLiteral':
				return (node.expressions ?? []).some(alwaysAwaits);
			case 'TaggedTemplateExpression':
				return alwaysAwaits(node.tag) || alwaysAwaits(node.quasi);
			default:
				return false;
		}
	}

	function patternAlwaysAwaits(pattern) {
		switch (pattern?.type) {
			case 'ArrayPattern':
				return (pattern.elements ?? []).some(patternAlwaysAwaits);
			case 'ObjectPattern':
				return (pattern.properties ?? []).some(
					(property) =>
						(property.computed === true && alwaysAwaits(property.key)) ||
						patternAlwaysAwaits(property.argument ?? property.value),
				);
			case 'AssignmentPattern':
				return patternAlwaysAwaits(pattern.left);
			case 'RestElement':
				return patternAlwaysAwaits(pattern.argument);
			default:
				return false;
		}
	}

	// Bit 1 exits this loop before an await; bit 2 reaches its test synchronously.
	function doWhileSynchronousControl(statement, nestedBreaks = 0, nestedLoops = 0, labels = null) {
		switch (statement?.type) {
			case 'BreakStatement': {
				if (statement.label == null) return nestedBreaks === 0 ? 1 : 0;
				for (let label = labels; label; label = label.parent) {
					if (label.name === statement.label.name) return 0;
				}
				return 1;
			}
			case 'ContinueStatement': {
				if (statement.label == null) return nestedLoops === 0 ? 2 : 0;
				for (let label = labels; label; label = label.parent) {
					if (label.name === statement.label.name) return 0;
				}
				return 2;
			}
			case 'BlockStatement':
			case 'JSXCodeBlock': {
				let control = 0;
				for (const child of statement.body ?? []) {
					control |= doWhileSynchronousControl(child, nestedBreaks, nestedLoops, labels);
					if (
						statementAlwaysAwaits(child) ||
						child.type === 'BreakStatement' ||
						child.type === 'ContinueStatement' ||
						child.type === 'ReturnStatement' ||
						child.type === 'ThrowStatement'
					) {
						return control;
					}
				}
				return control;
			}
			case 'IfStatement':
				return alwaysAwaits(statement.test)
					? 0
					: doWhileSynchronousControl(statement.consequent, nestedBreaks, nestedLoops, labels) |
							doWhileSynchronousControl(statement.alternate, nestedBreaks, nestedLoops, labels);
			case 'LabeledStatement':
				return doWhileSynchronousControl(statement.body, nestedBreaks, nestedLoops, {
					name: statement.label.name,
					parent: labels,
				});
			case 'SwitchStatement': {
				if (alwaysAwaits(statement.discriminant)) return 0;
				let control = 0;
				for (const branch of statement.cases ?? []) {
					for (const child of branch.consequent ?? []) {
						control |= doWhileSynchronousControl(child, nestedBreaks + 1, nestedLoops, labels);
						if (statementAlwaysAwaits(child) || child.type === 'BreakStatement') break;
					}
				}
				return control;
			}
			case 'ForStatement':
			case 'ForInStatement':
			case 'ForOfStatement':
			case 'WhileStatement':
			case 'DoWhileStatement':
				return statementAlwaysAwaits(statement)
					? 0
					: doWhileSynchronousControl(statement.body, nestedBreaks + 1, nestedLoops + 1, labels);
			case 'TryStatement':
				if (statement.finalizer != null && statementAlwaysAwaits(statement.finalizer)) return 0;
				return (
					doWhileSynchronousControl(statement.block, nestedBreaks, nestedLoops, labels) |
					(catchRunsSynchronously(statement)
						? doWhileSynchronousControl(statement.handler.body, nestedBreaks, nestedLoops, labels)
						: 0) |
					(tryClausesSyncOutcome(statement) !== 0
						? doWhileSynchronousControl(statement.finalizer, nestedBreaks, nestedLoops, labels)
						: 0)
				);
			default:
				return 0;
		}
	}

	function switchCaseAlwaysAwaits(cases, start) {
		for (let index = start; index < cases.length; index++) {
			for (const statement of cases[index].consequent ?? []) {
				if (doWhileSynchronousControl(statement) !== 0) return false;
				if (statementAlwaysAwaits(statement)) return true;
				if (
					statement.type === 'BreakStatement' ||
					statement.type === 'ContinueStatement' ||
					statement.type === 'ReturnStatement' ||
					statement.type === 'ThrowStatement'
				) {
					return false;
				}
			}
		}
		return false;
	}

	function statementAlwaysAwaits(statement) {
		switch (statement?.type) {
			case 'ExpressionStatement':
				return alwaysAwaits(statement.expression);
			case 'VariableDeclaration':
				return (statement.declarations ?? []).some(
					(declaration) => alwaysAwaits(declaration.init) || patternAlwaysAwaits(declaration.id),
				);
			case 'ClassDeclaration':
				return alwaysAwaits(statement.superClass);
			case 'ReturnStatement':
			case 'ThrowStatement':
				return alwaysAwaits(statement.argument);
			case 'BlockStatement':
			case 'JSXCodeBlock':
				for (const child of statement.body ?? []) {
					if (statementAlwaysAwaits(child)) return true;
				}
				return false;
			case 'IfStatement':
				return (
					alwaysAwaits(statement.test) ||
					(statement.alternate != null &&
						statementAlwaysAwaits(statement.consequent) &&
						statementAlwaysAwaits(statement.alternate))
				);
			case 'ForStatement':
				return (
					(statement.init?.type === 'VariableDeclaration'
						? statementAlwaysAwaits(statement.init)
						: alwaysAwaits(statement.init)) || alwaysAwaits(statement.test)
				);
			case 'ForInStatement':
				return alwaysAwaits(statement.right);
			case 'ForOfStatement':
				return statement.await === true || alwaysAwaits(statement.right);
			case 'WhileStatement':
				return alwaysAwaits(statement.test);
			case 'LabeledStatement':
				return (
					statementAlwaysAwaits(statement.body) &&
					(statement.body?.type === 'DoWhileStatement' ||
						doWhileSynchronousControl(statement.body) === 0)
				);
			case 'SwitchStatement': {
				if (alwaysAwaits(statement.discriminant)) return true;
				const cases = statement.cases ?? [];
				if (!cases.some((branch) => branch.test == null)) {
					return alwaysAwaits(cases[0]?.test);
				}
				let searchAwaits = false;
				const fallbackAwaits = cases.some((branch) => alwaysAwaits(branch.test));
				for (let index = 0; index < cases.length; index++) {
					const branch = cases[index];
					if (branch.test != null && alwaysAwaits(branch.test)) searchAwaits = true;
					if (
						!(branch.test == null ? fallbackAwaits : searchAwaits) &&
						!switchCaseAlwaysAwaits(cases, index)
					) {
						return false;
					}
				}
				return true;
			}
			case 'DoWhileStatement': {
				const control = doWhileSynchronousControl(statement.body);
				const bodyAwaits = statementAlwaysAwaits(statement.body) && control === 0;
				return (control & 1) === 0 && (bodyAwaits || alwaysAwaits(statement.test));
			}
			case 'TryStatement':
				return (
					(statement.finalizer != null && statementAlwaysAwaits(statement.finalizer)) ||
					(statementAlwaysAwaits(statement.block) &&
						(!catchRunsSynchronously(statement) || statementAlwaysAwaits(statement.handler.body)))
				);
			default:
				return false;
		}
	}

	// A catch clause runs synchronously only when its try block can throw before
	// the block's first guaranteed await.
	function catchRunsSynchronously(statement) {
		return (
			statement.handler != null && (statementsSyncOutcome(statement.block?.body) & SYNC_THROW) !== 0
		);
	}

	// How the try block, and a catch clause it enters synchronously, can finish
	// before yielding. A finally clause runs synchronously only when this is nonzero.
	function tryClausesSyncOutcome(statement) {
		const block = statementsSyncOutcome(statement.block?.body);
		if (statement.handler == null || (block & SYNC_THROW) === 0) return block;
		return (
			(block & ~SYNC_THROW) |
			(patternThrowsBeforeAwait(statement.handler.param) ? SYNC_THROW : 0) |
			statementsSyncOutcome(statement.handler.body?.body)
		);
	}

	function statementsSyncOutcome(statements) {
		let outcome = 0;
		for (const statement of statements ?? []) {
			const next = statementSyncOutcome(statement);
			outcome |= next & ~SYNC_NORMAL;
			if ((next & SYNC_NORMAL) === 0) return outcome;
		}
		return outcome | SYNC_NORMAL;
	}

	function expressionSyncOutcome(expression) {
		return (
			(throwsBeforeAwait(expression) ? SYNC_THROW : 0) |
			(alwaysAwaits(expression) ? 0 : SYNC_NORMAL)
		);
	}

	function statementSyncOutcome(statement) {
		switch (statement?.type) {
			case 'FunctionDeclaration':
				return SYNC_NORMAL;
			case 'ExpressionStatement':
				return expressionSyncOutcome(statement.expression);
			case 'VariableDeclaration': {
				if (statement.kind !== 'const' && statement.kind !== 'let' && statement.kind !== 'var') {
					return SYNC_ANY;
				}
				let outcome = 0;
				for (const declaration of statement.declarations ?? []) {
					if (throwsBeforeAwait(declaration.init)) outcome |= SYNC_THROW;
					if (alwaysAwaits(declaration.init)) return outcome;
					if (patternThrowsBeforeAwait(declaration.id)) outcome |= SYNC_THROW;
					if (patternAlwaysAwaits(declaration.id)) return outcome;
				}
				return outcome | SYNC_NORMAL;
			}
			case 'ReturnStatement':
				return (
					(throwsBeforeAwait(statement.argument) ? SYNC_THROW : 0) |
					(alwaysAwaits(statement.argument) ? 0 : SYNC_EXIT)
				);
			case 'ThrowStatement':
				return throwsBeforeAwait(statement.argument) || !alwaysAwaits(statement.argument)
					? SYNC_THROW
					: 0;
			case 'BreakStatement':
			case 'ContinueStatement':
				return SYNC_EXIT;
			case 'BlockStatement':
				return statementsSyncOutcome(statement.body);
			case 'IfStatement': {
				const test = expressionSyncOutcome(statement.test);
				if ((test & SYNC_NORMAL) === 0) return test;
				return (
					(test & SYNC_THROW) |
					statementSyncOutcome(statement.consequent) |
					(statement.alternate == null ? SYNC_NORMAL : statementSyncOutcome(statement.alternate))
				);
			}
			case 'LabeledStatement': {
				// A break to this label completes the labeled statement normally.
				const body = statementSyncOutcome(statement.body);
				return (body & SYNC_EXIT) !== 0 ? body | SYNC_NORMAL : body;
			}
			case 'TryStatement': {
				const clauses = tryClausesSyncOutcome(statement);
				if (statement.finalizer == null || clauses === 0) return clauses;
				// A finally clause that completes normally resumes the pending completion.
				const finalizer = statementsSyncOutcome(statement.finalizer.body);
				return (finalizer & ~SYNC_NORMAL) | ((finalizer & SYNC_NORMAL) !== 0 ? clauses : 0);
			}
			default:
				// Loops, switches, classes, using declarations and unmodelled syntax.
				return SYNC_ANY;
		}
	}

	// Whether evaluating an expression can throw before it passes a guaranteed
	// await. As elsewhere in Strong analysis, property reads and implicit
	// coercions do not run code; invocations, iteration and unmodelled syntax can.
	function throwsBeforeAwait(expression) {
		const node = unwrap(expression);
		if (node == null) return false;
		switch (node.type) {
			case 'Literal':
			case 'Identifier':
			case 'ThisExpression':
			case 'Super':
			case 'MetaProperty':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				return false;
			case 'AwaitExpression':
				// A settled await in effect work resumes before the next paint, so a
				// rejection it delivers still reaches a catch during setup.
				return awaitedOperandThrows(node.argument) || !alwaysAwaits(node);
			case 'ImportExpression':
				// Dynamic import reports every failure through its promise.
				return expressionsThrowBeforeAwait([node.source, node.options]);
			case 'CallExpression':
			case 'NewExpression':
				return invocationThrowsBeforeAwait(node, false);
			case 'MemberExpression':
				return (
					throwsBeforeAwait(node.object) ||
					(node.computed === true && !alwaysAwaits(node.object) && throwsBeforeAwait(node.property))
				);
			case 'SequenceExpression':
			case 'TemplateLiteral':
				return expressionsThrowBeforeAwait(node.expressions);
			case 'ArrayExpression':
				return expressionsThrowBeforeAwait(node.elements);
			case 'SpreadElement':
				// Array and argument spreads run the iterator protocol.
				return throwsBeforeAwait(node.argument) || !alwaysAwaits(node.argument);
			case 'ObjectExpression':
				return expressionsThrowBeforeAwait(
					(node.properties ?? []).flatMap((property) =>
						property.type === 'SpreadElement'
							? [property.argument]
							: [property.computed === true ? property.key : null, property.value],
					),
				);
			case 'UnaryExpression':
			case 'UpdateExpression':
				return throwsBeforeAwait(node.argument);
			case 'BinaryExpression':
			case 'LogicalExpression':
				return expressionsThrowBeforeAwait([node.left, node.right]);
			case 'ConditionalExpression':
				return (
					throwsBeforeAwait(node.test) ||
					(!alwaysAwaits(node.test) &&
						(throwsBeforeAwait(node.consequent) || throwsBeforeAwait(node.alternate)))
				);
			case 'AssignmentExpression': {
				const target = unwrap(node.left);
				if (target?.type !== 'ObjectPattern' && target?.type !== 'ArrayPattern') {
					return expressionsThrowBeforeAwait([node.left, node.right]);
				}
				return (
					throwsBeforeAwait(node.right) ||
					(!alwaysAwaits(node.right) && patternThrowsBeforeAwait(target))
				);
			}
			default:
				// Tagged templates, classes, yield, JSX and unmodelled syntax.
				return true;
		}
	}

	function expressionsThrowBeforeAwait(expressions) {
		for (const expression of expressions ?? []) {
			if (throwsBeforeAwait(expression)) return true;
			if (alwaysAwaits(expression)) return false;
		}
		return false;
	}

	// Strong trusts an awaited call, and each call it chains from through
	// then/catch/finally, to report failure by rejecting. The callee and the
	// arguments of those calls still evaluate before the function yields.
	function awaitedOperandThrows(expression) {
		const node = unwrap(expression);
		return node?.type === 'CallExpression' || node?.type === 'NewExpression'
			? invocationThrowsBeforeAwait(node, true)
			: throwsBeforeAwait(node);
	}

	function invocationThrowsBeforeAwait(node, awaited) {
		const callee = unwrap(node.callee);
		const chained =
			awaited &&
			callee?.type === 'MemberExpression' &&
			callee.computed !== true &&
			(callee.property?.name === 'then' ||
				callee.property?.name === 'catch' ||
				callee.property?.name === 'finally');
		if (chained ? awaitedOperandThrows(callee.object) : throwsBeforeAwait(callee)) return true;
		if (alwaysAwaits(callee)) return false;
		const combinator = awaited && isPromiseCombinator(callee);
		for (let index = 0; index < (node.arguments?.length ?? 0); index++) {
			const argument = node.arguments[index];
			const elements =
				combinator && index === 0 && unwrap(argument)?.type === 'ArrayExpression'
					? unwrap(argument).elements
					: null;
			if (elements !== null ? promiseElementsThrow(elements) : throwsBeforeAwait(argument)) {
				return true;
			}
			if (alwaysAwaits(argument)) return false;
		}
		return !awaited;
	}

	// Promise.all, allSettled, any and race consume each element of an array
	// literal as a promise, so a call written as an element is trusted like the
	// awaited call. Spread elements still iterate synchronously.
	function promiseElementsThrow(elements) {
		for (const element of elements ?? []) {
			if (
				element?.type === 'SpreadElement'
					? throwsBeforeAwait(element)
					: awaitedOperandThrows(element)
			) {
				return true;
			}
			if (alwaysAwaits(element)) return false;
		}
		return false;
	}

	let promiseBound;
	function isPromiseCombinator(callee) {
		if (
			callee?.type !== 'MemberExpression' ||
			callee.computed === true ||
			unwrap(callee.object)?.type !== 'Identifier' ||
			unwrap(callee.object).name !== 'Promise' ||
			!PROMISE_COMBINATORS.has(callee.property?.name)
		) {
			return false;
		}
		// Any binding named Promise in the module turns the combinator trust off.
		promiseBound ??= bindsName(ast, 'Promise');
		return !promiseBound;
	}

	function patternThrowsBeforeAwait(pattern) {
		if (pattern == null) return false;
		switch (pattern.type) {
			case 'Identifier':
				return false;
			case 'ObjectPattern':
				for (const property of pattern.properties ?? []) {
					const key = property.computed === true ? property.key : null;
					if (throwsBeforeAwait(key)) return true;
					if (alwaysAwaits(key)) return false;
					const target = property.type === 'RestElement' ? property.argument : property.value;
					if (patternThrowsBeforeAwait(target)) return true;
					if (patternAlwaysAwaits(target)) return false;
				}
				return false;
			case 'AssignmentPattern':
				// A default evaluates only for undefined values, before the binding.
				return throwsBeforeAwait(pattern.right) || patternThrowsBeforeAwait(pattern.left);
			default:
				// Array patterns run the iterator protocol.
				return true;
		}
	}

	function continuedChainAlwaysAwaits(expression, groupedOptional = false) {
		if (expression?.type === 'ChainExpression') {
			return groupedOptional
				? continuedChainAlwaysAwaits(expression.expression)
				: alwaysAwaits(expression);
		}
		const node = unwrap(expression);
		if (node == null) return false;
		if (node.type === 'MemberExpression') {
			return (
				continuedChainAlwaysAwaits(node.object) ||
				(node.computed === true && alwaysAwaits(node.property))
			);
		}
		if (node.type === 'CallExpression') {
			return continuedChainAlwaysAwaits(node.callee) || (node.arguments ?? []).some(alwaysAwaits);
		}
		return alwaysAwaits(node);
	}

	function phaseAfter(expression, phase, continued = false, groupedOptional = false) {
		if (!currentFunctionIsAsync || phase === 'deferred') return phase;
		if (
			alwaysAwaits(expression) ||
			(continued &&
				((optionalChainCanSkip(expression) && continuedChainAlwaysAwaits(expression)) ||
					(groupedOptional && continuedChainAlwaysAwaits(expression, true))))
		) {
			return 'deferred';
		}
		return phase;
	}

	function visitExpressionList(expressions, scope, phase, executor = null) {
		let executionPhase = phase;
		for (const expression of expressions ?? []) {
			visit(expression, scope, executionPhase, true, expression === executor);
			executionPhase = phaseAfter(expression, executionPhase);
		}
		return executionPhase;
	}

	function visitStatements(statements, scope, phase) {
		let executionPhase = phase;
		const guards = currentEffect === null ? undefined : effectPolicy.saveGuards();
		for (const statement of statements ?? []) {
			visit(statement, scope, executionPhase);
			if (executionPhase !== 'render' && executionPhase !== 'effect') {
				statePolicy.recordUpdate(statement, scope);
			}
			if (
				statement.type === 'ReturnStatement' ||
				statement.type === 'ThrowStatement' ||
				statement.type === 'BreakStatement' ||
				statement.type === 'ContinueStatement' ||
				(currentEffect !== null && branchAlwaysExits(statement))
			) {
				break;
			}
			if (currentEffect !== null) effectPolicy.statementGuard(statement, branchAlwaysExits);
			if (
				currentFunctionIsAsync &&
				executionPhase !== 'deferred' &&
				statementAlwaysAwaits(statement)
			) {
				executionPhase = 'deferred';
			}
		}
		if (guards !== undefined) effectPolicy.restoreGuards(guards);
		return executionPhase;
	}

	function createFunctionScope(node, parentScope, args = null) {
		const body = node.body;
		const statements =
			body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock' ? body.body : [];
		const scope = createScope(parentScope, 'function', statements, node.params ?? []);
		predeclareHoistedVars(body, scope);
		if (node.type === 'FunctionExpression' && node.id?.name && !scope.bindings.has(node.id.name)) {
			scope.bindings.set(node.id.name, { kind: 'callback', node, scope: parentScope });
		}
		if (args !== null) {
			for (let index = 0; index < (node.params?.length ?? 0); index++) {
				const parameter = node.params[index];
				if (parameter.type === 'Identifier' && !isReassigned(parameter)) {
					scope.bindings.set(parameter.name, args[index] ?? UNDEFINED_BINDING);
				}
			}
		}
		return scope;
	}

	function definitelyDefined(value) {
		if (value === GLOBAL_OBJECT_BINDING) return true;
		if (value?.kind === 'constant' && value.primitive !== UNKNOWN_PRIMITIVE) {
			return value.primitive !== undefined;
		}
		if (isCallableValue(value)) return (callableTruthiness(value) & UNDEFINED_VALUE) === 0;
		return (
			value?.kind === 'ref' ||
			value?.kind === 'state-tuple' ||
			(value?.kind === 'constant' && (value.value & UNDEFINED_VALUE) === 0)
		);
	}

	function visitParameters(node, parentScope, phase, args) {
		const parameters = node.params ?? [];
		const parameterScope = createScope(parentScope, 'function', [], parameters);
		function bindGetter(identifier, binding) {
			if (identifier?.type === 'Identifier' && !isReassigned(identifier)) {
				parameterScope.bindings.set(identifier.name, binding);
			}
		}
		if (
			node.type === 'FunctionExpression' &&
			node.id?.name &&
			!parameterScope.bindings.has(node.id.name)
		) {
			parameterScope.bindings.set(node.id.name, { kind: 'callback', node, scope: parentScope });
		}
		for (let index = 0; index < parameters.length; index++) {
			let parameter = parameters[index];
			if (parameter.type === 'TSParameterProperty') parameter = parameter.parameter;
			let value = args === null ? OTHER_BINDING : (args[index] ?? UNDEFINED_BINDING);
			if (parameter.type === 'AssignmentPattern') {
				const usesDefault = !definitelyDefined(value);
				if (usesDefault) visit(parameter.right, parameterScope, phase);
				const defaultValue = usesDefault
					? expressionBinding(parameter.right, parameterScope)
					: null;
				// A default replaces only `undefined`; otherwise the parameter is the
				// state value the updater, reducer, or helper received.
				value =
					value?.kind === 'prop' || value?.kind === 'snapshot' || value?.kind === 'derived-state'
						? value
						: value.kind === 'constant' && value.primitive === undefined
							? defaultValue
							: definitelyDefined(value)
								? value
								: defaultValue?.kind === 'getter' ||
									  defaultValue?.kind === 'state-tuple' ||
									  defaultValue === GLOBAL_OBJECT_BINDING ||
									  defaultValue?.kind === 'ambient'
									? defaultValue
									: OTHER_BINDING;
				visitPatternExpressions(
					parameter.left,
					parameterScope,
					usesDefault ? phaseAfter(parameter.right, phase) : phase,
					parameter.left.type === 'ObjectPattern' &&
						(value?.kind === 'ref' ||
							(usesDefault && isRefObject(parameter.right, parameterScope))),
					value,
				);
				bindStateGetterPattern(parameter.left, value, parameterScope, bindGetter);
				bindAmbientPattern(parameter.left, value, parameterScope, bindGetter);
				if (value?.kind === 'prop')
					bindPropPattern(parameter.left, bindGetter, value === DIRECT_PROP_BINDING);
				else if (value === HELPER_PROP_BINDING) bindHelperPropPattern(parameter.left, bindGetter);
				parameter = parameter.left;
			} else {
				visitPatternExpressions(parameter, parameterScope, phase, value?.kind === 'ref', value);
				bindStateGetterPattern(parameter, value, parameterScope, bindGetter);
				bindAmbientPattern(parameter, value, parameterScope, bindGetter);
				if (value?.kind === 'prop')
					bindPropPattern(parameter, bindGetter, value === DIRECT_PROP_BINDING);
				else if (value === HELPER_PROP_BINDING) bindHelperPropPattern(parameter, bindGetter);
			}
			if (value?.kind === 'snapshot' && parameter.type !== 'Identifier') {
				bindSnapshotPattern(parameter, value, bindGetter, snapshotPatternProperty(parameterScope));
			} else if (value?.kind === 'state-tuple') {
				bindTuplePattern(parameter, value, parameterScope, bindGetter);
			}
			if (parameter.type === 'Identifier' && !isReassigned(parameter)) {
				parameterScope.bindings.set(parameter.name, value);
			}
		}
		return parameterScope;
	}

	function visitFunction(node, parentScope, phase, args = null) {
		const enclosingFunction = currentFunction;
		const enclosingOwner = renderOwner;
		// A caller resumes synchronously when its callee first yields.
		const enclosingFlow = effectPolicy.saveFlow();
		const enclosingJumpTargets = jumpTargets;
		jumpTargets = null;
		if (currentEffect !== null && phase === 'effect')
			effectPolicy.setupFunction(currentEffect, node);
		currentFunction = node;
		if (
			(phase === 'render' && renderOwner === null) ||
			(!activeCallbacks.has(node) && hasRenderOutput(node))
		)
			renderOwner = node;
		if (args === null && phase === 'render' && hasRenderOutput(node) && !hookNamedRoots.has(node)) {
			// Component arguments are immutable prop projections. Custom hook
			// arguments remain unknown unless a caller supplies a proven value.
			args = (node.params ?? []).map(() => DIRECT_PROP_BINDING);
		}
		const enclosingFunctionIsAsync = currentFunctionIsAsync;
		const enclosingFunctionChecksImpureCalls = currentFunctionChecksImpureCalls;
		const enclosingFunctionChecksRenderReads = currentFunctionChecksRenderReads;
		currentFunctionIsAsync = node.async === true;
		if (phase === 'render' && !activeCallbacks.has(node)) {
			// Ordinary module helpers may be used only by events. Check their
			// standard calls when a known render root invokes them synchronously.
			currentFunctionChecksImpureCalls = currentFunctionChecksRenderReads =
				renderRoots.has(node) || node.body?.type === 'JSXCodeBlock';
		}
		try {
			const body = node.body;
			let functionScope;
			if ((node.params ?? []).every((parameter) => parameter.type === 'Identifier')) {
				functionScope = createFunctionScope(node, parentScope, args);
			} else {
				// Defaults run before the body environment exists. In particular,
				// body var/function declarations cannot shadow an outer default read.
				const parameterScope = visitParameters(node, parentScope, phase, args);
				functionScope = createScope(parameterScope, 'function');
				const names = new Map();
				for (const parameter of node.params ?? []) addPatternNames(parameter, names, OTHER_BINDING);
				for (const name of names.keys()) {
					functionScope.bindings.set(name, parameterScope.bindings.get(name));
				}
				if (body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock') {
					predeclareStatements(body.body, functionScope);
				}
				predeclareHoistedVars(body, functionScope);
			}
			if (phase === 'render' && currentFunctionChecksRenderReads) {
				functionScope.renderScope = true;
				if (renderRoots.has(node) || node.body?.type === 'JSXCodeBlock') {
					functionScope.componentOrHookScope = true;
				}
			}
			if (body?.type === 'BlockStatement' || body?.type === 'JSXCodeBlock') {
				renderPolicy.predeclareSchedulers(body.body, functionScope);
				const executionPhase = visitStatements(body.body, functionScope, phase);
				if (body.render) visit(body.render, functionScope, executionPhase);
				if (
					currentEffect?.acquisitions.length &&
					!currentEffect.snapshot &&
					effectCallbackIsCurrent(currentEffect.callback) &&
					!branchAlwaysExits(body)
				) {
					markEffectCleanup(null, functionScope);
				}
			} else {
				visit(body, functionScope, phase);
				// An expression body returns its value, so it can supply the cleanup
				// exactly like a block body's return statement.
				if (
					currentEffect !== null &&
					!currentEffect.snapshot &&
					effectCallbackIsCurrent(currentEffect.callback)
				) {
					markEffectCleanup(body, functionScope);
				}
				if (returnCollector?.fn === node) {
					returnCollector.shapes.push(returnShape(body, functionScope));
				}
			}
		} finally {
			currentFunction = enclosingFunction;
			renderOwner = enclosingOwner;
			effectPolicy.restoreFlow(enclosingFlow);
			jumpTargets = enclosingJumpTargets;
			currentFunctionIsAsync = enclosingFunctionIsAsync;
			currentFunctionChecksImpureCalls = enclosingFunctionChecksImpureCalls;
			currentFunctionChecksRenderReads = enclosingFunctionChecksRenderReads;
		}
	}

	function visitPatternExpressions(pattern, scope, phase, refSource = false, ambientSource = null) {
		let executionPhase = phase;
		if (pattern?.type === 'TSParameterProperty') {
			return visitPatternExpressions(pattern.parameter, scope, phase, refSource, ambientSource);
		} else if (pattern?.type === 'Identifier') {
			if (executionPhase === 'render') reportRetainedRowMutation(pattern, scope);
		} else if (pattern?.type === 'AssignmentPattern') {
			executionPhase = visitPatternExpressions(
				pattern.left,
				scope,
				executionPhase,
				refSource,
				ambientSource,
			);
			visit(pattern.right, scope, executionPhase);
		} else if (pattern?.type === 'ArrayPattern') {
			for (const element of pattern.elements ?? []) {
				executionPhase = visitPatternExpressions(element, scope, executionPhase);
			}
		} else if (pattern?.type === 'ObjectPattern') {
			let currentExcluded = false;
			for (const property of pattern.properties ?? []) {
				if (property.computed) {
					visit(property.key, scope, executionPhase);
					executionPhase = phaseAfter(property.key, executionPhase);
				}
				if (
					ambientSource === GLOBAL_OBJECT_BINDING &&
					executionPhase === 'render' &&
					currentFunctionChecksImpureCalls &&
					(property.type === 'RestElement' ||
						!LANGUAGE_GLOBALS.has(ambientPropertyKey(property, scope)))
				) {
					reportAmbientRead(property.type === 'RestElement' ? property : property.key);
				}
				const currentProperty =
					refSource &&
					property.type === 'Property' &&
					(property.computed
						? staticPrimitiveValue(property.key, scope)
						: (property.key?.name ?? property.key?.value)) === 'current';
				if (
					refSource &&
					executionPhase === 'render' &&
					currentFunctionChecksRenderReads &&
					(currentProperty || (property.type === 'RestElement' && !currentExcluded))
				) {
					reportRefRead(currentProperty ? property.key : property);
				}
				if (currentProperty) currentExcluded = true;
				executionPhase = visitPatternExpressions(
					property.argument ?? property.value,
					scope,
					executionPhase,
					false,
					ambientSource === null
						? null
						: ambientMemberBinding(ambientSource, ambientPropertyKey(property, scope)),
				);
			}
		} else if (pattern?.type === 'RestElement') {
			executionPhase = visitPatternExpressions(pattern.argument, scope, executionPhase);
		} else if (pattern?.type === 'MemberExpression') {
			visit(pattern, scope, executionPhase, false);
			executionPhase = phaseAfter(pattern, executionPhase, true);
			reportSnapshotWrite(pattern, scope, executionPhase);
			if (executionPhase === 'render') reportRetainedRowMutation(pattern, scope);
		}
		return executionPhase;
	}

	function bindStateGetterPattern(pattern, tuple, scope, bind) {
		if (tuple?.kind !== 'state-tuple') return;
		if (pattern?.type === 'ArrayPattern') {
			const element = pattern.elements?.[2];
			bind(element?.type === 'AssignmentPattern' ? element.left : element, tuple.getter);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type !== 'Property') continue;
				const key = property.computed
					? staticPrimitiveValue(property.key, scope)
					: property.key?.type === 'Identifier'
						? property.key.name
						: property.key?.value;
				if (key !== 2 && key !== '2') continue;
				const value = property.value;
				bind(value?.type === 'AssignmentPattern' ? value.left : value, tuple.getter);
			}
		}
	}

	function bindDeclarationValue(declaration, declarationKind, scope) {
		const target = declarationScope(scope, declarationKind);
		const initial = unwrap(declaration.init);
		function bind(identifier, value) {
			if (identifier?.type !== 'Identifier') return;
			target.bindings.set(
				identifier.name,
				declarationKind === 'const' || !isReassigned(identifier) ? value : OTHER_BINDING,
			);
		}
		if (options.importedCall && initial) initialScopes.set(initial, scope);
		const ambient = ambientReference(initial, scope);
		if (ambient !== null) {
			bindAmbientPattern(declaration.id, ambient, scope, bind);
			return;
		}
		if (
			initial?.type === 'CallExpression' &&
			importedHook(initial.callee, scope) === 'useTransition'
		) {
			bindTransitionPattern(declaration.id, scope, bind);
			return;
		}
		if (
			(declarationKind === 'const' || !isReassigned(declaration.id)) &&
			fetchFunction(initial, scope)
		) {
			bind(declaration.id, FETCH_BINDING);
			return;
		}
		const stateTuple = stateTupleBinding(initial, scope);
		const snapshot =
			stateTuple === null && declarationKind === 'const' ? snapshotBinding(initial, scope) : null;
		if (declaration.id?.type === 'ArrayPattern' && stateTuple) {
			bindSnapshotPattern(
				declaration.id.elements?.[0],
				stateTuple.snapshot,
				bind,
				snapshotPatternProperty(scope),
			);
			const element = declaration.id.elements?.[1];
			const setter = element?.type === 'AssignmentPattern' ? element.left : element;
			bind(setter, stateTuple.setter);
			bindStateGetterPattern(declaration.id, stateTuple, scope, bind);
		} else if (declaration.id?.type === 'ObjectPattern' && stateTuple) {
			for (const property of declaration.id.properties ?? []) {
				if (property.type !== 'Property') continue;
				const key = property.computed
					? staticPrimitiveValue(property.key, scope)
					: property.key?.type === 'Identifier'
						? property.key.name
						: property.key?.value;
				const value = property.value;
				const setter = value?.type === 'AssignmentPattern' ? value.left : value;
				if ((key === 1 || key === '1') && setter?.type === 'Identifier') {
					bind(setter, stateTuple.setter);
				} else if (key === 0 || key === '0') {
					bindSnapshotPattern(value, stateTuple.snapshot, bind, snapshotPatternProperty(scope));
				}
			}
			bindStateGetterPattern(declaration.id, stateTuple, scope, bind);
		} else if (declaration.id?.type === 'Identifier') {
			if (stateTuple) {
				bind(declaration.id, stateTuple);
			} else if (
				initial?.type === 'CallExpression' &&
				REF_HOOKS.has(importedHook(initial.callee, scope))
			) {
				bind(declaration.id, { kind: 'ref', declaration: declaration.id });
			} else if (
				initial?.type === 'CallExpression' &&
				importedSignalFactory(initial.callee, scope) === 'signal$'
			) {
				bind(declaration.id, { kind: 'signal' });
			} else if (isDomElementExpression(initial, scope)) {
				bind(declaration.id, { kind: 'dom-element' });
			} else if (declarationKind === 'const' && transitionStart(initial, scope)) {
				target.bindings.set(declaration.id.name, TRANSITION_START_BINDING);
			} else if (declarationKind === 'const' && stateTupleUpdater(initial, scope)) {
				target.bindings.set(declaration.id.name, stateTupleUpdater(initial, scope));
			} else if (declarationKind === 'const' && stateTupleGetter(initial, scope)) {
				target.bindings.set(declaration.id.name, STATE_GETTER_BINDING);
			} else if (snapshot !== null) {
				target.bindings.set(declaration.id.name, snapshot);
			} else if (declarationKind === 'const' && initial?.type === 'Identifier') {
				const value = resolve(scope, initial.name);
				if (
					value?.kind === 'setter' ||
					value?.kind === 'getter' ||
					value?.kind === 'ref' ||
					value?.kind === 'callback' ||
					value?.kind === 'callback-choice' ||
					value?.kind === 'effect-event' ||
					value?.kind === 'imported-callback' ||
					value?.request !== undefined ||
					value?.kind === 'comparator-options' ||
					value?.kind === 'linked-key' ||
					value?.kind === 'constant' ||
					value?.kind === 'transition-start' ||
					value?.kind === 'transition-tuple' ||
					value?.kind === 'returned-array' ||
					value?.kind === 'returned-object'
				) {
					target.bindings.set(declaration.id.name, value);
				} else if (value == null && initial.name === 'undefined') {
					target.bindings.set(declaration.id.name, UNDEFINED_BINDING);
				}
			} else if (
				(declarationKind === 'const' || !isReassigned(declaration.id)) &&
				FUNCTION_TYPES.has(initial?.type)
			) {
				target.bindings.set(declaration.id.name, { kind: 'callback', node: initial, scope });
			} else if (
				(declarationKind === 'const' || !isReassigned(declaration.id)) &&
				initial?.type === 'CallExpression' &&
				(importedHook(initial.callee, scope) === 'memo' ||
					importedHook(initial.callee, scope) === 'lazy') &&
				isInRenderScope(scope)
			) {
				target.bindings.set(declaration.id.name, { kind: 'render-component', scope });
			} else if (
				declarationKind === 'const' &&
				staticLinkedStateComparatorKey(initial, scope) !== null
			) {
				target.bindings.set(declaration.id.name, {
					kind: 'linked-key',
					value: staticLinkedStateComparatorKey(initial, scope),
				});
			} else if (
				declarationKind === 'const' &&
				(initial?.type === 'ObjectExpression' ||
					initial?.type === 'ConditionalExpression' ||
					initial?.type === 'LogicalExpression' ||
					initial?.type === 'SequenceExpression') &&
				hookComparatorOptionsExpression(initial, scope)
			) {
				target.bindings.set(declaration.id.name, {
					kind: 'comparator-options',
					node: initial,
					scope,
				});
			} else if (declarationKind === 'const') {
				const result = returnedExpression(initial, scope);
				if (result.callback !== null) {
					target.bindings.set(declaration.id.name, result.callback);
					return;
				}
				const primitive = result.primitive;
				let value = result.value;
				if (value === UNKNOWN_VALUE && primitive !== UNKNOWN_PRIMITIVE) {
					value = primitiveValueMask(primitive);
				}
				if (value !== UNKNOWN_VALUE && directPropBinding(initial, scope) === null) {
					target.bindings.set(declaration.id.name, {
						kind: 'constant',
						value,
						primitive,
					});
				}
			}
		} else if (snapshot !== null) {
			bindSnapshotPattern(declaration.id, snapshot, bind, snapshotPatternProperty(scope));
		}
		// Proven callable, tuple and option bindings must keep their original
		// semantics. Projection provenance fills only otherwise unknown values.
		if (
			stateTuple === null &&
			snapshot === null &&
			(declarationKind === 'const' || !isReassigned(declaration.id))
		) {
			const known =
				declaration.id?.type === 'Identifier' ? target.bindings.get(declaration.id.name) : null;
			if (known == null || known.kind === 'other') {
				const directProp = directPropBinding(initial, scope);
				const prop = directProp !== null || propProjection(initial, scope);
				// A value mixing props and state keeps its state provenance so effect
				// reads still link to the writer; the prop flag keeps the eager
				// initializer check.
				const states =
					declaration.id?.type === 'Identifier' ? projectedStates(initial, scope) : null;
				if (states !== null) {
					// The initializer lets an Effect Event tell a stale input from a captured one.
					bind(declaration.id, { kind: 'derived-state', states, prop, init: initial, scope });
				} else if (directProp === HELPER_PROP_BINDING) {
					bindHelperPropPattern(declaration.id, bind);
				} else if (prop) bindPropPattern(declaration.id, bind, directProp === DIRECT_PROP_BINDING);
			}
		}
		const shape = initial?.type === 'CallExpression' ? callShapes.get(initial) : undefined;
		if (shape !== undefined && stateTuple === null) {
			bindReturnedShape(declaration.id, shape, scope, bind);
		}
	}

	function bindTransitionPattern(pattern, scope, bind) {
		if (pattern?.type === 'Identifier') {
			bind(pattern, TRANSITION_TUPLE_BINDING);
		} else if (pattern?.type === 'ArrayPattern') {
			const element = pattern.elements?.[1];
			bind(
				element?.type === 'AssignmentPattern' ? element.left : element,
				TRANSITION_START_BINDING,
			);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type !== 'Property') continue;
				const key = property.computed
					? staticPrimitiveValue(property.key, scope)
					: (property.key?.name ?? property.key?.value);
				const value = property.value;
				if (key === 1 || key === '1') {
					bind(value?.type === 'AssignmentPattern' ? value.left : value, TRANSITION_START_BINDING);
				}
			}
		}
	}

	function transitionStart(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') return resolve(scope, node.name)?.kind === 'transition-start';
		if (returnedMember(node, scope)?.kind === 'transition-start') return true;
		if (node?.type !== 'MemberExpression' || node.computed !== true) return false;
		const object = unwrap(node.object);
		const key = staticPrimitiveValue(node.property, scope);
		return (
			(key === 1 || key === '1') &&
			((object?.type === 'Identifier' &&
				resolve(scope, object.name)?.kind === 'transition-tuple') ||
				transitionTuple(object, scope))
		);
	}

	// A `useTransition()` call, or a local call that returned its tuple.
	function transitionTuple(node, scope) {
		return (
			node?.type === 'CallExpression' &&
			(importedHook(node.callee, scope) === 'useTransition' ||
				callShapes.get(node) === TRANSITION_TUPLE_BINDING)
		);
	}

	// Only values whose provenance matters to effect checks cross a custom-hook
	// return: state tuples and updaters, getters, callbacks, and transitions.
	function shapeMember(expression, scope) {
		const value = expressionBinding(expression, scope);
		if (
			isCallableValue(value) ||
			value?.kind === 'state-tuple' ||
			value?.kind === 'transition-start'
		) {
			return value;
		}
		const node = unwrap(expression);
		if (
			transitionTuple(node, scope) ||
			(node?.type === 'Identifier' && resolve(scope, node.name)?.kind === 'transition-tuple')
		) {
			return TRANSITION_TUPLE_BINDING;
		}
		return transitionStart(expression, scope) ? TRANSITION_START_BINDING : null;
	}

	function returnShape(expression, scope) {
		const node = unwrap(expression);
		if (node == null) return null;
		const tuple = stateTupleBinding(node, scope);
		if (tuple !== null) return tuple;
		// A nested local call already recorded the shape it returned.
		const nested = node.type === 'CallExpression' ? callShapes.get(node) : undefined;
		if (nested !== undefined) return nested;
		if (node.type === 'ArrayExpression') {
			const elements = [];
			for (const element of node.elements ?? []) {
				// Positions after a spread depend on its runtime length.
				if (element?.type === 'SpreadElement') break;
				elements.push(element == null ? null : shapeMember(element, scope));
			}
			return elements.some((element) => element !== null)
				? { kind: 'returned-array', elements }
				: null;
		}
		if (node.type === 'ObjectExpression') {
			const properties = new Map();
			for (const property of node.properties ?? []) {
				// A spread or unknown computed key can replace any earlier property.
				if (property.type !== 'Property') {
					properties.clear();
					continue;
				}
				const key = property.computed
					? staticPrimitiveValue(property.key, scope)
					: (property.key?.name ?? property.key?.value);
				if (key === UNKNOWN_PRIMITIVE) {
					properties.clear();
					continue;
				}
				properties.set(
					String(key),
					property.kind === 'init' && property.method !== true
						? shapeMember(property.value, scope)
						: null,
				);
			}
			return [...properties.values()].some((value) => value !== null)
				? { kind: 'returned-object', properties }
				: null;
		}
		return shapeMember(node, scope);
	}

	// Every return must agree. Each `return [value, update]` builds a fresh
	// shape, so arrays and objects agree on the provenance values they share.
	function mergeShapes(shapes) {
		const [first] = shapes;
		if (first == null || shapes.some((shape) => shape?.kind !== first.kind)) return null;
		if (shapes.every((shape) => shape === first)) return first;
		if (first.kind === 'returned-array') {
			const length = Math.min(...shapes.map((shape) => shape.elements.length));
			const elements = [];
			for (let index = 0; index < length; index++) {
				const value = first.elements[index];
				elements.push(shapes.every((shape) => shape.elements[index] === value) ? value : null);
			}
			return elements.some((element) => element !== null)
				? { kind: 'returned-array', elements }
				: null;
		}
		if (first.kind === 'returned-object') {
			const properties = new Map();
			for (const [key, value] of first.properties) {
				if (value !== null && shapes.every((shape) => shape.properties.get(key) === value)) {
					properties.set(key, value);
				}
			}
			return properties.size === 0 ? null : { kind: 'returned-object', properties };
		}
		return null;
	}

	function bindReturnedShape(pattern, shape, scope, bind) {
		if (shape === TRANSITION_TUPLE_BINDING) {
			bindTransitionPattern(pattern, scope, bind);
		} else if (pattern?.type === 'Identifier') {
			// A stored array or object keeps its members for later member access.
			bind(pattern, shape);
		} else if (pattern?.type === 'ArrayPattern' && shape.kind === 'returned-array') {
			pattern.elements?.forEach((element, index) => {
				const value = shape.elements[index];
				if (value != null)
					bind(element?.type === 'AssignmentPattern' ? element.left : element, value);
			});
		} else if (pattern?.type === 'ObjectPattern' && shape.kind === 'returned-object') {
			for (const property of pattern.properties ?? []) {
				if (property.type !== 'Property' || property.computed) continue;
				const value = shape.properties.get(property.key?.name ?? String(property.key?.value));
				const target =
					property.value?.type === 'AssignmentPattern' ? property.value.left : property.value;
				if (value != null) bind(target, value);
			}
		}
	}

	// A member of a same-module hook's returned array or object, read from the
	// stored result or from the call itself.
	function returnedMember(expression, scope) {
		const node = unwrap(expression);
		if (node?.type !== 'MemberExpression') return null;
		const object = unwrap(node.object);
		const shape =
			object?.type === 'Identifier'
				? resolve(scope, object.name)
				: object?.type === 'CallExpression'
					? callShapes.get(object)
					: null;
		if (shape?.kind !== 'returned-array' && shape?.kind !== 'returned-object') return null;
		const key = node.computed
			? staticPrimitiveValue(node.property, scope)
			: (node.property?.name ?? null);
		if (typeof key !== 'string' && typeof key !== 'number') return null;
		if (shape.kind === 'returned-object') return shape.properties.get(String(key)) ?? null;
		const index = Number(key);
		return Number.isInteger(index) && index >= 0 ? (shape.elements[index] ?? null) : null;
	}

	// Each call of a custom hook owns separate state. Keep the provenance, but
	// never let two calls of one hook read as the same state in effect graphs.
	// A value the hook received from its caller keeps the caller's identity.
	// An imported hook never sees that identity, so each state it returns is its own.
	function derivedState(owner, state) {
		const anchor = state.type === undefined ? state.call : state;
		if (!owner.module && !(anchor?.start >= owner.fn.start && anchor.end <= owner.fn.end))
			return state;
		let states = derivedStates.get(owner.call);
		if (states === undefined) derivedStates.set(owner.call, (states = new Map()));
		let derived = states.get(state);
		if (derived === undefined)
			states.set(state, (derived = { call: owner.call, state, module: owner.module }));
		return derived;
	}

	function rootState(state) {
		while (state != null && state.type === undefined) state = state.state;
		return state;
	}

	/** The hook that owns a state, which only its own module can name. */
	function stateHook(state) {
		for (; state != null && state.type === undefined; state = state.state) {
			if (state.module) return state.module.stateHook(state.state);
		}
		return importedHook(state?.callee, moduleScope);
	}

	// The identity an effect reads or writes, seen from the calls being visited.
	function ownedState(state) {
		for (let index = stateOwners.length - 1; index >= 0; index--) {
			state = derivedState(stateOwners[index], state);
		}
		return state;
	}

	function deriveMember(owner, value) {
		switch (value?.kind) {
			case 'state-tuple': {
				// A tuple this module received goes back to the module that passed it.
				if (value.passed) return owner.module ? value.passed : value;
				const state = derivedState(owner, value.snapshot.state);
				if (state === value.snapshot.state) return value;
				let tuple = derivedTuples.get(state);
				if (tuple === undefined) {
					tuple = {
						kind: 'state-tuple',
						snapshot: { kind: 'snapshot', state, array: value.snapshot.array },
						setter: { kind: 'setter', state },
						getter: STATE_GETTER_BINDING,
					};
					derivedTuples.set(state, tuple);
				}
				return tuple;
			}
			case 'setter':
				return value.state ? { kind: 'setter', state: derivedState(owner, value.state) } : value;
			case 'callback':
			case 'imported-callback':
				// Only the module that returned a function can visit its body.
				if (owner.module)
					return { kind: 'imported-callback', callback: value, module: owner.module };
				if (value.kind === 'imported-callback') return value;
				// Its body is visited again where the caller invokes it.
				return { ...value, owners: [...(value.owners ?? []), owner] };
			case 'callback-choice':
				return { ...value, values: value.values.map((choice) => deriveMember(owner, choice)) };
			case 'effect-event':
				return { ...value, callback: deriveMember(owner, value.callback) };
			case 'returned-array':
				return {
					...value,
					elements: value.elements.map((element) => deriveMember(owner, element)),
				};
			case 'returned-object': {
				const properties = new Map();
				for (const [key, member] of value.properties) {
					properties.set(key, deriveMember(owner, member));
				}
				return { ...value, properties };
			}
			default:
				return value;
		}
	}

	// A property of a literal-initialized state keeps the literal's shape, so
	// known mutators on nested arrays and collections remain provable.
	function snapshotProperty(snapshot, key) {
		if (snapshot.shape == null) return null;
		const shape = statePolicy.memberShape(snapshot.shape, key);
		return shape === null
			? null
			: {
					kind: 'snapshot',
					state: snapshot.state,
					shape,
					array: statePolicy.shapeIsArray(shape),
					stale: snapshot.stale === true,
				};
	}

	function snapshotPatternProperty(scope) {
		return (snapshot, property) =>
			snapshotProperty(
				snapshot,
				property.computed
					? staticPrimitiveValue(property.key, scope)
					: property.key?.type === 'Identifier'
						? property.key.name
						: property.key?.value,
			);
	}

	// A destructured tuple parameter binds its state value and setter like a
	// declaration; a default replaces only `undefined`.
	function bindTuplePattern(pattern, tuple, scope, bind) {
		const project = snapshotPatternProperty(scope);
		const target = (node) => (node?.type === 'AssignmentPattern' ? node.left : node);
		if (pattern?.type === 'ArrayPattern') {
			bindSnapshotPattern(target(pattern.elements?.[0]), tuple.snapshot, bind, project);
			bind(target(pattern.elements?.[1]), tuple.setter);
		} else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type !== 'Property') continue;
				const key = property.computed
					? staticPrimitiveValue(property.key, scope)
					: property.key?.type === 'Identifier'
						? property.key.name
						: property.key?.value;
				if (key === 0 || key === '0') {
					bindSnapshotPattern(target(property.value), tuple.snapshot, bind, project);
				} else if (key === 1 || key === '1') {
					bind(target(property.value), tuple.setter);
				}
			}
		}
	}

	function stateSnapshot(node, hook, scope) {
		const shape = statePolicy.initialShape(hook, node, scope);
		return { kind: 'snapshot', state: node, array: statePolicy.shapeIsArray(shape), shape };
	}

	function stateTupleBinding(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return binding?.kind === 'state-tuple' ? binding : null;
		}
		if (node?.type !== 'CallExpression') return null;
		const hook = importedHook(node.callee, scope);
		if (!STATE_HOOKS.has(hook)) {
			const shape = hook === null ? callShapes.get(node) : undefined;
			return shape?.kind === 'state-tuple' ? shape : null;
		}
		// A known array initializer is a narrow mutator check, not a judgment
		// about arbitrary methods on object snapshots or opaque hook outputs.
		let tuple = stateTuples.get(node);
		if (tuple === undefined) {
			tuple = {
				kind: 'state-tuple',
				snapshot: stateSnapshot(node, hook, scope),
				setter: { kind: 'setter', state: node },
				getter: STATE_GETTER_BINDING,
			};
			stateTuples.set(node, tuple);
		}
		return tuple;
	}

	function snapshotBinding(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return binding?.kind === 'snapshot' ? binding : null;
		}
		if (node?.type === 'CallExpression' && importedHook(node.callee, scope) === 'useInitialValue') {
			return stateSnapshot(node, 'useInitialValue', scope);
		}
		if (node?.type !== 'MemberExpression') return null;
		const tuple = stateTupleBinding(node.object, scope);
		if (tuple !== null && node.computed === true) {
			const key = staticPrimitiveValue(node.property, scope);
			if (key === 0 || key === '0') return tuple.snapshot;
		}
		const parent = snapshotBinding(node.object, scope);
		if (parent === null) return null;
		return (
			(parent.shape == null
				? null
				: snapshotProperty(
						parent,
						node.computed
							? staticPrimitiveValue(node.property, scope)
							: node.property?.type === 'Identifier'
								? node.property.name
								: null,
					)) ?? childSnapshot(parent)
		);
	}

	function bindDeclaration(declaration, declarationKind, scope, phase) {
		bindDeclarationValue(declaration, declarationKind, scope);
		const initValue = unwrap(declaration.init);
		if (
			(phase === 'render' || (phase === 'event' && currentDeferredLocalCallback !== null)) &&
			declaration.id?.type === 'Identifier' &&
			(declarationKind === 'const' || !isReassigned(declaration.id)) &&
			FUNCTION_TYPES.has(initValue?.type) &&
			initValue.generator !== true
		) {
			declaredLocalCallbacks.add(initValue);
		}
		visit(declaration.init, scope, phase);
		// Visiting a local call records what it returned; bind that provenance.
		if (callShapes.has(unwrap(declaration.init))) {
			bindDeclarationValue(declaration, declarationKind, scope);
		}
		return visitPatternExpressions(
			declaration.id,
			scope,
			phaseAfter(declaration.init, phase),
			declaration.id?.type === 'ObjectPattern' && isRefObject(declaration.init, scope),
			declaration.id?.type === 'ObjectPattern' ? ambientReference(declaration.init, scope) : null,
		);
	}

	function visitCallback(node, parentScope, phase, args = null) {
		// Calling a generator creates an iterator; its body has not run yet.
		if (node.generator === true || activeCallbacks.has(node)) return;
		const enclosingDeferredLocalCallback = currentDeferredLocalCallback;
		currentDeferredLocalCallback =
			phase === 'event' && syncInlineCallbacks.has(node) ? enclosingDeferredLocalCallback : null;
		activeCallbacks.add(node);
		try {
			visitFunction(node, parentScope, phase, args);
		} finally {
			activeCallbacks.delete(node);
			currentDeferredLocalCallback = enclosingDeferredLocalCallback;
		}
	}

	function stateTupleUpdater(value, scope) {
		const member = unwrap(value);
		if (member?.type !== 'MemberExpression' || member.computed !== true) return null;
		const property = staticPrimitiveValue(member.property, scope);
		return property === 1 || property === '1'
			? (stateTupleBinding(member.object, scope)?.setter ?? null)
			: null;
	}

	function stateTupleGetter(value, scope) {
		const member = unwrap(value);
		if (member?.type !== 'MemberExpression' || member.computed !== true) return false;
		const key = staticPrimitiveValue(member.property, scope);
		return (
			(key === 2 || key === '2') &&
			stateTupleBinding(member.object, scope)?.getter === STATE_GETTER_BINDING
		);
	}

	function staticPrimitiveValue(value, scope, moduleConstantKeys = false) {
		const expression = unwrap(value);
		if (expression?.type === 'CallExpression') {
			const result = callResult(expression, scope);
			return result === null ? UNKNOWN_PRIMITIVE : result.primitive;
		}
		if (expression?.type === 'Literal') return expression.value;
		if (expression?.type === 'Identifier') {
			const binding = resolve(scope, expression.name);
			if (binding?.kind === 'linked-key') return binding.value;
			if (binding?.kind === 'constant') return binding.primitive;
			if (binding == null && expression.name === 'undefined') return undefined;
			return moduleConstantKeys ? ambientKeyValue(expression, scope) : UNKNOWN_PRIMITIVE;
		}
		if (expression?.type === 'TemplateLiteral') {
			let result = '';
			for (let index = 0; index < (expression.quasis?.length ?? 0); index++) {
				const text = expression.quasis[index]?.value?.cooked;
				if (text == null) return UNKNOWN_PRIMITIVE;
				result += text;
				if (index < (expression.expressions?.length ?? 0)) {
					const part = staticPrimitiveValue(
						expression.expressions[index],
						scope,
						moduleConstantKeys,
					);
					if (
						part === UNKNOWN_PRIMITIVE ||
						(part !== null && typeof part === 'object') ||
						typeof part === 'function' ||
						typeof part === 'symbol'
					) {
						return UNKNOWN_PRIMITIVE;
					}
					result += String(part);
				}
			}
			return result;
		}
		if (expression?.type === 'BinaryExpression' && expression.operator === '+') {
			const left = staticPrimitiveValue(expression.left, scope, moduleConstantKeys);
			const right = staticPrimitiveValue(expression.right, scope, moduleConstantKeys);
			if (
				left === UNKNOWN_PRIMITIVE ||
				right === UNKNOWN_PRIMITIVE ||
				(left !== null && typeof left === 'object') ||
				(right !== null && typeof right === 'object') ||
				typeof left === 'function' ||
				typeof right === 'function' ||
				typeof left === 'symbol' ||
				typeof right === 'symbol'
			) {
				return UNKNOWN_PRIMITIVE;
			}
			if (
				(typeof left === 'bigint' || typeof right === 'bigint') &&
				typeof left !== 'string' &&
				typeof right !== 'string' &&
				(typeof left !== 'bigint' || typeof right !== 'bigint')
			) {
				return UNKNOWN_PRIMITIVE;
			}
			return left + right;
		}
		if (expression?.type === 'UnaryExpression') {
			if (expression.operator === 'void') return undefined;
			const argument = staticPrimitiveValue(expression.argument, scope, moduleConstantKeys);
			if (expression.operator === '!') {
				if (argument !== UNKNOWN_PRIMITIVE) return !argument;
				const value = staticExpressionValue(expression.argument, scope);
				return value === TRUTHY_VALUE
					? false
					: value !== UNKNOWN_VALUE && (value & TRUTHY_VALUE) === 0
						? true
						: UNKNOWN_PRIMITIVE;
			}
			if (
				argument === UNKNOWN_PRIMITIVE ||
				(argument !== null && typeof argument === 'object') ||
				typeof argument === 'function' ||
				typeof argument === 'symbol'
			) {
				return UNKNOWN_PRIMITIVE;
			}
			if (expression.operator === '+') {
				return typeof argument === 'bigint' ? UNKNOWN_PRIMITIVE : +argument;
			}
			if (expression.operator === '-') return -argument;
			if (expression.operator === '~') return ~argument;
		}
		if (expression?.type === 'SequenceExpression') {
			const expressions = expression.expressions ?? [];
			return staticPrimitiveValue(expressions[expressions.length - 1], scope, moduleConstantKeys);
		}
		if (expression?.type === 'ConditionalExpression') {
			const branches = conditionalExpressionBranches(expression, scope);
			return branches === 1
				? staticPrimitiveValue(expression.consequent, scope, moduleConstantKeys)
				: branches === 2
					? staticPrimitiveValue(expression.alternate, scope, moduleConstantKeys)
					: UNKNOWN_PRIMITIVE;
		}
		if (expression?.type === 'LogicalExpression') {
			const branches = logicalExpressionBranches(expression, scope);
			return branches === 1
				? staticPrimitiveValue(expression.left, scope, moduleConstantKeys)
				: branches === 2
					? staticPrimitiveValue(expression.right, scope, moduleConstantKeys)
					: UNKNOWN_PRIMITIVE;
		}
		return UNKNOWN_PRIMITIVE;
	}

	function staticLinkedStateComparatorKey(value, scope) {
		const key = staticPrimitiveValue(value, scope);
		return key === 'sourceEqual' || key === 'valueEqual' ? key : null;
	}

	function staticExpressionValue(value, scope) {
		const expression = unwrap(value);
		if (expression?.type === 'CallExpression') {
			return callResult(expression, scope)?.value ?? UNKNOWN_VALUE;
		}
		if (expression?.type === 'Literal') {
			return primitiveValueMask(expression.value);
		} else if (
			FUNCTION_TYPES.has(expression?.type) ||
			expression?.type === 'ObjectExpression' ||
			expression?.type === 'ArrayExpression' ||
			stateTupleUpdater(expression, scope) ||
			stateTupleGetter(expression, scope)
		) {
			return TRUTHY_VALUE;
		} else if (
			expression?.type === 'TemplateLiteral' ||
			(expression?.type === 'BinaryExpression' && expression.operator === '+') ||
			(expression?.type === 'UnaryExpression' &&
				(expression.operator === '+' || expression.operator === '-' || expression.operator === '~'))
		) {
			const primitive = staticPrimitiveValue(expression, scope);
			return primitive === UNKNOWN_PRIMITIVE ? UNKNOWN_VALUE : primitiveValueMask(primitive);
		} else if (expression?.type === 'Identifier') {
			const binding = resolve(scope, expression.name);
			if (binding == null && expression.name === 'undefined') return UNDEFINED_VALUE;
			if (binding?.kind === 'constant') return binding.value;
			if (
				binding?.kind === 'callback' ||
				binding?.kind === 'effect-event' ||
				binding?.kind === 'setter' ||
				binding?.kind === 'getter' ||
				binding?.kind === 'ref' ||
				binding?.kind === 'state-tuple' ||
				binding?.kind === 'linked-key' ||
				binding?.kind === 'hook' ||
				binding?.kind === 'namespace'
			) {
				return TRUTHY_VALUE;
			}
			if (binding?.kind === 'callback-choice') return binding.value;
			if (binding?.kind === 'comparator-options') {
				if (activeCallbacks.has(binding.node)) return UNKNOWN_VALUE;
				activeCallbacks.add(binding.node);
				try {
					return staticExpressionValue(binding.node, binding.scope);
				} finally {
					activeCallbacks.delete(binding.node);
				}
			}
		} else if (expression?.type === 'SequenceExpression') {
			const expressions = expression.expressions ?? [];
			return staticExpressionValue(expressions[expressions.length - 1], scope);
		} else if (expression?.type === 'LogicalExpression') {
			const left = staticExpressionValue(expression.left, scope);
			if (expression.operator === '??') {
				return (
					(left & (FALSY_VALUE | TRUTHY_VALUE)) |
					((left & NULLISH_VALUE) !== 0 ? staticExpressionValue(expression.right, scope) : 0)
				);
			}
			if (expression.operator === '||') {
				return (
					(left & TRUTHY_VALUE) |
					((left & (NULLISH_VALUE | FALSY_VALUE)) !== 0
						? staticExpressionValue(expression.right, scope)
						: 0)
				);
			}
			if (expression.operator === '&&') {
				return (
					(left & (NULLISH_VALUE | FALSY_VALUE)) |
					((left & TRUTHY_VALUE) !== 0 ? staticExpressionValue(expression.right, scope) : 0)
				);
			}
		} else if (expression?.type === 'ConditionalExpression') {
			const test = staticExpressionValue(expression.test, scope);
			return (
				((test & TRUTHY_VALUE) !== 0 ? staticExpressionValue(expression.consequent, scope) : 0) |
				((test & (NULLISH_VALUE | FALSY_VALUE)) !== 0
					? staticExpressionValue(expression.alternate, scope)
					: 0)
			);
		} else if (expression?.type === 'UnaryExpression' && expression.operator === 'void') {
			return UNDEFINED_VALUE;
		} else if (expression?.type === 'UnaryExpression' && expression.operator === '!') {
			const argument = staticExpressionValue(expression.argument, scope);
			return (
				((argument & TRUTHY_VALUE) !== 0 ? FALSY_VALUE : 0) |
				((argument & (NULLISH_VALUE | FALSY_VALUE)) !== 0 ? TRUTHY_VALUE : 0)
			);
		}
		return UNKNOWN_VALUE;
	}

	function conditionalExpressionBranches(expression, scope) {
		const test = staticExpressionValue(expression.test, scope);
		return (
			((test & TRUTHY_VALUE) !== 0 ? 1 : 0) | ((test & (NULLISH_VALUE | FALSY_VALUE)) !== 0 ? 2 : 0)
		);
	}

	function logicalExpressionBranches(expression, scope) {
		const left = staticExpressionValue(expression.left, scope);
		if (expression.operator === '??') {
			return (
				((left & (FALSY_VALUE | TRUTHY_VALUE)) !== 0 ? 1 : 0) |
				((left & NULLISH_VALUE) !== 0 ? 2 : 0)
			);
		}
		if (expression.operator === '||') {
			return (
				((left & TRUTHY_VALUE) !== 0 ? 1 : 0) |
				((left & (NULLISH_VALUE | FALSY_VALUE)) !== 0 ? 2 : 0)
			);
		}
		if (expression.operator === '&&') {
			return (
				((left & (NULLISH_VALUE | FALSY_VALUE)) !== 0 ? 1 : 0) |
				((left & TRUTHY_VALUE) !== 0 ? 2 : 0)
			);
		}
		return 3;
	}

	function isCallableValue(value) {
		return (
			value?.kind === 'callback' ||
			value?.kind === 'callback-choice' ||
			value?.kind === 'effect-event' ||
			value?.kind === 'setter' ||
			value?.kind === 'getter' ||
			value?.kind === 'imported-callback'
		);
	}

	function callableTruthiness(value) {
		// Another module's function brings what its caller proved.
		return value?.value ?? TRUTHY_VALUE;
	}

	function callableChoice(values, value, complete) {
		// Keep the truthiness of non-callable alternatives too. `complete` says
		// there is no unknown callable alternative, which matters when this value
		// is itself invoked as a factory and we inspect its return value.
		const callbacks = [];
		const seen = new Set();
		const functions = new Map();
		function add(callback) {
			if (callback === null) return;
			if (callback.kind === 'callback-choice') {
				for (const child of callback.values) add(child);
				return;
			}
			if (callback.kind === 'callback') {
				let scopes = functions.get(callback.node);
				if (scopes?.has(callback.scope)) return;
				if (scopes === undefined) functions.set(callback.node, (scopes = new Set()));
				scopes.add(callback.scope);
			} else {
				const identity = callback.kind === 'getter' ? callback.kind : callback;
				if (seen.has(identity)) return;
				seen.add(identity);
			}
			callbacks.push(callback);
		}
		for (const callback of values) add(callback);
		if (callbacks.length === 0) return null;
		if (callbacks.length === 1 && value === TRUTHY_VALUE && complete) return callbacks[0];
		return { kind: 'callback-choice', values: callbacks, value, complete };
	}

	function knownNonCallable(expression, scope) {
		const node = unwrap(expression);
		return (
			staticPrimitiveValue(node, scope) !== UNKNOWN_PRIMITIVE ||
			node?.type === 'ObjectExpression' ||
			node?.type === 'ArrayExpression' ||
			node?.type === 'ClassExpression' ||
			(node?.type === 'Identifier' &&
				(resolve(scope, node.name)?.kind === 'ref' ||
					resolve(scope, node.name)?.kind === 'state-tuple'))
		);
	}

	function returnedExpression(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'CallExpression') {
			const result = callResult(node, scope);
			if (result !== null) return result;
			return {
				callback: null,
				value: UNKNOWN_VALUE,
				primitive: UNKNOWN_PRIMITIVE,
				complete: false,
			};
		}
		const callback = callableValue(expression, scope);
		return {
			callback,
			value:
				expression == null
					? UNDEFINED_VALUE
					: callback === null
						? staticExpressionValue(expression, scope)
						: callableTruthiness(callback),
			primitive: expression == null ? undefined : staticPrimitiveValue(expression, scope),
			complete:
				callback === null
					? expression == null || knownNonCallable(expression, scope)
					: callback.kind !== 'callback-choice' || callback.complete,
		};
	}

	// Values and execution are separate. In particular, useMemo executes its
	// factory now, but a function returned by that factory is only a value.
	function callableValue(expression, scope) {
		const node = unwrap(expression);
		if (FUNCTION_TYPES.has(node?.type)) return { kind: 'callback', node, scope };
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return isCallableValue(binding) ? binding : null;
		}
		const setter = stateTupleUpdater(node, scope);
		if (setter !== null) return setter;
		if (stateTupleGetter(node, scope)) return STATE_GETTER_BINDING;
		// A `$` name marks a signal handle, the capability syntax direct DOM
		// bindings also recognize.
		if (
			node?.type === 'MemberExpression' &&
			(node.computed ? staticPrimitiveValue(node.property, scope) : node.property?.name) ===
				'set' &&
			(isDirectSignalHandleExpression(node.object) ||
				(unwrap(node.object)?.type === 'Identifier' &&
					resolve(scope, unwrap(node.object).name)?.kind === 'signal'))
		) {
			return SIGNAL_SETTER_BINDING;
		}
		const member = returnedMember(node, scope);
		if (isCallableValue(member)) return member;
		if (node?.type === 'SequenceExpression') {
			return callableValue(node.expressions?.[node.expressions.length - 1], scope);
		}
		if (node?.type === 'ConditionalExpression' || node?.type === 'LogicalExpression') {
			const logical = node.type === 'LogicalExpression';
			const branches = logical
				? logicalExpressionBranches(node, scope)
				: conditionalExpressionBranches(node, scope);
			const values = [];
			if ((branches & 1) !== 0) {
				values.push(
					logical && node.operator === '&&'
						? { callback: null, complete: true }
						: returnedExpression(logical ? node.left : node.consequent, scope),
				);
			}
			if ((branches & 2) !== 0) {
				values.push(returnedExpression(logical ? node.right : node.alternate, scope));
			}
			return callableChoice(
				values.map((value) => value.callback),
				staticExpressionValue(node, scope),
				values.every((value) => value.complete),
			);
		}
		if (node?.type !== 'CallExpression') return null;
		const returned = callResult(node, scope)?.callback ?? callShapes.get(node);
		return isCallableValue(returned) ? returned : null;
	}

	function optionalCallCanSkip(node, scope) {
		let current = node;
		while (current != null) {
			if (current.type === 'ChainExpression') return false;
			if (TRANSPARENT_EXPRESSIONS.has(current.type)) {
				current = current.expression;
				continue;
			}
			if (current.type !== 'CallExpression' && current.type !== 'MemberExpression') return false;
			const target = current.type === 'CallExpression' ? current.callee : current.object;
			if (
				current.optional === true &&
				(staticExpressionValue(target, scope) & NULLISH_VALUE) !== 0
			) {
				return true;
			}
			current = target;
		}
		return false;
	}

	function callResult(node, scope) {
		const revision = scopeRevision(scope);
		let cached = callResults.get(scope);
		const previous = cached?.get(node);
		if (previous?.revision === revision) return previous.result;
		const cycles = returnCycles;
		const result = resolveCallResult(node, scope);
		// A call result belongs to this source call and lexical activation, not
		// merely its function AST. Ancestor bindings can become known later in a
		// statement list; a shared monotonic clock invalidates exactly those
		// results without invalidating callers when a new child scope is built.
		if (cycles === returnCycles && revision === scopeRevision(scope)) {
			if (cached === undefined) callResults.set(scope, (cached = new WeakMap()));
			cached.set(node, { revision, result });
		}
		return result;
	}

	function resolveCallResult(node, scope) {
		const hook = importedHook(node.callee, scope);
		let result;
		if (hook === 'useCallback') {
			result = returnedExpression(node.arguments?.[0], scope);
		} else if (hook === 'useEffectEvent') {
			result = {
				callback: { kind: 'effect-event', callback: callableValue(node.arguments?.[0], scope) },
				value: TRUTHY_VALUE,
				primitive: UNKNOWN_PRIMITIVE,
				complete: true,
			};
		} else if (hook === 'useMemo') {
			// Octane's client invokes a memo factory with positional dependencies;
			// SSR does not. Do not invent arguments for a parameterized hook factory.
			result = returnedCallable(callableValue(node.arguments?.[0], scope), null);
		} else {
			if (hook !== null) return null;
			const callback = callableValue(node.callee, scope);
			if (callback === null) return null;
			result = returnedCallable(callback, argumentValues(node.arguments, scope));
		}
		if (result === null) return null;
		if (!optionalCallCanSkip(node, scope)) return result;
		const value = result.value | UNDEFINED_VALUE;
		return {
			callback: callableChoice([result.callback], value, result.complete),
			value,
			primitive: result.primitive === undefined ? undefined : UNKNOWN_PRIMITIVE,
			complete: result.complete,
		};
	}

	function expressionBinding(expression, scope) {
		const node = unwrap(expression);
		const ambient = ambientReference(node, scope);
		if (ambient !== null) return ambient;
		if (node?.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			if (
				isCallableValue(binding) ||
				binding?.kind === 'ref' ||
				binding?.kind === 'snapshot' ||
				binding?.kind === 'prop' ||
				binding?.kind === 'prop-ref' ||
				binding?.kind === 'derived-state' ||
				binding?.kind === 'state-tuple' ||
				binding?.kind === 'constant' ||
				binding?.kind === 'linked-key' ||
				binding?.kind === 'transition-start' ||
				binding?.kind === 'transition-tuple' ||
				binding?.kind === 'returned-array' ||
				binding?.kind === 'returned-object'
			) {
				return binding;
			}
		}
		const snapshot = snapshotBinding(node, scope);
		if (snapshot !== null) return snapshot;
		const tuple = stateTupleBinding(node, scope);
		if (tuple !== null) return tuple;
		const result = returnedExpression(node, scope);
		if (result.callback !== null) return result.callback;
		return result.value === UNKNOWN_VALUE && result.primitive === UNKNOWN_PRIMITIVE
			? OTHER_BINDING
			: { kind: 'constant', primitive: result.primitive, value: result.value };
	}

	function argumentValues(args, scope) {
		if (args?.some((argument) => argument.type === 'SpreadElement')) return null;
		return (args ?? []).map((argument) => {
			const value = expressionBinding(argument, scope);
			// Prop-state intent belongs to the component's own initializer. A
			// helper's parameter is supplied by callers, independently of spelling.
			// Direct prop references still carry a non-prop-state marker so render-time
			// mutation inside a synchronous helper is caught.
			if (
				value === DIRECT_PROP_BINDING ||
				value === HELPER_PROP_BINDING ||
				directPropBinding(argument, scope) !== null
			) {
				return HELPER_PROP_BINDING;
			}
			if (value?.kind === 'prop') return OTHER_BINDING;
			if (value?.kind === 'derived-state' && value.prop) return { ...value, prop: false };
			if (value?.kind === 'other') {
				// A value computed from state at the call site, like `apply(n + 1)`,
				// carries that state as a derived local would.
				const states = projectedStates(argument, scope);
				if (states !== null)
					return { kind: 'derived-state', states, prop: false, init: argument, scope };
			}
			return value;
		});
	}

	function mergePrimitive(left, right) {
		return left === NO_RETURN_VALUE || Object.is(left, right) ? right : UNKNOWN_PRIMITIVE;
	}

	function returnedCallable(value, args) {
		if (value?.kind === 'effect-event') return returnedCallable(value.callback, args);
		if (value?.kind === 'callback-choice') {
			if (!value.complete) return null;
			const results = value.values.map((callback) => returnedCallable(callback, args));
			if (results.some((result) => result === null)) return null;
			const truthiness = results.reduce((mask, result) => mask | result.value, 0);
			const complete = results.every((result) => result.complete);
			return {
				callback: callableChoice(
					results.map((result) => result.callback),
					truthiness,
					complete,
				),
				value: truthiness,
				primitive: results.reduce(
					(primitive, result) => mergePrimitive(primitive, result.primitive),
					NO_RETURN_VALUE,
				),
				complete,
			};
		}
		if (value?.kind !== 'callback') return null;
		const node = value.node;
		if (activeReturnCallbacks.has(node)) {
			returnCycles++;
			return null;
		}
		if (
			node.async === true ||
			node.generator === true ||
			(args === null && (node.params?.length ?? 0) !== 0) ||
			(node.params ?? []).some((parameter) => parameter.type !== 'Identifier')
		) {
			return null;
		}
		activeReturnCallbacks.add(node);
		try {
			// Each call owns its parameter environment. Caching by function AST
			// would conflate make(setState) with make(noop).
			const scope = createFunctionScope(node, value.scope, args);
			if (node.body?.type !== 'BlockStatement') return returnedExpression(node.body, scope);
			const result = factoryReturns(node.body.body, scope);
			if (result === null) return null;
			const truthiness = result.value | (result.fallsThrough ? UNDEFINED_VALUE : 0);
			const primitive = result.fallsThrough
				? mergePrimitive(result.primitive, undefined)
				: result.primitive;
			return {
				callback: callableChoice(result.callbacks, truthiness, result.complete),
				value: truthiness,
				primitive: primitive === NO_RETURN_VALUE ? UNKNOWN_PRIMITIVE : primitive,
				complete: result.complete,
			};
		} finally {
			activeReturnCallbacks.delete(node);
		}
	}

	function factoryReturns(statements, scope) {
		const result = {
			callbacks: [],
			value: 0,
			primitive: NO_RETURN_VALUE,
			complete: true,
			fallsThrough: true,
		};
		function merge(branch) {
			result.callbacks.push(...branch.callbacks);
			result.value |= branch.value;
			if (branch.primitive !== NO_RETURN_VALUE) {
				result.primitive = mergePrimitive(result.primitive, branch.primitive);
			}
			result.complete &&= branch.complete;
		}
		for (const statement of statements ?? []) {
			if (!result.fallsThrough) break;
			switch (statement.type) {
				case 'EmptyStatement':
				case 'FunctionDeclaration':
					break;
				case 'VariableDeclaration':
					if (statement.kind !== 'const') return null;
					for (const declaration of statement.declarations ?? []) {
						bindDeclarationValue(declaration, statement.kind, scope);
					}
					break;
				case 'ReturnStatement': {
					const returned = returnedExpression(statement.argument, scope);
					if (returned.callback !== null) result.callbacks.push(returned.callback);
					result.value |= statement.argument == null ? UNDEFINED_VALUE : returned.value;
					result.primitive = mergePrimitive(result.primitive, returned.primitive);
					result.complete &&= returned.complete;
					result.fallsThrough = false;
					break;
				}
				case 'ThrowStatement':
					result.fallsThrough = false;
					break;
				case 'BlockStatement': {
					const block = createScope(scope, 'block', statement.body);
					const branch = factoryReturns(statement.body, block);
					if (branch === null) return null;
					merge(branch);
					result.fallsThrough = branch.fallsThrough;
					break;
				}
				case 'IfStatement': {
					const branches = conditionalExpressionBranches(statement, scope);
					let fallsThrough = false;
					let exits = false;
					for (const [flag, child] of [
						[1, statement.consequent],
						[2, statement.alternate],
					]) {
						if ((branches & flag) === 0) continue;
						const branch = factoryReturns(child == null ? [] : [child], scope);
						if (branch === null) return null;
						merge(branch);
						fallsThrough ||= branch.fallsThrough;
						exits ||= !branch.fallsThrough;
					}
					// Continuing only one unknown branch requires path predicates in
					// every returned closure. Do not invent an impossible later return.
					if (fallsThrough && exits) return null;
					result.fallsThrough = fallsThrough;
					break;
				}
				case 'ExpressionStatement':
					if (typeof statement.directive === 'string') break;
					return null;
				default:
					// Loops, mutations, and try/finally need a fuller completion model.
					// An unknown result is safer than inventing an overridden return.
					return null;
			}
		}
		return result;
	}

	function bindPropPattern(pattern, bind, direct = false) {
		if (pattern?.type === 'Identifier') bind(pattern, direct ? DIRECT_PROP_BINDING : PROP_BINDING);
		else if (pattern?.type === 'AssignmentPattern') bindPropPattern(pattern.left, bind, direct);
		// Rest copies create a fresh shallow object/array, so mutating the rest object
		// does not mutate the parent's prop container.
		else if (pattern?.type === 'RestElement') bindPropPattern(pattern.argument, bind, false);
		else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? [])
				bindPropPattern(property.type === 'RestElement' ? property : property.value, bind, direct);
		} else if (pattern?.type === 'ArrayPattern') {
			for (const element of pattern.elements ?? []) bindPropPattern(element, bind, direct);
		}
	}

	function bindHelperPropPattern(pattern, bind) {
		if (pattern?.type === 'Identifier') bind(pattern, HELPER_PROP_BINDING);
		else if (pattern?.type === 'AssignmentPattern') bindHelperPropPattern(pattern.left, bind);
		else if (pattern?.type === 'ObjectPattern') {
			for (const property of pattern.properties ?? []) {
				if (property.type === 'Property') bindHelperPropPattern(property.value, bind);
			}
		} else if (pattern?.type === 'ArrayPattern') {
			for (const element of pattern.elements ?? []) {
				if (element?.type !== 'RestElement') bindHelperPropPattern(element, bind);
			}
		}
	}

	function propProjection(expression, scope) {
		const node = unwrap(expression);
		if (node == null || FUNCTION_TYPES.has(node.type)) return false;
		if (node.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			return binding?.kind === 'prop' || binding?.prop === true;
		}
		if (node.type === 'MemberExpression')
			return (
				propProjection(node.object, scope) ||
				(node.computed && propProjection(node.property, scope))
			);
		if (node.type === 'CallExpression' || node.type === 'NewExpression')
			return (
				(unwrap(node.callee)?.type === 'MemberExpression' &&
					propProjection(unwrap(node.callee).object, scope)) ||
				(node.arguments ?? []).some((argument) => propProjection(argument, scope))
			);
		if (node.type === 'Property')
			return (
				propProjection(node.value, scope) || (node.computed && propProjection(node.key, scope))
			);
		if (node.type === 'ObjectExpression')
			return (node.properties ?? []).some((property) => propProjection(property, scope));
		if (node.type === 'ArrayExpression')
			return (node.elements ?? []).some((element) => propProjection(element, scope));
		if (node.type === 'TemplateLiteral')
			return (node.expressions ?? []).some((value) => propProjection(value, scope));
		if (node.type === 'SequenceExpression') return propProjection(node.expressions?.at(-1), scope);
		if (node.type === 'ConditionalExpression')
			return (
				propProjection(node.test, scope) ||
				propProjection(node.consequent, scope) ||
				propProjection(node.alternate, scope)
			);
		if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression')
			return propProjection(node.left, scope) || propProjection(node.right, scope);
		if (node.type === 'UnaryExpression' || node.type === 'SpreadElement')
			return propProjection(node.argument, scope);
		return false;
	}

	function projectedStates(expression, scope, states = null) {
		const node = unwrap(expression);
		if (node == null || typeof node !== 'object' || FUNCTION_TYPES.has(node.type)) return states;
		if (node.type === 'Identifier') {
			const binding = resolve(scope, node.name);
			if (binding?.state && binding.kind === 'snapshot') (states ??= new Set()).add(binding.state);
			if (binding?.kind === 'derived-state') {
				for (const state of binding.states) (states ??= new Set()).add(state);
			}
			return states;
		}
		if (node.type === 'MemberExpression') {
			const snapshot = snapshotBinding(node, scope);
			if (snapshot?.state) (states ??= new Set()).add(snapshot.state);
			states = projectedStates(node.object, scope, states);
			return node.computed ? projectedStates(node.property, scope, states) : states;
		}
		if (node.type === 'Property') {
			states = projectedStates(node.value, scope, states);
			return node.computed ? projectedStates(node.key, scope, states) : states;
		}
		if (node.type === 'CallExpression' || node.type === 'NewExpression') {
			if (unwrap(node.callee)?.type === 'MemberExpression')
				states = projectedStates(unwrap(node.callee).object, scope, states);
			for (const argument of node.arguments ?? [])
				states = projectedStates(argument, scope, states);
			return states;
		}
		if (Array.isArray(node)) {
			for (const child of node) states = projectedStates(child, scope, states);
		} else if (!node.type?.startsWith('TS')) {
			for (const key in node) {
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane'))
					states = projectedStates(node[key], scope, states);
			}
		}
		return states;
	}

	// Only paths that reach the next statement share its flow.
	// `loop` is true for a loop, false for a switch, and null for a labeled block.
	function enterJumpTarget(loop, before, node) {
		const labels = pendingLabels;
		pendingLabels = null;
		if (currentEffect === null) return null;
		jumpTargets = { loop, labels, before, breaks: [], continues: [], next: jumpTargets };
		if (node) {
			jumpTargets.node = node;
			jumpTargets.first = currentEffect.acquisitions.length;
		}
		return jumpTargets;
	}

	// The flow after a switch or loop also joins every jump out of it, such as
	// a `break` inside an `if`. A `continue` reaches the next test instead, so it
	// leaves the loop only when that test (or a for update) does not await.
	function exitJumpTarget(target, flow, continuesExit = false) {
		if (target === null) return flow;
		if (target.node && currentEffect.acquisitions.length)
			effectPolicy.checkOverwrites(currentEffect, target);
		jumpTargets = target.next;
		const flows = continuesExit ? [...target.breaks, ...target.continues] : target.breaks;
		for (const exit of flows) flow = flow === null ? exit : effectPolicy.joinBranches(flow, exit);
		// Even a zero-iteration path shares the guards from before the loop.
		const before = target.before;
		if (before?.afterExit && !flow.afterExit && flow.segment === before.segment)
			return { ...flow, afterExit: before.afterExit };
		return flow;
	}

	function recordJump(node) {
		if (currentEffect === null) return;
		const flow = effectPolicy.saveFlow();
		if (flow.unreachableEntry) return;
		const label = node.label?.name ?? null;
		// A jump skips every target between it and the one it names: it never
		// reaches the code after them. Only a labeled jump can name a block.
		for (let target = jumpTargets; target !== null; target = target.next) {
			const own =
				label === null
					? target.loop === true || (target.loop === false && node.type === 'BreakStatement')
					: target.labels?.includes(label) === true;
			if (own) {
				(node.type === 'ContinueStatement' ? target.continues : target.breaks).push(
					effectPolicy.jumpFlow(),
				);
				return;
			}
		}
	}

	function joinBranchFlows(node, branches, consequent, alternate, before) {
		if (branches === 1) return consequent;
		if (branches === 2) return alternate;
		if (node.type === 'IfStatement') {
			const consequentExits = branchAlwaysExits(node.consequent);
			const alternateExits = node.alternate != null && branchAlwaysExits(node.alternate);
			if (consequentExits !== alternateExits) return consequentExits ? alternate : consequent;
		}
		return effectPolicy.joinBranches(consequent, alternate, node.test, before);
	}

	function visitEffect(node, scope, snapshot = false) {
		// An importer hears about the effects it runs, not those of the hook it
		// calls, except for the functions it passed there.
		if (exportedFindings !== null && !exportedEffects) return;
		const enclosingCodes = exportedCodes;
		if (exportedFindings !== null) exportedCodes = NO_CODES;
		const enclosingEffect = currentEffect;
		const enclosingOwnsWrites = effectOwnsWrites;
		const enclosingCollectReads = collectEffectReads;
		const callback = callableValue(node.arguments?.[0], scope);
		const record = {
			node,
			owner: renderOwner,
			caller: currentFunction,
			callback,
			reads: new Set(),
			writes: new Set(),
			snapshot,
		};
		if (
			snapshot &&
			callback?.kind === 'callback' &&
			(callback.node.async === true || callback.node.generator === true)
		) {
			// A promise or iterator is a new object on every commit, so Object.is
			// never settles the snapshot and it re-renders until the depth limit.
			report(
				STRONG_LAYOUT_SNAPSHOT_ASYNC,
				callback.node,
				'Strong mode requires a layout snapshot to measure synchronously. An async or generator callback returns a new object on every commit, so the snapshot never converges. Return the measurement directly, and read asynchronous render data with use() or a query binding.',
			);
		}
		const enclosingPolicy = effectPolicy.enterEffect(record);
		currentEffect = record;
		effectOwnsWrites = true;
		if (snapshot) collectEffectReads = false;
		if (exportedFindings === null) effectRecords.push(record);
		try {
			if (!snapshot) visitExplicitStateDependencies(node.arguments?.[1], scope, record.reads);
			const setup = unwrap(node.arguments?.[0]);
			if (callback !== null) visitCallable(callback, setup, 'effect');
			else if (options.importedCall && !snapshot && importedCallee(setup, scope) !== null) {
				checkImportedCall(setup, scope, [], [], { phase: 'effect', caller: callerState() });
				trackImportedSetup(setup, setup, [], importedSetup(importedCallee(setup, scope)));
				record.returned = [setup];
			}
			if (snapshot)
				visitHookComparators(node.arguments?.[1], scope, 'effect', undefined, undefined, true);
		} finally {
			currentEffect = enclosingEffect;
			effectOwnsWrites = enclosingOwnsWrites;
			collectEffectReads = enclosingCollectReads;
			effectPolicy.exitEffect(enclosingPolicy);
		}
		finishEffect(record);
		exportedCodes = enclosingCodes;
	}

	// Octane calls a host element's callback ref while the element commits,
	// before paint, so its state updates follow the effect setup rules. Only
	// those are checked: a ref has no dependency list, and the cleanup and
	// effect-chain checks belong to effects.
	function visitHostRef(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'ArrayExpression') {
			for (const element of node.elements ?? []) {
				if (element !== null && element.type !== 'SpreadElement') visitHostRef(element, scope);
			}
			return;
		}
		const callback = callableValue(node, scope);
		if (callback === null) return;
		const enclosingEffect = currentEffect;
		const enclosingOwnsWrites = effectOwnsWrites;
		const enclosingCollectReads = collectEffectReads;
		const record = {
			node,
			caller: currentFunction,
			callback,
			writes: new Set(),
			snapshot: false,
			ref: true,
		};
		const enclosingPolicy = effectPolicy.enterEffect(record);
		currentEffect = record;
		effectOwnsWrites = true;
		collectEffectReads = false;
		try {
			visitCallable(callback, node, 'effect');
		} finally {
			currentEffect = enclosingEffect;
			effectOwnsWrites = enclosingOwnsWrites;
			collectEffectReads = enclosingCollectReads;
			effectPolicy.exitEffect(enclosingPolicy);
		}
	}

	// Synchronous effect setup must not read a reassigned module variable: it
	// hides the value from dependency inference and is shared by every instance.
	// A ref's `current` and a state getter are deliberate non-reactive reads of
	// one instance's latest value, so setup may use them as an event handler can.
	function hiddenEffectRead(phase) {
		return phase === 'effect' && currentEffect !== null && collectEffectReads;
	}

	// Compound assignments and updates read their target before writing it.
	function reportHiddenUpdateRead(target, scope, phase) {
		if (!hiddenEffectRead(phase)) return;
		const node = unwrap(target);
		if (node?.type === 'Identifier' && mutableModuleRead(node.name, scope)) {
			effectPolicy.hiddenDependency(node);
		}
	}

	function visitExplicitStateDependencies(expression, scope, dependencies) {
		const node = unwrap(expression);
		if (node?.type === 'ArrayExpression') {
			for (const element of node.elements ?? [])
				visitExplicitStateDependencies(element, scope, dependencies);
		} else {
			const states = projectedStates(node, scope);
			if (states !== null) for (const state of states) dependencies.add(state);
		}
	}

	// Keep abrupt completions distinct until their owning statement consumes them.
	// A break exits a switch/loop, while a return exits the surrounding callback.
	function statementCompletions(statement, loopLabel = null) {
		if (statement == null) return NORMAL_COMPLETIONS;
		const known = loopLabel === null ? effectBranchExits.get(statement) : undefined;
		if (known !== undefined) return known;
		let completions;
		switch (statement.type) {
			case 'ReturnStatement':
				completions = new Set(['return']);
				break;
			case 'ThrowStatement':
				completions = new Set(['throw']);
				break;
			case 'BreakStatement':
			case 'ContinueStatement':
				completions = new Set([
					`${statement.type === 'BreakStatement' ? 'break' : 'continue'}:${statement.label?.name ?? ''}`,
				]);
				break;
			case 'BlockStatement':
				completions = statementsCompletions(statement.body);
				break;
			case 'IfStatement':
				completions = new Set([
					...statementCompletions(statement.consequent),
					...statementCompletions(statement.alternate),
				]);
				break;
			case 'SwitchStatement': {
				completions = new Set();
				let suffix = new Set(['normal']);
				let hasDefault = false;
				for (let index = statement.cases.length - 1; index >= 0; index--) {
					const branch = statement.cases[index];
					hasDefault ||= branch.test === null;
					const branchCompletions = statementsCompletions(branch.consequent);
					if (branchCompletions.delete('normal'))
						for (const completion of suffix) branchCompletions.add(completion);
					suffix = branchCompletions;
					for (const completion of suffix) completions.add(completion);
				}
				const breaks = completions.delete('break:');
				if (!hasDefault || breaks) completions.add('normal');
				break;
			}
			case 'ForStatement':
			case 'ForInStatement':
			case 'ForOfStatement':
			case 'WhileStatement':
			case 'DoWhileStatement': {
				const test = unwrap(statement.test);
				const indefinite =
					(statement.type === 'ForStatement' && test == null) ||
					(test?.type === 'Literal' && test.value === true);
				const neverStarts =
					statement.type !== 'DoWhileStatement' && test?.type === 'Literal' && test.value === false;
				completions = neverStarts
					? new Set(['normal'])
					: new Set(statementCompletions(statement.body));
				const repeats = completions.delete('normal');
				let continues = completions.delete('continue:');
				if (loopLabel !== null)
					continues = completions.delete(`continue:${loopLabel}`) || continues;
				const breaks = completions.delete('break:');
				if (
					breaks ||
					(!indefinite && (statement.type !== 'DoWhileStatement' || repeats || continues))
				)
					completions.add('normal');
				break;
			}
			case 'LabeledStatement':
				completions = new Set(statementCompletions(statement.body, statement.label.name));
				if (completions.delete(`break:${statement.label.name}`)) completions.add('normal');
				break;
			case 'TryStatement': {
				completions = new Set(statementCompletions(statement.block));
				if (statement.handler != null) {
					completions.delete('throw');
					for (const completion of statementCompletions(statement.handler.body))
						completions.add(completion);
				}
				if (statement.finalizer != null) {
					const finalizer = statementCompletions(statement.finalizer);
					if (!finalizer.has('normal')) completions.clear();
					for (const completion of finalizer)
						if (completion !== 'normal') completions.add(completion);
				}
				break;
			}
			default:
				return NORMAL_COMPLETIONS;
		}
		if (loopLabel === null) effectBranchExits.set(statement, completions);
		return completions;
	}

	function statementsCompletions(statements) {
		const completions = new Set(['normal']);
		for (const statement of statements ?? []) {
			if (!completions.delete('normal')) break;
			for (const completion of statementCompletions(statement)) completions.add(completion);
		}
		return completions;
	}

	function branchAlwaysExits(statement) {
		return !statementCompletions(statement).has('normal');
	}

	// A returned value is cleanup unless it is provably not callable. The effect
	// policy inspects visible cleanup bodies; any other value stays opaque.
	function describeCleanup(argument, scope, live, known) {
		let value = unwrap(argument);
		const selected = effectPolicy.narrowCleanup(
			value,
			scope,
			resolveScope,
			currentFunction,
			live,
			known,
		);
		if (selected) ({ value, scope } = selected);
		if (value == null) return { functions: [] };
		if (value.type === 'CallExpression') {
			const callback = callableValue(value.callee, scope);
			const callbacks =
				callback?.kind === 'callback-choice' && callback.complete ? callback.values : [callback];
			if (
				callbacks.length > 0 &&
				callbacks.every((value) => value?.kind === 'callback' && value.node.async)
			)
				return { functions: [] };
		}
		const callback = callableValue(value, scope);
		if (callback === null) {
			return { functions: staticExpressionValue(value, scope) === UNKNOWN_VALUE ? null : [] };
		}
		const functions = cleanupFunctions(callback, []);
		const imported = cleanupFunctions(callback, [], 'imported-callback');
		return {
			value,
			// Only its own module can tell what an imported cleanup releases.
			functions: functions.length === 0 && imported.length > 0 ? null : functions,
			imported,
			nullable:
				callback.kind === 'callback-choice' && callback.complete && callback.value !== TRUTHY_VALUE,
			opaque: imported.length > 0 || (callback.kind === 'callback-choice' && !callback.complete),
		};
	}

	function markEffectCleanup(argument, scope) {
		// Async callbacks return a Promise, even when their resolved value is a function.
		if (currentFunctionIsAsync) {
			if (argument != null) droppedCalls.add(unwrap(argument));
			return;
		}
		const call = effectPolicy.localInit(argument) ?? argument;
		if (currentEffect.dropsReturn) {
			currentEffect.returned = [unwrap(call)];
			return;
		}
		const describe = (live, known) => describeCleanup(argument, scope, live, known);
		const {
			functions,
			imported = [],
			value,
		} = effectPolicy.cleanup(currentEffect, describe, argument);
		if (argument != null && staticExpressionValue(argument, scope) !== UNDEFINED_VALUE)
			currentEffect.returnsValue = true;
		if (functions?.length !== 0) (currentEffect.returned ??= []).push(unwrap(call));
		const cleanups = [...(functions ?? []), ...imported];
		if (cleanups.length === 0 && !options.importedCall) return;
		// Cleanup is a lifecycle callback of the commit, so flushSync is checked
		// there. Its state updates stay valid, as in an event handler, so it gets
		// its own phase rather than setup's.
		const effect = currentEffect;
		currentEffect = null;
		try {
			for (const cleanup of cleanups) visitCallable(cleanup, value, 'cleanup');
			if (options.importedCall) {
				const context = { phase: 'cleanup', caller: callerState() };
				checkImportedCallback(call, initialScopes.get(unwrap(call)) ?? scope, [], context);
			}
		} finally {
			currentEffect = effect;
		}
	}

	function cleanupFunctions(value, functions, kind = 'callback') {
		if (value?.kind === kind) functions.push(value);
		else if (value?.kind === 'callback-choice') {
			for (const callback of value.values) cleanupFunctions(callback, functions, kind);
		} else if (value?.kind === 'effect-event') cleanupFunctions(value.callback, functions, kind);
		return functions;
	}

	function fetchFunction(expression, scope) {
		const node = unwrap(expression);
		if (node?.type === 'Identifier') {
			const value = resolve(scope, node.name);
			return value === FETCH_BINDING || (node.name === 'fetch' && value === null);
		}
		if (node?.type !== 'MemberExpression') return false;
		const object = ambientReference(node.object, scope);
		return (
			(object === GLOBAL_OBJECT_BINDING || object === AMBIENT_GLOBAL_BINDINGS.get('window')) &&
			ambientPropertyKey(node, scope) === 'fetch'
		);
	}

	function effectCallbackIsCurrent(value) {
		return value?.kind === 'callback'
			? value.node === currentFunction
			: value?.kind === 'callback-choice' && value.values.some(effectCallbackIsCurrent);
	}

	function visitEach(value, call, receiver, phase, enclosing) {
		const choices = value?.kind === 'callback-choice' ? value.values : [value];
		const callbacks = enclosing && new Set();
		// A nullable or unknown alternative cannot guarantee a release.
		if (
			callbacks &&
			value?.kind === 'callback-choice' &&
			(!value.complete || value.value !== TRUTHY_VALUE)
		)
			callbacks.add(null);
		for (const choice of choices) {
			const fn =
				choice?.kind === 'callback' && !choice.node.async && !choice.node.generator
					? choice.node
					: null;
			callbacks?.add(fn);
			const iteration =
				fn &&
				(enclosing ?? {
					node: fn,
					call,
					each: receiver,
					first: currentEffect.acquisitions.length,
					acquisitions: [],
				});
			currentEffect.iteration = iteration;
			const frame = enclosing && fn && effectPolicy.enterCall(fn, call, []);
			try {
				visitCallable(choice, unwrap(call.arguments[0]), phase);
			} finally {
				if (enclosing && fn) effectPolicy.exitCall(frame);
			}
			if (!enclosing && iteration && (iteration.first || iteration.acquisitions.length))
				effectPolicy.checkOverwrites(currentEffect, iteration);
		}
		if (callbacks) (enclosing.callbacks ??= new Map()).set(call, callbacks);
	}

	function visitCallable(value, origin, phase, args = null) {
		if (value?.kind === 'callback') {
			const owners = value.owners ?? [];
			for (let index = owners.length - 1; index >= 0; index--) stateOwners.push(owners[index]);
			try {
				visitCallback(value.node, value.scope, phase, args);
			} finally {
				stateOwners.length -= owners.length;
			}
		} else if (value?.kind === 'callback-choice') {
			for (const callback of value.values) visitCallable(callback, origin, phase, args);
		} else if (value?.kind === 'effect-event') {
			if (phase === 'render') reportEffectEventCall(origin);
			else if (phase === 'effect' || phase === 'cleanup' || currentEffect !== null) {
				const enclosingCollectEffectReads = collectEffectReads;
				// Effect Events observe current values without subscribing the calling effect.
				// Their writes still participate in fetch and cross-effect state flow checks.
				collectEffectReads = false;
				try {
					visitEffectEventCallback(value.callback, origin, phase, args);
				} finally {
					collectEffectReads = enclosingCollectEffectReads;
				}
			}
		} else if (value?.kind === 'setter') {
			if (derivedWritePhaseActive(phase)) {
				reportDerivedWrite(origin, value.signal ? 'signal' : 'state');
				return;
			}
			if (currentEffect !== null && effectOwnsWrites) {
				if (value.state) currentEffect.writes.add(ownedState(value.state));
				// Effect-owned deferred work resumes only from an await or a promise callback.
				if (phase === 'deferred') effectPolicy.continuationWrite(currentEffect, origin);
			}
			if (phase === 'render' || phase === 'effect') reportSetter(origin, phase, value.signal);
		} else if (value?.kind === 'getter') {
			if (phase === 'render' && currentFunctionChecksRenderReads) reportStateGetterCall(origin);
		} else if (value?.kind === 'imported-callback') {
			const setup = currentEffect?.callback === value && !currentEffect.snapshot;
			const { request } = value.module;
			const found = value.module.run(
				value.callback,
				phase,
				exportedArguments(args, null, origin, request),
				callerState(setup),
			);
			reportReached(origin, found, request);
		}
	}

	/** Runs the function that `expression` names, here or in the module it is imported from. */
	function visitCallbackArgument(expression, scope, phase, args = null) {
		const callback = callableValue(expression, scope);
		if (callback !== null) visitCallable(callback, unwrap(expression), phase, args);
		if (options.importedCall && phase === 'render' && currentFunctionChecksImpureCalls)
			checkImportedCallback(expression, scope, args);
	}

	function checkImportedCallback(expression, scope, args, context) {
		const node = unwrap(expression);
		if (node?.type === 'SequenceExpression') {
			checkImportedCallback(node.expressions[node.expressions.length - 1], scope, args, context);
		} else if (node?.type === 'ConditionalExpression' || node?.type === 'LogicalExpression') {
			const logical = node.type === 'LogicalExpression';
			const branches = logical
				? logicalExpressionBranches(node, scope)
				: conditionalExpressionBranches(node, scope);
			// `&&` passes on its left side only when that is not callable.
			if ((branches & 1) !== 0 && node.operator !== '&&')
				checkImportedCallback(logical ? node.left : node.consequent, scope, args, context);
			if ((branches & 2) !== 0)
				checkImportedCallback(logical ? node.right : node.alternate, scope, args, context);
		} else checkImportedCall(node, scope, args, null, context);
	}

	function effectEventNodes(value, nodes = []) {
		if (value?.kind === 'callback') nodes.push(value.node);
		else if (value?.kind === 'callback-choice') {
			for (const callback of value.values) effectEventNodes(callback, nodes);
		}
		return nodes;
	}

	function staleValue(value) {
		if (value?.kind === 'state-tuple') {
			return value.snapshot.stale === true
				? value
				: { ...value, snapshot: { ...value.snapshot, stale: true } };
		}
		return (value?.kind === 'snapshot' || value?.kind === 'derived-state') && value.stale !== true
			? { ...value, stale: true }
			: value;
	}

	function visitFresh(value, origin, phase, args) {
		const nodes = effectEventNodes(value).filter((node) => !freshFunctions.has(node));
		for (const node of nodes) freshFunctions.add(node);
		try {
			visitCallable(value, origin, phase, args);
		} finally {
			for (const node of nodes) freshFunctions.delete(node);
		}
	}

	function visitEffectEventCallback(value, origin, phase, args) {
		// Deferred code outside an Effect Event passes its render snapshot in.
		const stale = phase === 'deferred' && !freshFunctions.has(currentFunction);
		visitFresh(value, origin, phase, stale ? args?.map(staleValue) : args);
	}

	// A helper called synchronously from an Effect Event runs with its values.
	function visitSynchronousCall(value, origin, phase, args) {
		if (freshFunctions.has(currentFunction)) visitFresh(value, origin, phase, args);
		else visitCallable(value, origin, phase, args);
	}

	function visitDerivedCallback(value, scope) {
		const callback = callableValue(value, scope);
		if (callback === null) return;
		const enclosingDerived = insideDerivedCallback;
		const enclosingEffect = currentEffect;
		const checkImpureCalls = currentFunctionChecksImpureCalls;
		const checkRenderReads = currentFunctionChecksRenderReads;
		insideDerivedCallback = true;
		currentEffect = null;
		currentFunctionChecksImpureCalls = false;
		currentFunctionChecksRenderReads = false;
		try {
			visitCallable(callback, unwrap(value), 'render');
		} finally {
			insideDerivedCallback = enclosingDerived;
			currentEffect = enclosingEffect;
			currentFunctionChecksImpureCalls = checkImpureCalls;
			currentFunctionChecksRenderReads = checkRenderReads;
		}
	}

	function visitSynchronousHookCallback(value, scope, phase, lazyInitializer = false) {
		const checkImpureCalls = currentFunctionChecksImpureCalls;
		// Lazy state and ref initialization may read a clock, randomness, or browser state.
		// Keep its existing state/ref/Effect Event checks at the synchronous render phase.
		if (lazyInitializer) currentFunctionChecksImpureCalls = false;
		try {
			visitCallbackArgument(value, scope, phase);
		} finally {
			currentFunctionChecksImpureCalls = checkImpureCalls;
		}
	}

	// Octane evaluates queued updaters and reducers while their owner renders and
	// can replay them over held transition values, so their bodies follow the
	// render checks. The state they receive is the owner's state value.
	function visitPureCallback(value, scope, args) {
		const enclosingPure = insidePureCallback;
		const enclosingEffect = currentEffect;
		const enclosingRetainedRowScope = currentRetainedRowScope;
		const checkImpureCalls = currentFunctionChecksImpureCalls;
		const checkRenderReads = currentFunctionChecksRenderReads;
		insidePureCallback = true;
		currentEffect = null;
		currentRetainedRowScope = null;
		currentFunctionChecksImpureCalls = currentFunctionChecksRenderReads = true;
		try {
			visitCallbackArgument(value, scope, 'render', args);
		} finally {
			insidePureCallback = enclosingPure;
			currentEffect = enclosingEffect;
			currentRetainedRowScope = enclosingRetainedRowScope;
			currentFunctionChecksImpureCalls = checkImpureCalls;
			currentFunctionChecksRenderReads = checkRenderReads;
		}
	}

	function visitStateCallback(node, hook, value, setters, scope) {
		if (hook === 'useReducer') {
			visitPureCallback(value, scope, [stateTupleBinding(node, scope).snapshot, OTHER_BINDING]);
		} else if (hook === 'useOptimistic') {
			const passthrough = snapshotBinding(argumentAt(node.arguments, 0), scope) ?? OTHER_BINDING;
			visitPureCallback(value, scope, [passthrough, OTHER_BINDING]);
		} else {
			for (const setter of setters) {
				visitPureCallback(value, scope, [updatedValue(setter)]);
			}
		}
	}

	function containsEffectEvent(value) {
		return (
			value?.kind === 'effect-event' ||
			(value?.kind === 'callback-choice' && value.values.some(containsEffectEvent))
		);
	}

	function visitExplicitDependencies(value, scope) {
		const node = unwrap(value);
		if (node?.type === 'ArrayExpression') {
			for (const element of node.elements ?? []) {
				if (element?.type === 'SpreadElement') {
					visitExplicitDependencies(element.argument, scope);
				} else if (containsEffectEvent(callableValue(element, scope))) {
					report(
						STRONG_EFFECT_EVENT_DEPENDENCY,
						unwrap(element),
						'Strong mode does not allow Effect Events in explicit hook dependency arrays. Effect Events are non-reactive; remove this dependency.',
					);
				}
			}
		} else if (node?.type === 'SequenceExpression') {
			visitExplicitDependencies(node.expressions?.[node.expressions.length - 1], scope);
		} else if (node?.type === 'ConditionalExpression' || node?.type === 'LogicalExpression') {
			const logical = node.type === 'LogicalExpression';
			const branches = logical
				? logicalExpressionBranches(node, scope)
				: conditionalExpressionBranches(node, scope);
			if ((branches & 1) !== 0)
				visitExplicitDependencies(logical ? node.left : node.consequent, scope);
			if ((branches & 2) !== 0)
				visitExplicitDependencies(logical ? node.right : node.alternate, scope);
		}
	}

	function hookComparatorName(property, scope, snapshot = false) {
		if (property?.type !== 'Property' || property.kind !== 'init') return null;
		const key = unwrap(property.key);
		const name =
			property.computed !== true
				? key?.type === 'Identifier'
					? key.name
					: key?.value
				: staticPrimitiveValue(key, scope);
		return snapshot
			? name === 'equal'
				? name
				: null
			: name === 'sourceEqual' || name === 'valueEqual'
				? name
				: null;
	}

	function hookComparatorOptionsExpression(value, scope) {
		const options = unwrap(value);
		if (options?.type === 'Identifier') {
			return resolve(scope, options.name)?.kind === 'comparator-options';
		}
		if (options?.type === 'SequenceExpression') {
			const expressions = options.expressions ?? [];
			return hookComparatorOptionsExpression(expressions[expressions.length - 1], scope);
		}
		if (options?.type === 'ConditionalExpression' || options?.type === 'LogicalExpression') {
			const logical = options.type === 'LogicalExpression';
			const branches = logical
				? logicalExpressionBranches(options, scope)
				: conditionalExpressionBranches(options, scope);
			return (
				((branches & 1) !== 0 &&
					(!logical || options.operator !== '&&') &&
					hookComparatorOptionsExpression(logical ? options.left : options.consequent, scope)) ||
				((branches & 2) !== 0 &&
					hookComparatorOptionsExpression(logical ? options.right : options.alternate, scope))
			);
		}
		return (
			options?.type === 'ObjectExpression' &&
			(options.properties ?? []).some((property) =>
				property.type === 'SpreadElement'
					? hookComparatorOptionsExpression(property.argument, scope)
					: hookComparatorName(property, scope) !== null ||
						hookComparatorName(property, scope, true) !== null,
			)
		);
	}

	function visitHookComparators(
		value,
		parentScope,
		phase,
		overridden,
		activeOptions,
		snapshot = false,
	) {
		let options = unwrap(value);
		let scope = parentScope;
		if (options?.type === 'Identifier') {
			const binding = resolve(scope, options.name);
			if (binding?.kind !== 'comparator-options') return;
			options = binding.node;
			scope = binding.scope;
		}
		if (
			(options?.type !== 'ObjectExpression' &&
				options?.type !== 'ConditionalExpression' &&
				options?.type !== 'LogicalExpression' &&
				options?.type !== 'SequenceExpression') ||
			activeOptions?.has(options)
		) {
			return;
		}
		overridden ??= new Set();
		activeOptions ??= new Set();
		activeOptions.add(options);
		try {
			if (options.type === 'SequenceExpression') {
				const expressions = options.expressions ?? [];
				visitHookComparators(
					expressions[expressions.length - 1],
					scope,
					phase,
					overridden,
					activeOptions,
					snapshot,
				);
				return;
			}
			if (options.type === 'ConditionalExpression' || options.type === 'LogicalExpression') {
				const logical = options.type === 'LogicalExpression';
				const branches = logical
					? logicalExpressionBranches(options, scope)
					: conditionalExpressionBranches(options, scope);
				const first =
					logical && options.operator === '&&' ? null : logical ? options.left : options.consequent;
				const second = logical ? options.right : options.alternate;
				if (branches !== 3) {
					visitHookComparators(
						branches === 1 ? first : second,
						scope,
						phase,
						overridden,
						activeOptions,
						snapshot,
					);
					return;
				}
				const firstOverrides = new Set(overridden);
				const secondOverrides = new Set(overridden);
				visitHookComparators(first, scope, phase, firstOverrides, activeOptions, snapshot);
				visitHookComparators(second, scope, phase, secondOverrides, activeOptions, snapshot);
				for (const name of firstOverrides) {
					if (secondOverrides.has(name)) overridden.add(name);
				}
				return;
			}
			const properties = options.properties ?? [];
			for (let index = properties.length - 1; index >= 0; index--) {
				const property = properties[index];
				if (property.type === 'SpreadElement') {
					visitHookComparators(
						property.argument,
						scope,
						phase,
						overridden,
						activeOptions,
						snapshot,
					);
					continue;
				}
				const name = hookComparatorName(property, scope, snapshot);
				if (name !== null && !overridden.has(name)) {
					overridden.add(name);
					if (snapshot)
						visitCallable(callableValue(property.value, scope), unwrap(property.value), 'effect');
					else visitSynchronousHookCallback(property.value, scope, phase);
				}
			}
		} finally {
			activeOptions.delete(options);
		}
	}

	function visit(node, scope, phase, readAccess = true, isExecutor = false) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, scope, phase);
			return;
		}
		if (TRANSPARENT_EXPRESSIONS.has(node.type)) {
			visit(node.expression, scope, phase, readAccess, isExecutor);
			return;
		}
		if (node.type?.startsWith('TS')) return;
		if (node.type === 'ExpressionStatement') droppedCalls.add(unwrap(node.expression));
		// Only result positions can supply the executor. Its body runs after the
		// arguments evaluate, so avoid visiting it here as an escaped callback.
		if (isExecutor) {
			markSynchronousCall(node, scope, phase);
			if (phase === 'render' && FUNCTION_TYPES.has(node.type) && !node.generator) return;
		}
		templatePolicy.visit(node, scope, readAccess);
		renderPolicy.visit(node, scope);

		switch (node.type) {
			case 'ImportDeclaration':
			case 'MetaProperty':
			case 'JSXIdentifier':
			case 'Literal':
			case 'ThisExpression':
			case 'Super':
				return;
			case 'BreakStatement':
			case 'ContinueStatement':
				recordJump(node);
				return;
			case 'Identifier':
				if (readAccess) statePolicy.checkReadAfterUpdate(node, resolve(scope, node.name), scope);
				if (readAccess && !syncCallIdentifiers.has(node)) {
					const binding = resolve(scope, node.name);
					if (binding?.kind === 'callback') {
						escapedLocalCallbacks.add(binding.node);
					}
				}
				if (readAccess && collectEffectReads && currentEffect !== null) {
					const binding = resolve(scope, node.name);
					if (binding?.kind === 'snapshot' && binding.state) {
						currentEffect.reads.add(ownedState(binding.state));
					}
					if (binding?.kind === 'derived-state')
						for (const state of binding.states) currentEffect.reads.add(ownedState(state));
				}
				if (
					readAccess &&
					phase === 'render' &&
					currentFunctionChecksImpureCalls &&
					ambientReference(node, scope)?.kind === 'ambient'
				) {
					reportAmbientRead(node);
				}
				if (
					readAccess &&
					phase === 'render' &&
					currentFunctionChecksRenderReads &&
					mutableModuleRead(node.name, scope)
				) {
					reportModuleStateRead(node);
				}
				if (readAccess && hiddenEffectRead(phase) && mutableModuleRead(node.name, scope)) {
					effectPolicy.hiddenDependency(node);
				}
				return;
			case 'JSXOpeningElement': {
				let name = node.name;
				const member = name?.type === 'JSXMemberExpression';
				let ambientMember;
				while (name?.type === 'JSXMemberExpression') {
					if (
						phase === 'render' &&
						currentFunctionChecksImpureCalls &&
						isAmbientMemberRead(name, scope)
					) {
						ambientMember = name;
					}
					name = name.object;
				}
				if (
					name?.type === 'JSXIdentifier' &&
					(member || (!/^[a-z]/.test(name.name) && !name.name.includes('-'))) &&
					phase === 'render' &&
					currentFunctionChecksImpureCalls
				) {
					const reference = ambientReference(name, scope);
					if (reference?.kind === 'ambient' || ambientMember) {
						reportAmbientRead(ambientMember ?? name);
					}
				}
				if (
					name?.type === 'JSXIdentifier' &&
					(member || (!/^[a-z]/.test(name.name) && !name.name.includes('-'))) &&
					phase === 'render' &&
					currentFunctionChecksRenderReads &&
					mutableModuleRead(name.name, scope)
				) {
					reportModuleStateRead(name);
				}
				if (
					phase === 'render' &&
					!member &&
					name?.type === 'JSXIdentifier' &&
					!/^[a-z]/.test(name.name) &&
					!name.name.includes('-')
				) {
					const tagBinding = resolve(scope, name.name);
					if (
						(tagBinding?.kind === 'callback' || tagBinding?.kind === 'render-component') &&
						isInRenderScope(tagBinding.scope)
					) {
						report(
							STRONG_NESTED_COMPONENT,
							name,
							`Strong mode does not allow defining component \`${name.name}\` during render and rendering it as \`<${name.name} />\`. A new component identity is created on every render, which unmounts and remounts its subtree and resets its state. Move \`${name.name}\` to module scope and pass dynamic values as props.`,
						);
					}
				}
				for (const key in node) {
					if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) visit(node[key], scope, phase);
				}
				// A component decides when to call a ref prop. A host element's ref
				// runs when the element commits, wherever its JSX was created.
				if (
					!member &&
					(name?.type === 'JSXNamespacedName' ||
						(name?.type === 'JSXIdentifier' && /^[a-z]|-/.test(name.name)))
				) {
					for (const attribute of node.attributes ?? []) {
						if (attribute.type === 'JSXAttribute' && attribute.name?.name === 'ref') {
							visitHostRef(attribute.value?.expression, scope);
						}
					}
				}
				return;
			}
			case 'JSXSpreadAttribute':
				visit(node.argument, scope, phase);
				if (
					currentFunctionChecksImpureCalls &&
					phaseAfter(node.argument, phase) === 'render' &&
					ambientReference(node.argument, scope) === GLOBAL_OBJECT_BINDING
				) {
					reportAmbientRead(node);
				}
				return;
			case 'ExportNamedDeclaration':
			case 'ExportDefaultDeclaration':
				visit(node.declaration, scope, phase);
				return;
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				// A declaration does not execute a callback. Calls and callbacks
				// passed to external work are visited separately with the effect.
				const enclosingEffect = currentEffect;
				const enclosingDeferredLocalCallback = currentDeferredLocalCallback;
				const enclosingDerived = insideDerivedCallback;
				currentEffect = null;
				insideDerivedCallback = false;
				if (
					node.type === 'FunctionDeclaration' &&
					node.generator !== true &&
					(phase === 'render' || (phase === 'event' && currentDeferredLocalCallback !== null))
				) {
					declaredLocalCallbacks.add(node);
				}
				const nextPhase =
					phase === 'module'
						? 'render'
						: statePolicy.isAsynchronousCallback(node)
							? 'deferred'
							: 'event';
				currentDeferredLocalCallback =
					nextPhase !== 'event'
						? null
						: declaredLocalCallbacks.has(node)
							? node
							: syncInlineCallbacks.has(node)
								? enclosingDeferredLocalCallback
								: null;
				try {
					// A nested callback runs at an unknown later time. Only timer and
					// promise callbacks, like code after an await, are provably deferred.
					visitFunction(node, scope, nextPhase);
				} finally {
					currentDeferredLocalCallback = enclosingDeferredLocalCallback;
					insideDerivedCallback = enclosingDerived;
					currentEffect = enclosingEffect;
				}
				return;
			}
			case 'AwaitExpression': {
				visit(node.argument, scope, phase);
				// Every await yields, so a flag checked before it may be stale after it.
				if (currentEffect !== null) effectPolicy.continuation(node.argument);
				return;
			}
			case 'ReturnStatement': {
				visit(node.argument, scope, phase);
				if (
					currentEffect !== null &&
					!currentEffect.snapshot &&
					effectCallbackIsCurrent(currentEffect.callback)
				) {
					markEffectCleanup(node.argument, scope);
				}
				if (returnCollector?.fn === currentFunction) {
					returnCollector.shapes.push(returnShape(node.argument, scope));
				}
				return;
			}
			case 'ClassDeclaration':
			case 'ClassExpression': {
				const classScope = createScope(scope, 'block', [], node.id ? [node.id] : []);
				visit(node.decorators, scope, phase);
				visit(node.superClass, classScope, phase);
				visit(node.body, classScope, phase);
				return;
			}
			case 'MethodDefinition':
			case 'PropertyDefinition':
			case 'AccessorProperty': {
				visit(node.decorators, scope, phase);
				if (node.computed) visit(node.key, scope, phase);
				const immediate = node.type === 'MethodDefinition' || node.static;
				// Instance fields run at construction, not in an effect's promise flow.
				const enclosingOwnsWrites = effectOwnsWrites;
				if (!immediate) effectOwnsWrites = false;
				try {
					visit(node.value, scope, immediate ? phase : 'event');
				} finally {
					effectOwnsWrites = enclosingOwnsWrites;
				}
				return;
			}
			case 'BlockStatement':
			case 'JSXCodeBlock': {
				if (node.type === 'JSXCodeBlock') hasNestedCodeBlock = true;
				const block = createScope(scope, 'block', node.body ?? []);
				renderPolicy.predeclareSchedulers(node.body, block);
				const executionPhase = visitStatements(node.body, block, phase);
				if (node.render) visit(node.render, block, executionPhase);
				return;
			}
			case 'IfStatement':
			case 'ConditionalExpression': {
				visit(node.test, scope, phase);
				const branchPhase = phaseAfter(node.test, phase);
				const branches = conditionalExpressionBranches(node, scope);
				const guards = currentEffect === null ? undefined : effectPolicy.saveGuards();
				const before = guards === undefined ? undefined : effectPolicy.saveFlow();
				let consequentFlow = before;
				if ((branches & 1) !== 0) {
					if (guards !== undefined) effectPolicy.guard(node.test, true);
					visit(node.consequent, scope, branchPhase, true, isExecutor);
					if (guards !== undefined) {
						effectPolicy.restoreGuards(guards);
						consequentFlow = effectPolicy.saveFlow();
						effectPolicy.restoreFlow(before);
					}
				}
				if ((branches & 2) !== 0) {
					if (guards !== undefined) effectPolicy.guard(node.test, false);
					visit(node.alternate, scope, branchPhase, true, isExecutor);
					if (guards !== undefined) effectPolicy.restoreGuards(guards);
				}
				if (before !== undefined) {
					effectPolicy.restoreFlow(
						joinBranchFlows(node, branches, consequentFlow, effectPolicy.saveFlow(), before),
					);
				}
				return;
			}
			case 'LogicalExpression':
				visit(node.left, scope, phase, true, isExecutor && node.operator !== '&&');
				const logicalBranches = logicalExpressionBranches(node, scope);
				if ((logicalBranches & 2) !== 0) {
					const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
					const guards =
						currentEffect === null
							? undefined
							: node.operator === '??'
								? effectPolicy.guardNullish(node.left)
								: effectPolicy.guard(node.left, node.operator === '&&');
					visit(node.right, scope, phaseAfter(node.left, phase), true, isExecutor);
					if (guards !== undefined) effectPolicy.restoreGuards(guards);
					// The right operand may not run.
					if (before !== undefined && (logicalBranches & 1) !== 0) {
						effectPolicy.restoreFlow(effectPolicy.joinBranches(before, effectPolicy.saveFlow()));
					}
				}
				return;
			case 'BinaryExpression':
				visit(node.left, scope, phase);
				visit(node.right, scope, phaseAfter(node.left, phase));
				return;
			case 'SequenceExpression':
				visitExpressionList(
					node.expressions,
					scope,
					phase,
					isExecutor ? node.expressions.at(-1) : null,
				);
				return;
			case 'ArrayExpression':
				visitExpressionList(node.elements, scope, phase);
				return;
			case 'TemplateLiteral':
				visitExpressionList(node.expressions, scope, phase);
				return;
			case 'ObjectExpression': {
				let executionPhase = phase;
				for (const property of node.properties ?? []) {
					if (property.type === 'SpreadElement') {
						visit(property.argument, scope, executionPhase);
						const spreadPhase = phaseAfter(property.argument, executionPhase);
						if (
							spreadPhase === 'render' &&
							currentFunctionChecksImpureCalls &&
							ambientReference(property.argument, scope) === GLOBAL_OBJECT_BINDING
						) {
							reportAmbientRead(property);
						}
						if (
							spreadPhase === 'render' &&
							currentFunctionChecksRenderReads &&
							isRefObject(property.argument, scope)
						) {
							reportRefRead(property);
						}
						executionPhase = spreadPhase;
						continue;
					}
					if (property.computed === true) {
						visit(property.key, scope, executionPhase);
						executionPhase = phaseAfter(property.key, executionPhase);
					}
					if (property.kind === 'init' && property.method !== true) {
						visit(property.value, scope, executionPhase);
						executionPhase = phaseAfter(property.value, executionPhase);
					}
				}
				return;
			}
			case 'MemberExpression': {
				visit(node.object, scope, phase);
				if (
					node.optional === true
						? definitelyNullishOptionalValue(node.object, scope)
						: definitelySkippedOptionalContinuation(node.object, scope)
				) {
					return;
				}
				if (node.computed === true) {
					const propertyPhase = phaseAfter(node.object, phase, true, node.optional === true);
					visit(node.property, scope, propertyPhase);
					if (
						readAccess &&
						propertyPhase === 'render' &&
						currentFunctionChecksRenderReads &&
						readCurrentRef(node, scope) &&
						phaseAfter(node.property, propertyPhase) === 'render'
					) {
						reportRefRead(node);
					}
				} else if (
					readAccess &&
					phase === 'render' &&
					currentFunctionChecksRenderReads &&
					readCurrentRef(node, scope) &&
					phaseAfter(node.object, phase, true, node.optional === true) === 'render'
				) {
					reportRefRead(node);
				}
				if (
					readAccess &&
					phase === 'render' &&
					currentFunctionChecksImpureCalls &&
					isAmbientMemberRead(node, scope)
				) {
					const propertyPhase = phaseAfter(node.object, phase, true, node.optional === true);
					if (phaseAfter(node.computed ? node.property : null, propertyPhase) === 'render') {
						reportAmbientRead(node);
					}
				}
				if (readAccess && collectEffectReads && currentEffect !== null) {
					const snapshot = snapshotBinding(node, scope);
					if (snapshot?.state) currentEffect.reads.add(ownedState(snapshot.state));
				}
				return;
			}
			case 'LabeledStatement': {
				// The labels name the loop or switch that the body starts with.
				const labels = [...(pendingLabels ?? []), node.label?.name];
				pendingLabels = null;
				const body = unwrap(node.body);
				if (
					body?.type === 'LabeledStatement' ||
					body?.type === 'SwitchStatement' ||
					body?.type === 'ForStatement' ||
					body?.type === 'ForInStatement' ||
					body?.type === 'ForOfStatement' ||
					body?.type === 'WhileStatement' ||
					body?.type === 'DoWhileStatement'
				) {
					pendingLabels = labels;
					visit(node.body, scope, phase);
					pendingLabels = null;
					return;
				}
				// `label: { … break label; … }` leaves the labeled statement.
				pendingLabels = labels;
				const blockTarget = enterJumpTarget(null);
				visit(node.body, scope, phase);
				if (blockTarget !== null) {
					effectPolicy.restoreFlow(exitJumpTarget(blockTarget, effectPolicy.saveFlow()));
				}
				return;
			}
			case 'TryStatement': {
				if (node.handler != null && phase === 'render' && currentFunctionChecksRenderReads) {
					checkTryJsx(node.block);
				}
				const enclosingOverride = currentEffect?.overridesReturn;
				if (
					currentEffect &&
					node.finalizer &&
					effectCallbackIsCurrent(currentEffect.callback) &&
					branchAlwaysExits(node.finalizer) &&
					statementCompletions(node.finalizer).has('return')
				) {
					// The finalizer replaces returns from both the try and catch blocks.
					currentEffect.overridesReturn = true;
				}
				const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
				visit(node.block, scope, phase);
				// In an async function, catch runs synchronously only if the try block can
				// throw before it yields, and finally only if try/catch can finish first.
				const asyncTry = currentFunctionIsAsync && phase !== 'deferred';
				const handlerPhase = asyncTry && !catchRunsSynchronously(node) ? 'deferred' : phase;
				const finalizerPhase = asyncTry && tryClausesSyncOutcome(node) === 0 ? 'deferred' : phase;
				const afterBlockFlow = before === undefined ? undefined : effectPolicy.saveFlow();
				let afterHandlerFlow = afterBlockFlow;
				if (before !== undefined && node.handler != null) {
					// The handler can start before or after any yield in the block.
					const afterBlock = afterBlockFlow;
					effectPolicy.restoreFlow(effectPolicy.joinFlow(before, afterBlock));
					visit(node.handler, scope, handlerPhase);
					afterHandlerFlow = effectPolicy.saveFlow();
					// Only a path that completes normally reaches the next statement.
					const blockExits = branchAlwaysExits(node.block);
					const handlerExits = branchAlwaysExits(node.handler.body);
					if (handlerExits && !blockExits) effectPolicy.restoreFlow(afterBlock);
					else if (blockExits === handlerExits) {
						effectPolicy.restoreFlow(effectPolicy.joinFlow(afterBlock, effectPolicy.saveFlow()));
					}
				} else {
					visit(node.handler, scope, handlerPhase);
				}
				if (before !== undefined && node.finalizer != null) {
					currentEffect.overridesReturn = enclosingOverride;
					// finally can follow the block, the handler, or a throw part way
					// through either, but only normal completion reaches what follows.
					const completed = effectPolicy.saveFlow();
					const start = effectPolicy.joinFlow(
						effectPolicy.joinFlow(before, afterBlockFlow),
						afterHandlerFlow,
					);
					effectPolicy.restoreFlow(start);
					visit(node.finalizer, scope, finalizerPhase);
					if (effectPolicy.saveFlow() === start) effectPolicy.restoreFlow(completed);
				} else {
					visit(node.finalizer, scope, finalizerPhase);
				}
				return;
			}
			case 'JSXSwitchExpression': {
				visit(node.discriminant, scope, phase);
				let searchPhase = phaseAfter(node.discriminant, phase);
				for (const branch of node.cases ?? []) {
					visit(branch.test, scope, searchPhase);
					searchPhase = phaseAfter(branch.test, searchPhase);
					const caseScope = createScope(scope, 'function', branch.consequent ?? []);
					if (isComponentOrHookScope(scope)) caseScope.componentOrHookScope = true;
					predeclareHoistedVars(branch.consequent, caseScope);
					renderPolicy.predeclareSchedulers(branch.consequent, caseScope);
					visitStatements(branch.consequent, caseScope, searchPhase);
				}
				return;
			}
			case 'SwitchStatement': {
				visit(node.discriminant, scope, phase);
				const initialPhase =
					currentFunctionIsAsync && phase !== 'deferred' && alwaysAwaits(node.discriminant)
						? 'deferred'
						: phase;
				const branches = node.cases ?? [];
				const switchScope = createScope(scope, 'block');
				for (const branch of branches) predeclareStatements(branch.consequent, switchScope);
				// All cases share one lexical scope, including names shadowed by later cases.
				for (const branch of branches)
					renderPolicy.predeclareSchedulers(branch.consequent, switchScope);

				let searchPhase = initialPhase;
				for (const branch of branches) {
					visit(branch.test, switchScope, searchPhase);
					if (currentFunctionIsAsync && searchPhase !== 'deferred' && alwaysAwaits(branch.test)) {
						searchPhase = 'deferred';
					}
				}

				const fallbackPhase = searchPhase;
				searchPhase = initialPhase;
				let fallthroughPhase = null;
				// Each case starts from the switch, or also from the case falling into it.
				const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
				const entries = before && effectPolicy.switchEntries(node, currentEffect);
				const saved = before && effectPolicy.saveGuards();
				let falling, cases;
				const switchTarget = enterJumpTarget(false);
				for (const branch of branches) {
					if (before) cases = effectPolicy.enterCase(before, entries.get(branch), falling, cases);
					if (currentFunctionIsAsync && searchPhase !== 'deferred' && alwaysAwaits(branch.test)) {
						searchPhase = 'deferred';
					}
					const matchingPhase = branch.test == null ? fallbackPhase : searchPhase;
					const branchPhase =
						matchingPhase === 'deferred' &&
						(fallthroughPhase == null || fallthroughPhase === 'deferred')
							? 'deferred'
							: phase;
					// A case may be entered directly, so it never sees another case's updates.
					switchScope.updatedStates = null;
					const executionPhase = visitStatements(branch.consequent, switchScope, branchPhase);
					const last = branch.consequent?.[branch.consequent.length - 1];
					fallthroughPhase =
						last?.type === 'BreakStatement' ||
						last?.type === 'ContinueStatement' ||
						last?.type === 'ReturnStatement' ||
						last?.type === 'ThrowStatement'
							? null
							: executionPhase;
					if (before) {
						effectPolicy.restoreGuards(saved);
						// Breaks are recorded at the jump. Only normal completions
						// enter the next arm (including from inside a nested block).
						if (!statementsCompletions(branch.consequent).has('normal')) cases = undefined;
						falling = cases && effectPolicy.saveFlow();
					}
				}
				if (before) {
					if (entries.has(null)) {
						effectPolicy.enterCase(before, entries.get(null));
						switchTarget.breaks.push(effectPolicy.saveFlow());
						effectPolicy.restoreGuards(saved);
					}
					if (falling) switchTarget.breaks.push(falling);
					const joined = exitJumpTarget(switchTarget, null);
					if (joined) effectPolicy.leaveSwitch(before, joined, node, switchTarget.breaks);
				}
				return;
			}
			case 'VariableDeclaration': {
				let declarationPhase = phase;
				for (const declaration of node.declarations ?? []) {
					declarationPhase = bindDeclaration(declaration, node.kind, scope, declarationPhase);
				}
				return;
			}
			case 'CallExpression': {
				const hook = importedHook(node.callee, scope);
				const callee = unwrap(node.callee);
				const derivedFactory = hook === null && importedSignalFactory(callee, scope) === 'derived$';
				const derivedCallback = derivedFactory ? argumentAt(node.arguments, 0) : null;
				const wrapped =
					hook === 'memo' || hook === 'lazy' ? callableValue(node.arguments?.[0], scope) : null;
				if (wrapped) templatePolicy.recordComponent(wrapped, hook === 'lazy');
				const component =
					wrapped?.kind === 'callback' && (hook === 'memo' || hasRenderOutput(wrapped.node))
						? wrapped
						: null;
				markSynchronousCall(callee, scope, phase);
				if (!FUNCTION_TYPES.has(callee?.type)) visit(node.callee, scope, phase);
				if (
					node.optional === true
						? definitelyNullishOptionalValue(node.callee, scope)
						: definitelySkippedOptionalContinuation(node.callee, scope)
				) {
					return;
				}
				let executionPhase = phaseAfter(node.callee, phase, true, node.optional === true);
				const lazyInitializer =
					hook === 'useState' || hook === 'useLazyRef' || hook === 'useInitialValue';
				const synchronousCallbackIndex =
					hook === 'useLinkedState'
						? 1
						: hook === 'useReducer'
							? 2
							: lazyInitializer ||
								  hook === 'useMemo' ||
								  LAYOUT_SNAPSHOT_HOOKS.has(hook) ||
								  EFFECT_HOOKS.has(hook)
								? 0
								: -1;
				const updaterSetters =
					hook === null && node.arguments?.length > 0
						? statePolicy.updaterSetters(callee, scope)
						: [];
				const pureCallbackIndex =
					hook === 'useReducer'
						? 0
						: hook === 'useOptimistic'
							? 1
							: updaterSetters.length !== 0
								? 0
								: -1;
				const deferredCallbacks = hook === null ? statePolicy.enterCall(node, callee, scope) : null;
				// A known array method runs its callback now; in render (or inside derived$), so does the callback.
				const arrayCallbackIndex =
					hook === null &&
					pureCallbackIndex === -1 &&
					(executionPhase === 'render' || derivedWritePhaseActive(executionPhase))
						? renderPolicy.arrayCallbackIndex(callee, scope, node.arguments)
						: -1;
				const deferredArrayCallbackIndex =
					hook === null &&
					pureCallbackIndex === -1 &&
					executionPhase === 'event' &&
					currentDeferredLocalCallback !== null
						? renderPolicy.arrayCallbackIndex(callee, scope, node.arguments)
						: -1;
				// The hook and updater callbacks visited below with their own phase. visitEffect,
				// which also checks layout snapshots, still reads its callback by syntactic
				// position.
				const synchronousCallback =
					synchronousCallbackIndex === -1
						? null
						: EFFECT_HOOKS.has(hook) || LAYOUT_SNAPSHOT_HOOKS.has(hook)
							? (node.arguments?.[synchronousCallbackIndex] ?? null)
							: argumentAt(node.arguments, synchronousCallbackIndex);
				const pureCallback =
					pureCallbackIndex === -1 ? null : argumentAt(node.arguments, pureCallbackIndex);
				const ownsCallback = (value) =>
					value != null &&
					(value === synchronousCallback || value === pureCallback || value === derivedCallback) &&
					FUNCTION_TYPES.has(unwrap(value)?.type);
				for (let index = 0; index < (node.arguments?.length ?? 0); index++) {
					const argument = node.arguments[index];
					const array = argument.type === 'SpreadElement' ? unwrap(argument.argument) : null;
					if (array?.type === 'ArrayExpression' && array.elements.some(ownsCallback)) {
						// A literal spread's other elements evaluate here, in order.
						let elementPhase = executionPhase;
						for (const element of array.elements) {
							if (element === null) continue;
							if (!ownsCallback(element)) visit(element, scope, elementPhase);
							elementPhase = phaseAfter(element, elementPhase);
						}
					} else if (
						(!ownsCallback(argument) &&
							(index !== arrayCallbackIndex || unwrap(argument)?.generator === true) &&
							!(index === 0 && component !== null)) ||
						!FUNCTION_TYPES.has(unwrap(argument)?.type)
					) {
						const unwrappedArg = unwrap(argument);
						if (
							executionPhase === 'render' &&
							unwrappedArg?.type === 'Identifier' &&
							(index === arrayCallbackIndex ||
								(argument === synchronousCallback &&
									!EFFECT_HOOKS.has(hook) &&
									!LAYOUT_SNAPSHOT_HOOKS.has(hook)))
						) {
							syncCallIdentifiers.add(unwrappedArg);
						} else if (index === deferredArrayCallbackIndex) {
							markSynchronousCall(unwrappedArg, scope, 'event');
						}
						visit(argument, scope, executionPhase);
					}
					executionPhase = phaseAfter(argument, executionPhase);
				}
				const arrayCallback = node.arguments?.[arrayCallbackIndex];
				if (arrayCallback !== undefined && arrayCallback.type !== 'SpreadElement') {
					visitCallbackArgument(
						arrayCallback,
						scope,
						executionPhase === 'render' ? 'render' : 'deferred',
						ARRAY_CALLBACK_ARGUMENTS,
					);
				}
				if (pureCallback !== null) {
					visitStateCallback(node, hook, pureCallback, updaterSetters, scope);
				}
				if (hook === null) {
					if (executionPhase === 'deferred') {
						statePolicy.checkStaleUpdate(
							callee,
							node.arguments,
							scope,
							freshFunctions.has(currentFunction),
						);
					}
					if (insidePureCallback && executionPhase === 'render') {
						statePolicy.checkPureCall(callee, scope, deferredCallbacks !== null);
					}
					if (deferredCallbacks !== null && currentEffect === null) {
						const enclosingDerived = insideDerivedCallback;
						insideDerivedCallback = false;
						try {
							for (const argument of deferredCallbacks) {
								const value = unwrap(argument);
								if (!FUNCTION_TYPES.has(value?.type)) {
									visitCallable(callableValue(argument, scope), value, 'deferred');
								}
							}
						} finally {
							insideDerivedCallback = enclosingDerived;
						}
					}
				}
				const dependencyIndex =
					hook === 'useImperativeHandle' || hook === 'useTrackedLayoutSnapshot'
						? 2
						: EFFECT_HOOKS.has(hook) || hook === 'useMemo' || hook === 'useCallback'
							? 1
							: -1;
				if (
					dependencyIndex !== -1 &&
					!node.arguments
						?.slice(0, dependencyIndex + 1)
						.some((argument) => argument.type === 'SpreadElement')
				) {
					visitExplicitDependencies(node.arguments?.[dependencyIndex], scope);
				}
				if (derivedFactory) {
					visitDerivedCallback(derivedCallback, scope);
					return;
				}
				if (EFFECT_HOOKS.has(hook)) {
					visitEffect(node, scope);
					return;
				}
				if (LAYOUT_SNAPSHOT_HOOKS.has(hook)) {
					// The callback runs at layout time. Apply effect ownership checks,
					// but its return is data and its options are not dependencies.
					visitEffect(node, scope, true);
					return;
				}
				if (
					hook === 'useReducer' &&
					executionPhase === 'render' &&
					(node.arguments?.[2] == null ||
						staticExpressionValue(node.arguments[2], scope) === UNDEFINED_VALUE) &&
					propProjection(node.arguments?.[1], scope)
				)
					unlinkedPropInitializers.add(unwrap(node.arguments[1]));
				if (lazyInitializer || hook === 'useMemo') {
					if (
						hook === 'useState' &&
						executionPhase === 'render' &&
						propProjection(node.arguments?.[0], scope) &&
						callableValue(node.arguments?.[0], scope) === null
					) {
						unlinkedPropInitializers.add(unwrap(node.arguments[0]));
					}
					visitSynchronousHookCallback(
						synchronousCallback,
						scope,
						executionPhase,
						hook !== 'useMemo',
					);
					return;
				}
				if (hook === 'useReducer') {
					visitSynchronousHookCallback(synchronousCallback, scope, executionPhase, true);
					return;
				}
				if (hook === 'useLinkedState') {
					visitSynchronousHookCallback(synchronousCallback, scope, executionPhase);
					visitHookComparators(node.arguments?.[2], scope, executionPhase);
					return;
				}
				if (component !== null) {
					// memo owns a component callback. lazy also accepts a module
					// loader, so require JSX evidence before treating it as a render.
					const checkImpureCalls = currentFunctionChecksImpureCalls;
					const checkRenderReads = currentFunctionChecksRenderReads;
					currentFunctionChecksImpureCalls = true;
					currentFunctionChecksRenderReads = true;
					renderRoots.add(component.node);
					try {
						visitCallback(component.node, component.scope, 'render');
					} finally {
						currentFunctionChecksImpureCalls = checkImpureCalls;
						currentFunctionChecksRenderReads = checkRenderReads;
					}
					return;
				}
				if (
					strongHookAnalysis.callNames.get(node) === 'flushSync' &&
					(executionPhase === 'effect' ||
						executionPhase === 'cleanup' ||
						(executionPhase === 'render' && currentFunctionChecksRenderReads))
				)
					reportFlushSync(callee, executionPhase);
				if (executionPhase === 'render' && currentFunctionChecksImpureCalls) {
					renderPolicy.call(node, callee, scope, !insidePureCallback);
					if (hook === null && options.importedCall) {
						const args = argumentValues(node.arguments, scope);
						const module = checkImportedCall(callee, scope, args, node.arguments);
						if (module === null) callShapes.delete(node);
						else callShapes.set(node, deriveMember({ call: node, module }, module.returned));
					}
				} else if (hook === null && options.importedCall) {
					followImportedCall(node, callee, scope, executionPhase);
				}
				// Lazy initializers skip the impure-call checks above but still run in
				// render, so they may not schedule work either. Updaters and reducers
				// report scheduling through the state policy instead.
				if (
					executionPhase === 'render' &&
					currentFunctionChecksRenderReads &&
					!insidePureCallback
				) {
					renderPolicy.schedule(callee, scope);
				}
				const mutation = statePolicy.snapshotMutation(callee, node.arguments, scope);
				if (mutation !== null) reportSnapshotMutationIn(mutation, executionPhase);
				if (executionPhase === 'render' && callee?.type === 'MemberExpression') {
					const method = callee.computed
						? staticPrimitiveValue(callee.property, scope)
						: callee.property?.name;
					if (ARRAY_MUTATORS.has(method)) reportRetainedRowMutation(callee.object, scope);
					if (currentFunctionChecksRenderReads && typeof method === 'string') {
						const receiver = unwrap(callee.object);
						const targetMethods =
							receiver?.type === 'Identifier' && resolve(scope, receiver.name) === null
								? TARGET_MUTATORS.get(receiver.name)
								: undefined;
						if (targetMethods?.has(method) && node.arguments?.[0] != null) {
							if (directPropBinding(node.arguments[0], scope) !== null) {
								reportPropMutation(callee);
							} else if (moduleTargetRoot(node.arguments[0], scope) !== null) {
								reportModuleStateWrite(callee);
							}
						} else if (
							ARRAY_MUTATORS.has(method) &&
							directPropBinding(callee.object, scope) !== null
						) {
							reportPropMutation(callee);
						} else if (
							receiver?.type === 'Identifier' &&
							resolveScope(scope, receiver.name) === moduleScope &&
							!isDirectSignalHandleExpression(receiver)
						) {
							const kind = moduleCollectionKinds.get(receiver.name);
							if (
								(kind === 'array' && ARRAY_MUTATORS.has(method)) ||
								COLLECTION_MUTATORS.get(kind)?.has(method)
							) {
								reportModuleStateWrite(callee);
							}
						}
					}
				}
				if (currentEffect !== null && hook === null) {
					const callback = callableValue(callee, scope);
					if (callback === null || callback.kind === 'imported-callback') {
						// Transitions, microtasks, timers, frames, idle callbacks, and
						// settled promises only defer their callbacks: that is still setup.
						const immediate = transitionStart(callee, scope)
							? 'sync'
							: effectPolicy.defersSetup(node);
						const promiseContinuation =
							!immediate &&
							callee?.type === 'MemberExpression' &&
							['then', 'catch', 'finally'].includes(ambientPropertyKey(callee, scope));
						const beforeOwnsWrites = effectOwnsWrites;
						const beforeFlow = effectPolicy.saveFlow();
						const enclosingEach = currentEffect.iteration;
						const each =
							(executionPhase === 'effect' || (enclosingEach && executionPhase === 'event')) &&
							callee?.type === 'MemberExpression' &&
							ambientPropertyKey(callee, scope) === 'forEach';
						effectOwnsWrites &&= immediate !== false || promiseContinuation;
						if (promiseContinuation) effectPolicy.continuation(callee.object);
						else if (immediate === 'yield') effectPolicy.continuation(null);
						try {
							for (const argument of deferredCallbacks ?? node.arguments ?? []) {
								const value = callableValue(argument, scope);
								const phase = immediate
									? executionPhase
									: deferredCallbacks !== null
										? 'deferred'
										: 'event';
								if (
									argument === node.arguments[0] &&
									(each || (enclosingEach && immediate === 'sync'))
								) {
									visitEach(value, node, callee.object, phase, each ? null : enclosingEach);
								} else {
									currentEffect.iteration = null;
									visitCallable(value, unwrap(argument), phase);
								}
							}
						} finally {
							currentEffect.iteration = enclosingEach;
							effectOwnsWrites = beforeOwnsWrites;
							effectPolicy.restoreFlow(beforeFlow);
						}
					}
					if (executionPhase === 'effect') effectPolicy.acquire(currentEffect, node);
					else if (executionPhase === 'event' && currentEffect.iteration)
						effectPolicy.acquire(currentEffect.iteration, node);
				} else if (
					hook === null &&
					(executionPhase === 'cleanup' ||
						(executionPhase === 'render' && currentFunctionChecksRenderReads)) &&
					(effectPolicy.runsCallbackNow(node) || transitionStart(callee, scope))
				) {
					// Render and cleanup run these callbacks now too, so their checks apply.
					for (const argument of node.arguments ?? [])
						visitCallbackArgument(argument, scope, executionPhase);
				}
				checkDerivedDomWrite(callee, callee, node.arguments ?? [], scope, executionPhase);
				if (
					executionPhase === 'render' ||
					executionPhase === 'effect' ||
					executionPhase === 'cleanup' ||
					currentEffect !== null ||
					derivedWritePhaseActive(executionPhase) ||
					FUNCTION_TYPES.has(callee?.type)
				) {
					const callback = callableValue(callee, scope);
					if (callback !== null) {
						// An Effect Event runs its callback synchronously, like a local
						// helper: its parameters name this call's arguments, and what it
						// returns, such as a disposer, is this call's value.
						const invoked = callback.kind === 'effect-event' ? callback.callback : callback;
						const enclosingCollector = returnCollector;
						const collector =
							invoked?.kind === 'callback' && invoked.node.async !== true
								? { fn: invoked.node, shapes: [] }
								: null;
						returnCollector = collector;
						const frame =
							currentEffect !== null && invoked?.kind === 'callback'
								? effectPolicy.enterCall(invoked.node, node)
								: undefined;
						try {
							if (callback.kind === 'callback') stateOwners.push({ call: node, fn: callback.node });
							visitSynchronousCall(
								callback,
								callee,
								executionPhase,
								callback.kind === 'setter' || callback.kind === 'getter'
									? null
									: argumentValues(node.arguments, scope),
							);
						} finally {
							if (callback.kind === 'callback') stateOwners.pop();
							returnCollector = enclosingCollector;
							if (frame !== undefined) effectPolicy.exitCall(frame);
						}
						if (collector !== null && collector.shapes.length !== 0) {
							const shape = mergeShapes(collector.shapes);
							if (shape === null) callShapes.delete(node);
							else callShapes.set(node, deriveMember({ call: node, fn: invoked.node }, shape));
						}
					}
				} else if (hook === null) {
					// Deferred code can reach a state update through a local helper, and
					// any helper can write to a state value passed to it, directly or
					// through its tuple. An Effect Event body reads captured state as
					// current, so it is followed only for the state it receives.
					let callback = callableValue(callee, scope);
					const effectEvent = callback?.kind === 'effect-event';
					if (effectEvent) callback = callback.callback;
					if (
						callback?.kind === 'callback' ||
						callback?.kind === 'callback-choice' ||
						callback?.kind === 'imported-callback'
					) {
						const args = argumentValues(node.arguments, scope);
						if (
							(executionPhase === 'deferred' && !effectEvent) ||
							args?.some(
								(value) =>
									value?.kind === 'snapshot' ||
									value?.kind === 'state-tuple' ||
									(effectEvent && value?.kind === 'derived-state'),
							)
						) {
							if (effectEvent) visitEffectEventCallback(callback, callee, executionPhase, args);
							else visitSynchronousCall(callback, callee, executionPhase, args);
						}
					}
				}
				return;
			}
			case 'NewExpression': {
				const callee = unwrap(node.callee);
				const binding = callee?.type === 'Identifier' ? resolve(scope, callee.name) : null;
				const inlineConstructor =
					(callee?.type === 'FunctionExpression' || callee?.type === 'FunctionDeclaration') &&
					callee.async !== true &&
					callee.generator !== true;
				if (!FUNCTION_TYPES.has(callee?.type)) visit(node.callee, scope, phase);
				const executor =
					callee?.type === 'Identifier' && callee.name === 'Promise' && binding === null
						? node.arguments?.[0]
						: null;
				const executionPhase = visitExpressionList(
					node.arguments,
					scope,
					phaseAfter(node.callee, phase),
					executor,
				);
				if (executor && phase === 'render') {
					visitCallbackArgument(executor, scope, executionPhase, EXECUTOR_ARGUMENTS);
				}
				if (
					executionPhase === 'render' &&
					currentFunctionChecksImpureCalls &&
					node.arguments?.length === 0 &&
					unshadowedGlobal(callee, scope, 'Date')
				) {
					reportImpureCall(callee);
				}
				if (executionPhase === 'render' && currentFunctionChecksImpureCalls) {
					renderPolicy.construct(node, scope, !insidePureCallback);
				}
				if (currentEffect !== null && executionPhase === 'effect') {
					effectPolicy.construct(currentEffect, node);
				} else if (executionPhase === 'event' && currentEffect?.iteration) {
					effectPolicy.construct(currentEffect.iteration, node);
				}
				if (inlineConstructor) {
					visitCallback(callee, scope, executionPhase, argumentValues(node.arguments, scope));
				} else if (
					(executionPhase === 'render' || executionPhase === 'effect' || currentEffect !== null) &&
					binding?.kind === 'callback' &&
					(binding.node.type === 'FunctionExpression' ||
						binding.node.type === 'FunctionDeclaration') &&
					binding.node.async !== true &&
					binding.node.generator !== true
				) {
					visitCallback(
						binding.node,
						binding.scope,
						executionPhase,
						argumentValues(node.arguments, scope),
					);
				}
				return;
			}
			case 'TaggedTemplateExpression': {
				const tag = unwrap(node.tag);
				if (!FUNCTION_TYPES.has(tag?.type)) visit(node.tag, scope, phase);
				const tagPhase = phaseAfter(node.tag, phase, true);
				visit(node.quasi, scope, tagPhase);
				const executionPhase = phaseAfter(node.quasi, tagPhase);
				if (
					executionPhase === 'render' ||
					executionPhase === 'effect' ||
					currentEffect !== null ||
					FUNCTION_TYPES.has(tag?.type)
				) {
					const substitutions = argumentValues(node.quasi?.expressions, scope);
					visitCallbackArgument(
						tag,
						scope,
						executionPhase,
						substitutions === null
							? null
							: [
									{ kind: 'constant', value: TRUTHY_VALUE, primitive: UNKNOWN_PRIMITIVE },
									...substitutions,
								],
					);
				}
				return;
			}
			case 'AssignmentExpression': {
				if (node.left?.type === 'ArrayPattern' || node.left?.type === 'ObjectPattern') {
					visit(node.right, scope, phase);
					const assignPhase = phaseAfter(node.right, phase);
					visitPatternExpressions(
						node.left,
						scope,
						assignPhase,
						node.left.type === 'ObjectPattern' && isRefObject(node.right, scope),
						node.left.type === 'ObjectPattern' ? ambientReference(node.right, scope) : null,
					);
					if (assignPhase === 'render') reportModulePatternWrite(node.left, scope);
					else reportLocalPatternReassignment(node.left, scope, assignPhase);
					return;
				}
				visit(node.left, scope, phase, false);
				const rightPhase = phaseAfter(node.left, phase, true);
				if (
					node.operator !== '=' &&
					rightPhase === 'render' &&
					currentFunctionChecksImpureCalls &&
					(isAmbientMemberRead(node.left, scope) ||
						(unwrap(node.left)?.type === 'Identifier' &&
							ambientReference(node.left, scope)?.kind === 'ambient'))
				) {
					reportAmbientRead(unwrap(node.left));
				}
				visit(node.right, scope, rightPhase);
				const executionPhase = phaseAfter(node.right, rightPhase);
				if (executionPhase === 'render' && currentRef(node.left, scope)) reportRef(node.left);
				reportSnapshotWrite(node.left, scope, executionPhase);
				if (executionPhase === 'render') reportRetainedRowMutation(node.left, scope);
				// Compound and logical assignments read the old value before the
				// right side, even when an await defers the eventual write.
				if (
					node.operator !== '=' &&
					rightPhase === 'render' &&
					currentFunctionChecksRenderReads &&
					(executionPhase !== 'render' || !currentRef(node.left, scope)) &&
					readCurrentRef(node.left, scope)
				) {
					reportRefRead(node.left);
				}
				if (
					node.operator !== '=' &&
					phase === 'render' &&
					currentFunctionChecksRenderReads &&
					unwrap(node.left)?.type === 'Identifier' &&
					mutableModuleRead(unwrap(node.left).name, scope)
				) {
					reportModuleStateRead(unwrap(node.left));
				}
				if (executionPhase === 'render') reportModuleTargetWrite(node.left, scope);
				else reportLocalTargetReassignment(node.left, scope, executionPhase);
				checkDerivedDomWrite(node.left, node.left, null, scope, executionPhase);
				if (node.operator !== '=') reportHiddenUpdateRead(node.left, scope, phase);
				if (currentEffect !== null && executionPhase === 'effect') {
					effectPolicy.assign(currentEffect, node);
				}
				return;
			}
			case 'UpdateExpression': {
				if (
					phaseAfter(node.argument, phase) === 'render' &&
					currentFunctionChecksImpureCalls &&
					(isAmbientMemberRead(node.argument, scope) ||
						(unwrap(node.argument)?.type === 'Identifier' &&
							ambientReference(node.argument, scope)?.kind === 'ambient'))
				) {
					reportAmbientRead(unwrap(node.argument));
				}
				if (
					phase === 'render' &&
					currentFunctionChecksRenderReads &&
					unwrap(node.argument)?.type === 'Identifier' &&
					mutableModuleRead(unwrap(node.argument).name, scope)
				) {
					reportModuleStateRead(unwrap(node.argument));
				}
				if (phase === 'render' && currentRef(node.argument, scope)) reportRef(node.argument);
				reportHiddenUpdateRead(node.argument, scope, phase);
				visit(node.argument, scope, phase, false);
				const writePhase = phaseAfter(node.argument, phase, true);
				reportSnapshotWrite(node.argument, scope, writePhase);
				if (writePhase === 'render') {
					reportRetainedRowMutation(node.argument, scope);
					reportModuleTargetWrite(node.argument, scope);
				} else {
					reportLocalTargetReassignment(node.argument, scope, writePhase);
				}
				checkDerivedDomWrite(node.argument, node.argument, null, scope, writePhase);
				return;
			}
			case 'UnaryExpression':
				visit(node.argument, scope, phase, node.operator !== 'delete');
				if (node.operator === 'delete') {
					const writePhase = phaseAfter(node.argument, phase, true);
					reportSnapshotWrite(node.argument, scope, writePhase);
					if (writePhase === 'render') {
						reportRetainedRowMutation(node.argument, scope);
						reportModuleTargetWrite(node.argument, scope);
					}
				}
				return;
			case 'CatchClause': {
				const catchScope = createScope(scope, 'block', [], node.param ? [node.param] : []);
				visit(node.body, catchScope, phase);
				return;
			}
			case 'ForStatement': {
				const loop = createScope(scope, 'block');
				if (node.init?.type === 'VariableDeclaration') {
					const target = declarationScope(loop, node.init.kind);
					const binding = { kind: 'other' };
					const mutable =
						(node.init.kind === 'let' || node.init.kind === 'var') && node.init.declare !== true;
					if (mutable && target.mutableNames === undefined) target.mutableNames = new Map();
					for (const declaration of node.init.declarations ?? []) {
						addPatternNames(declaration.id, target.bindings, binding, node.init.kind !== 'var');
						if (mutable) addPatternNames(declaration.id, target.mutableNames, true);
					}
				}
				let executionPhase = phase;
				visit(node.init, loop, executionPhase);
				if (
					currentFunctionIsAsync &&
					executionPhase !== 'deferred' &&
					(node.init?.type === 'VariableDeclaration'
						? statementAlwaysAwaits(node.init)
						: alwaysAwaits(node.init))
				) {
					executionPhase = 'deferred';
				}
				visit(node.test, loop, executionPhase);
				if (currentFunctionIsAsync && executionPhase !== 'deferred' && alwaysAwaits(node.test)) {
					executionPhase = 'deferred';
				}
				const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
				// A test that always yields runs right before every iteration.
				if (before !== undefined && !alwaysAwaits(node.test)) {
					effectPolicy.enterLoopBody(node);
				}
				const forTarget = enterJumpTarget(true, before, node);
				visit(node.body, loop, executionPhase);
				visit(node.update, loop, executionPhase);
				// The body may not run.
				if (before !== undefined) {
					effectPolicy.restoreFlow(
						// A test that always awaits runs again before every normal exit.
						alwaysAwaits(node.test)
							? exitJumpTarget(forTarget, before)
							: exitJumpTarget(
									forTarget,
									effectPolicy.joinLoop(forTarget, node),
									!alwaysAwaits(node.update),
								),
					);
				}
				return;
			}
			case 'JSXForExpression': {
				visit(node.right, scope, phase);
				const executionPhase =
					currentFunctionIsAsync &&
					phase !== 'deferred' &&
					(alwaysAwaits(node.right) || node.await === true)
						? 'deferred'
						: phase;
				const row = createScope(scope, 'retained-row');
				if (node.left?.type === 'VariableDeclaration') {
					for (const declaration of node.left.declarations ?? []) {
						addPatternNames(declaration.id, row.bindings, OTHER_BINDING);
					}
				}
				addPatternNames(node.index, row.bindings, { kind: 'other', strongIndex: true });
				// The header declares the item without an initializer, so visiting it as a
				// declaration would bind the item to `undefined`.
				for (const declaration of node.left?.declarations ?? [])
					visitPatternExpressions(declaration.id, row, executionPhase);
				const enclosingRetainedRowScope = currentRetainedRowScope;
				currentRetainedRowScope = row;
				try {
					templatePolicy.enterKey(node.key, row);
					try {
						visit(node.key, row, executionPhase);
					} finally {
						templatePolicy.exitKey();
					}
					// `key` on the body's first element is the same row key, spelled the
					// React way, and follows the same identity rules as the header.
					const rootKey = node.body?.body
						?.find((statement) => statement.type === 'JSXElement')
						?.openingElement.attributes.find(
							(attribute) => attribute.type === 'JSXAttribute' && attribute.name?.name === 'key',
						)?.value;
					if (rootKey?.type === 'JSXExpressionContainer') {
						templatePolicy.enterKey(rootKey.expression, row);
						templatePolicy.exitKey();
					}
					visit(node.body, row, executionPhase);
				} finally {
					currentRetainedRowScope = enclosingRetainedRowScope;
				}
				visit(node.empty, scope, executionPhase);
				return;
			}
			case 'ForInStatement':
			case 'ForOfStatement': {
				const loop = createScope(scope, 'block');
				if (node.left?.type === 'VariableDeclaration') {
					const target = declarationScope(loop, node.left.kind);
					const binding = { kind: 'other' };
					const mutable =
						(node.left.kind === 'let' || node.left.kind === 'var') && node.left.declare !== true;
					if (mutable && target.mutableNames === undefined) target.mutableNames = new Map();
					for (const declaration of node.left.declarations ?? []) {
						addPatternNames(declaration.id, target.bindings, binding);
						if (mutable) addPatternNames(declaration.id, target.mutableNames, true);
					}
				}
				visit(node.right, loop, phase);
				const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
				// Each async iteration resumes from the iterator; others may follow a
				// yield from the previous iteration.
				if (currentEffect !== null && node.type === 'ForOfStatement' && node.await === true) {
					effectPolicy.continuation(node.right);
				} else if (before !== undefined) {
					effectPolicy.enterLoopBody(node);
				}
				const executionPhase =
					currentFunctionIsAsync &&
					phase !== 'deferred' &&
					(alwaysAwaits(node.right) || (node.type === 'ForOfStatement' && node.await === true))
						? 'deferred'
						: phase;
				if (node.left?.type === 'ArrayPattern' || node.left?.type === 'ObjectPattern') {
					visitPatternExpressions(node.left, loop, executionPhase);
					if (executionPhase === 'render') reportModulePatternWrite(node.left, loop);
					else reportLocalPatternReassignment(node.left, loop, executionPhase);
				} else if (node.left?.type === 'VariableDeclaration') {
					for (const declaration of node.left.declarations)
						visitPatternExpressions(declaration.id, loop, executionPhase);
				} else {
					visit(node.left, loop, executionPhase, false);
					if (executionPhase === 'render') reportModuleTargetWrite(node.left, loop);
					else reportLocalTargetReassignment(node.left, loop, executionPhase);
				}
				const iterationTarget = enterJumpTarget(true, before, node);
				visit(node.body, loop, executionPhase);
				if (before !== undefined) {
					// An async loop ends on an iterator yield; another may not run its body.
					if (node.type === 'ForOfStatement' && node.await === true) {
						effectPolicy.continuation(node.right);
					} else {
						effectPolicy.restoreFlow(effectPolicy.joinLoop(iterationTarget, node));
					}
					effectPolicy.restoreFlow(
						exitJumpTarget(
							iterationTarget,
							effectPolicy.saveFlow(),
							!(node.type === 'ForOfStatement' && node.await === true),
						),
					);
				}
				return;
			}
			case 'WhileStatement': {
				visit(node.test, scope, phase);
				const executionPhase =
					currentFunctionIsAsync && phase !== 'deferred' && alwaysAwaits(node.test)
						? 'deferred'
						: phase;
				const before = currentEffect === null ? undefined : effectPolicy.saveFlow();
				if (before !== undefined && !alwaysAwaits(node.test)) effectPolicy.enterLoopBody(node);
				const whileTarget = enterJumpTarget(true, before, node);
				visit(node.body, scope, executionPhase);
				if (before !== undefined) {
					effectPolicy.restoreFlow(
						// A test that always awaits runs again before every normal exit.
						alwaysAwaits(node.test)
							? exitJumpTarget(whileTarget, before)
							: exitJumpTarget(whileTarget, effectPolicy.joinLoop(whileTarget, node), true),
					);
				}
				return;
			}
			case 'DoWhileStatement': {
				if (currentEffect !== null) effectPolicy.enterLoopBody(node);
				const doTarget = enterJumpTarget(true, currentEffect && effectPolicy.saveFlow(), node);
				visit(node.body, scope, phase);
				const executionPhase =
					currentFunctionIsAsync &&
					phase !== 'deferred' &&
					statementAlwaysAwaits(node.body) &&
					(doWhileSynchronousControl(node.body) & 2) === 0
						? 'deferred'
						: phase;
				visit(node.test, scope, executionPhase);
				if (doTarget !== null) {
					effectPolicy.restoreFlow(
						exitJumpTarget(doTarget, effectPolicy.saveFlow(), !alwaysAwaits(node.test)),
					);
				}
				return;
			}
		}

		for (const key in node) {
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) visit(node[key], scope, phase);
		}
	}

	for (const statement of ast.body ?? []) visit(statement, moduleScope, 'module');
	if (options.exportedCalls === true) return { checkExportedCall };
	const escapeQueue = [...escapedLocalCallbacks];
	for (let i = 0; i < escapeQueue.length; i++) {
		const edges = localHelperCallEdges.get(escapeQueue[i]);
		if (!edges) continue;
		for (const calleeFn of edges) {
			if (!escapedLocalCallbacks.has(calleeFn)) {
				escapedLocalCallbacks.add(calleeFn);
				escapeQueue.push(calleeFn);
			}
		}
	}
	for (const entry of pendingLocalReassignments) {
		if (entry.fn === null || escapedLocalCallbacks.has(entry.fn)) {
			reportLocalReassignment(entry.node);
		}
	}
	/** What `visitBody` reaches when an importer's code runs it. */
	function exportedFindingsOf(codes, visitBody) {
		const outer = { exportedFindings, exportedCodes, exportedEffects, currentEffect };
		const found = (exportedFindings = []);
		exportedCodes = codes;
		exportedEffects = false;
		currentEffect = null;
		try {
			preservingCaller(visitBody);
		} finally {
			({ exportedFindings, exportedCodes, exportedEffects, currentEffect } = outer);
		}
		return found;
	}

	/** Runs `visitBody`, which another module asked for, as a call of its own. */
	function preservingCaller(visitBody) {
		const outer = {
			effectOwnsWrites,
			insidePureCallback,
			insideDerivedCallback,
			returnCollector,
			currentFunctionChecksImpureCalls,
			currentFunctionChecksRenderReads,
		};
		returnCollector = null;
		insidePureCallback = insideDerivedCallback = false;
		currentFunctionChecksImpureCalls = currentFunctionChecksRenderReads = true;
		try {
			visitBody();
		} finally {
			({
				effectOwnsWrites,
				insidePureCallback,
				insideDerivedCallback,
				returnCollector,
				currentFunctionChecksImpureCalls,
				currentFunctionChecksRenderReads,
			} = outer);
		}
	}

	/**
	 * What calling the export `name` reaches and returns, for the module that
	 * imports it: during render, or in `context`. The body is visited as a
	 * same-module helper's is, with what the call proves about its arguments.
	 *
	 * @type {ExportedCall}
	 */
	function checkExportedCall(name, args, context) {
		const value = exportedValue(name);
		const callback = callableValue(value, moduleScope);
		if (context?.dropped !== undefined)
			return { found: leaksOf(callback, args, context), returned: null };
		const passes = (...kinds) => args?.some((value) => kinds.includes(value?.kind)) === true;
		const codes = new Set(CALLED_CODES);
		// A state value or prop is the importer's, so what a call does to it is too.
		if (passes('snapshot', 'state-tuple')) codes.add(STRONG_RENDER_SNAPSHOT_MUTATION);
		if (passes('state-tuple')) codes.add(STRONG_RENDER_STATE_GETTER_CALL);
		if (passes('prop')) codes.add(STRONG_RENDER_PROP_MUTATION);
		if (context) {
			const { phase, caller } = context;
			const found = exportedFindingsOf(phase === 'render' ? codes : RETURNED_CODES, () => {
				exportedEffects = passes('function', 'state-tuple');
				runFor(caller, callback, null, phase, args);
			});
			return { found, returned: null };
		}
		const shapes = [];
		const found = exportedFindingsOf(codes, () => {
			exportedEffects = passes('function', 'state-tuple');
			if (callback?.kind === 'callback' && callback.node.async !== true)
				returnCollector = { fn: callback.node, shapes };
			visitCallable(callback, value, 'render', args && args.map(exportedParameter));
		});
		return { found, returned: mergeShapes(shapes), run: runReturned, stateHook };
	}

	/** @param {ExportedArgument} argument */
	function exportedParameter(argument) {
		switch (argument?.kind) {
			case undefined:
				return argument === null ? OTHER_BINDING : { kind: 'constant', ...argument };
			case 'function':
				return {
					kind: 'imported-callback',
					value: argument.value,
					updates: argument.updates,
					module: argument,
				};
			case 'state-tuple':
				return {
					kind: 'state-tuple',
					snapshot: passedSnapshot(argument),
					setter: exportedParameter(argument.setter),
					getter: STATE_GETTER_BINDING,
					passed: argument.tuple,
				};
			case 'prop':
				return HELPER_PROP_BINDING;
			default:
				return argument;
		}
	}

	/** What a function this module returned reaches where an importer runs it. */
	function runReturned(callback, phase, args, caller) {
		if (caller.dropped !== undefined) return leaksOf(callback, args, caller);
		return exportedFindingsOf(RETURNED_CODES, () => runFor(caller, callback, null, phase, args));
	}

	/**
	 * Runs a function for another module. `caller` is that module's state there,
	 * with `ref` null outside effects, and `setup` when it is the whole effect.
	 */
	function runFor({ ref, setup, ...caller }, callback, origin, phase, args) {
		({
			effectOwnsWrites,
			insidePureCallback,
			insideDerivedCallback,
			currentFunctionChecksImpureCalls,
			currentFunctionChecksRenderReads,
		} = caller);
		// The other module's guards, which this one cannot see, may cover an update
		// after its await.
		if (phase === 'deferred') effectOwnsWrites = false;
		const parameters = args && args.map(exportedParameter);
		if (ref === null || currentEffect !== null)
			return visitCallable(callback, origin, phase, parameters);
		// What a call inside the effect returns is a cleanup only if the effect returns it.
		runSetup({ callback, ref, dropsReturn: !setup }, origin, phase, parameters, setup && !ref);
	}

	/** Visits `callback` in an effect of another module, which `finish` completes. */
	function runSetup(effect, origin, phase, parameters, finish) {
		const record = {
			...effect,
			caller: currentFunction,
			reads: new Set(),
			writes: new Set(),
			snapshot: false,
		};
		const enclosingEffect = currentEffect;
		const enclosingPolicy = effectPolicy.enterEffect(record);
		currentEffect = record;
		try {
			visitCallable(effect.callback, origin, phase, parameters);
		} finally {
			currentEffect = enclosingEffect;
			effectPolicy.exitEffect(enclosingPolicy);
		}
		if (finish) finishEffect(record);
		return record;
	}

	/**
	 * The resources an effect that calls `callback` leaves acquired. Unless the
	 * effect has `dropped` it, a value the call returns may release them, and when
	 * that value `cleans` up the effect, it is checked as a cleanup.
	 */
	function leaksOf(callback, args, { dropped, cleans }) {
		if (callback?.kind !== 'callback')
			return cleanupFunctions(callback, []).flatMap((choice) =>
				leaksOf(choice, args, { dropped, cleans }),
			);
		let released = false;
		const found = exportedFindingsOf(cleans ? CLEANUP_CODES : LEAK_CODES, () => {
			const parameters = args && args.map(exportedParameter);
			const effect = { callback, ref: false, dropsReturn: dropped };
			const record = runSetup(effect, null, 'effect', parameters, true);
			released = !dropped && (callback.node.async === true || record.returnsValue === true);
		});
		return released ? found.filter(({ code }) => code !== STRONG_EFFECT_RESOURCE_LEAK) : found;
	}

	/** What a setter passes its updater function, or undefined when it takes none. */
	function updatedValue(setter) {
		if (setter.updates !== undefined || !statePolicy.takesUpdater(setter)) return setter.updates;
		return stateTuples.get(rootState(setter.state))?.snapshot ?? OTHER_BINDING;
	}

	/** The expression or declaration this module exports as `name`. */
	function exportedValue(name) {
		for (const statement of ast.body ?? []) {
			if (statement.type === 'ExportDefaultDeclaration' && name === 'default')
				return statement.declaration;
			for (const specifier of statement.specifiers ?? []) {
				if (
					statement.type === 'ExportNamedDeclaration' &&
					(specifier.exported.name ?? specifier.exported.value) === name
				)
					return specifier.local;
			}
		}
		return b.id(name);
	}

	let initialValueImports;
	function initialValueSuggestion({ decl, call, scope }) {
		if (!options.rendererRegionResolver(call)) return [];
		const id = decl.id.elements[0];
		if (
			source.slice(decl.id.start, id.start).trim() !== '[' ||
			source.slice(id.end, decl.id.end).trim() !== ']'
		)
			return [];
		const existing = resolve(scope, 'useInitialValue');
		if (existing && existing.octaneImport !== 'useInitialValue') return [];
		initialValueImports ??= hookImportEditor(ast, source, 'useInitialValue', ['useState']);
		const imports = initialValueImports([call], existing, true);
		if (imports === false) return [];
		// Keep compact declarations separated from their unwrapped binding.
		const separator = /[a-z]/.test(source.charAt(decl.id.start - 1)) ? ' ' : '';
		const bindingText = separator + source.slice(id.start, id.end);
		return [
			{
				hook: 'useInitialValue',
				message: 'Retain the initial render value.',
				edits: [
					...imports,
					{ start: decl.id.start, end: decl.id.end, text: bindingText },
					{ start: call.callee.start, end: call.callee.end, text: 'useInitialValue' },
				],
			},
		];
	}
	analyzeStrongStateUsage(ast, strongHookAnalysis, (code, node, message, initializer, capture) => {
		// Report the discarded setter instead of suggesting a lazy state initializer
		// for an eager prop capture that would still have no way to update.
		if (initializer !== undefined) unlinkedPropInitializers.delete(initializer);
		report(code, node, message, capture ? initialValueSuggestion(capture) : []);
	});
	for (const initial of unlinkedPropInitializers) {
		report(
			STRONG_UNLINKED_PROP_STATE,
			initial,
			`Strong mode requires explicit intent for prop-derived state. Use useLinkedState(value, () => value) to follow the prop. ${LINKED_STATE_EXAMPLE} Use a lazy useState initializer (or useReducer third initializer) to capture only the initial value.`,
		);
	}
	// Match state identity, not its local spelling. The graph is local to one
	// analyzed module and compares only distinct effects in the same render root.
	const effectWriters = new Map();
	for (const effect of effectRecords) {
		for (const state of effect.writes) {
			let writers = effectWriters.get(state);
			if (writers === undefined) effectWriters.set(state, (writers = []));
			writers.push(effect);
		}
	}
	for (const effect of effectRecords) {
		if (
			[...effect.reads].some((state) =>
				effectWriters
					.get(state)
					?.some((writer) => writer.node !== effect.node && writer.owner === effect.owner),
			)
		) {
			report(
				STRONG_EFFECT_CHAIN,
				effect.node,
				'Strong mode does not allow an effect to depend on state written by another effect in the same component. Derive the value during render, use useLinkedState, or keep the external synchronization in one effect.',
			);
		}
	}
	if (hasNestedCodeBlock) {
		diagnostics.push(...strongLocalityDiagnostics(ast, source, filename, isReassigned, hookNames));
	}
	templatePolicy.checkRendererScope(
		strongHookAnalysis.analysis.functions,
		renderRoots,
		hookNamedRoots,
	);
	templatePolicy.finish();
	const stateDiagnostic = (code, node, message) => diagnostic(code, filename, node, message);
	diagnostics.push(
		...analyzeStrongReact(ast, source, filename, options, strongHookAnalysis, stateDiagnostic),
	);
	diagnostics.push(...analyzeStrongExternalStore(ast, strongHookAnalysis, stateDiagnostic));
	for (const policy of analyzeStrongHookPolicies(ast, options)) {
		diagnostics.push({
			...diagnostic(policy.code, filename, policy.node, policy.message),
			severity: policy.severity,
		});
	}
	diagnostics.push(...analyzeStrongHTML(ast, source, filename, options));
	diagnostics.push(...analyzeStrongDOM(ast, source, filename, options));
	const nativeChangeAnalysis = analyzeNativeChangeDiagnostics(ast, source, filename, {
		...options,
		strong: true,
	});
	diagnostics.push(...nativeChangeAnalysis.diagnostics);
	// Only a development DOM client times calls, so only it reads the notes.
	const workerNotes =
		options.dev === true &&
		options.mode !== 'server' &&
		(options.renderer?.target ?? 'dom') === 'dom'
			? analyzeStrongWorkerNotes({
					ast,
					analysis: strongHookAnalysis.analysis,
					callNames: strongHookAnalysis.callNames,
				})
			: null;
	return {
		enabled,
		diagnostics,
		nativeChangeAnalysis,
		strongHookAnalysis: emittedHookAnalysis,
		workerNotes,
	};
}

/**
 * The "Move to module worker" action (#3479) at `offset` of a Strong module,
 * or null for any other module.
 *
 * @param {any} ast
 * @param {string} source
 * @param {number} offset
 * @param {{ strong?: boolean, name?: string, builtinHookImports?: readonly unknown[] }} [options]
 */
export function moveStrongToWorker(ast, source, offset, options = {}) {
	if (options.strong !== true && !(source.includes('use strong') && declaresStrongMode(ast)))
		return null;
	const { analysis, callNames } = options.builtinHookImports?.length
		? analyzeStrongHookBindings(ast, options, options.builtinHookImports)
		: analyzeStrongHookBindings(ast, options);
	return moveToWorker({ ast, source, analysis, callNames, offset, name: options.name });
}

/**
 * A build error is the documentation an author reads first, so a Strong code
 * names the page that explains it and shows the replacement.
 *
 * @param {string} code
 * @param {string} message
 */
export function withStrongDocs(code, message) {
	return code.startsWith('OCTANE_STRONG_') ? `${message} See ${strongDocsUrl(code)}` : message;
}

/** Throw the first Strong-mode violation using the original authored location. */
export function assertStrongMode(ast, source, filename, options) {
	if (options?.strong !== true && !source.includes('use strong')) return;
	const result = analyzeStrongMode(ast, source, filename, options);
	const violation = result.diagnostics.find((item) => item.severity === 'error');
	if (violation === undefined) return result;
	const { code, message } = violation;
	const { line, column } = violation.start;
	const error = new SyntaxError(
		`${filename ?? '<anonymous>'}:${line}:${column + 1}: [${code}] ${withStrongDocs(code, message)}`,
	);
	error.code = code;
	error.filename = filename;
	error.loc = { line, column };
	error.pos = violation.start.offset;
	error.end = violation.end.offset;
	throw error;
}

/**
 * What a render call reaches in another module: the code and message of the
 * finding, and the source and location of the expression it is about.
 *
 * @typedef {{ code: string, message: string, source: string, location: string }} ReachedFinding
 *
 * What such a call reaches, and the shape it returns, or null when unknown. Only
 * the module that answered can `run` a function in that shape, or name the hook
 * that owns a state in it.
 *
 * @typedef {{
 *   found: ReachedFinding[],
 *   returned: any,
 *   run?: (callback: any, phase: string, args: any[] | null, caller: any) => ReachedFinding[],
 *   stateHook?: (state: any) => string | null,
 * }} ReachedCall
 *
 * What a caller proves about one argument, or `null` for nothing: a constant, a
 * state value or tuple, a prop, a ref, or a function, which `run` runs in the
 * caller's module.
 *
 * @typedef {{
 *   kind?: 'snapshot' | 'state-tuple' | 'prop' | 'ref' | 'function',
 *   value?: number,
 *   primitive?: unknown,
 *   array?: boolean,
 *   shape?: any,
 *   updates?: any,
 *   run?: ReachedCall['run'],
 *   setter?: ExportedArgument,
 *   tuple?: any,
 * } | null} ExportedArgument
 *
 * Where a call outside a checked render runs, or whether its effect `dropped`
 * the result, or `cleans` up with it, when it asks which resources the call
 * leaves acquired.
 *
 * @typedef {{ phase: string, caller: any, dropped?: undefined } | { dropped: boolean, cleans: boolean }} CallContext
 * @typedef {(name: string, args: ExportedArgument[] | null, context?: CallContext | null) => ReachedCall} ExportedCall
 * @typedef {(request: string, imported: string, args: ExportedArgument[] | null, context?: CallContext | null) => ReachedCall} ImportedCall
 */
