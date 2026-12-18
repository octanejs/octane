// Lightweight, surgical hook-slotting for plain `.ts`/`.js` modules.
//
// A custom hook can live in a plain module, and its base octane hooks still
// need per-call-site slots. The default path preserves arbitrary TypeScript
// byte-for-byte. Production bundlers may additionally select the separate
// whole-AST memo path, which preserves TypeScript and supplies a source map.
//
// This pass parses the module (for byte offsets), slots Octane base hooks and
// gives imported and module-declared custom hooks their own withSlot boundary.
// Imported aliases can point directly at a base hook, and one local hook can be
// called twice by another, so the enclosing component's boundary alone cannot
// distinguish their call sites. Helpers without a hook name retain their
// authored call; explicitly manual modules opt out of all injected slots. In
// production it reserves a collision-free runtime range because these arbitrary
// helpers can execute in a Scope alongside code from any other source module.

import { parseModule, builders as b } from '@tsrx/core';
import { parseModule as parseFallbackModule } from '#octane/compiler-parser';
import {
	findRootFactoryImports,
	findDefaultOptionsRootCalls,
	proveVoidRoots,
} from './void-roots.js';
import { findSpecializedElementCalls } from './element-capabilities.js';
import { HOOK_NAMES, collectDepPaths, collectNestedBindingNames, hookSlotHash } from './compile.js';
import { createLexicalAnalysis } from './compile-universal.js';
import {
	INITIAL_VALUE_HOOKS,
	NATIVE_SIGNAL_HOOK_NAMES,
	SERVER_UNCALLED_ARGUMENT,
	SPREAD_PATH_SLOT_HOOKS,
} from './hook-names.js';
import {
	METHOD_DEP_IMPORT,
	annotateHookCalls,
	analyzeStrongMemoCandidates,
	methodDepFlags,
} from './hook-deps.js';
import { inlinePlainHookMemos } from './plain-hook-memo.js';
import {
	CLIENT_PUBLIC_RUNTIME_EXPORTS,
	SERVER_PUBLIC_RUNTIME_EXPORTS,
} from './public-runtime-exports.js';
import { assertStrongMode } from './strong-mode.js';
import { unsupportedStrongAutomaticMemo } from './strong-auto-memo.js';
import { assertNativeReadDiagnostics, nativeReadOptions } from './native-read-diagnostics.js';
import { nativeReadActivationIndex } from './native-read-codegen.js';
import { findManualHookProviders, manualHookWrapperParameters } from './manual-hooks.js';
import { findLeadingJsxImportSourcePragma } from './pragma.js';
import { collectProvenContextBindings, isProvenContextUse } from './context-use.js';
import { assertNoLegacyContextProviders } from './context-provider.js';
import { signalDeclarationSourceEdits, signalHookCallSite } from './signal-declarations.js';
import {
	collectPureFactoryLocals,
	hasAuthoredPureAnnotation,
	isPureFactoryCall,
	octanePureFactoryNames,
} from './pure-factories.js';
import {
	hookMethodName,
	hasHookMethods,
	assertSynchronousHookMethod,
	lowerHookMethodChain,
} from './hook-methods.js';

function importsNativeRenderer(ast) {
	return ast.body.some(
		(node) =>
			node.type === 'ImportDeclaration' &&
			node.importKind !== 'type' &&
			['octane', 'octane/server', 'octane/signals/client', 'octane/signals/server'].includes(
				node.source?.value,
			) &&
			(node.specifiers.length === 0 ||
				node.specifiers.some((specifier) => specifier.importKind !== 'type')),
	);
}

// Build a cheap import-presence gate. Precise call identity is annotated by the
// lexical scope analysis in analyzeHookDependencies below; this gate only avoids
// doing the surgical edit walk for modules that cannot contain an Octane hook.
function octaneHookLocals(ast, nativeReads = false, explicitlyOwned = false) {
	const locals = new Map();
	let importsHook = false;
	let hasOctaneImport = false;
	let importsCustomHook = false;
	for (const node of ast.body || []) {
		if (
			(node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
			node.source?.value === 'octane'
		) {
			hasOctaneImport = true;
			continue;
		}
		if (node.type !== 'ImportDeclaration') continue;
		if (node.importKind === 'type') continue;
		for (const sp of node.specifiers || []) {
			if (
				sp.importKind !== 'type' &&
				(/^use[A-Z]/.test(sp.imported?.name ?? '') || /^use[A-Z]/.test(sp.local?.name ?? ''))
			) {
				importsCustomHook = true;
			}
		}
		const native =
			nativeReads &&
			(node.source?.value === 'octane/signals/client' ||
				node.source?.value === 'octane/signals/server');
		if (node.source?.value !== 'octane' && !native) continue;
		if (!native) hasOctaneImport = true;
		for (const sp of node.specifiers || []) {
			if (sp.type === 'ImportNamespaceSpecifier' && sp.local?.name) {
				locals.set(sp.local.name, '*');
				importsHook = true;
				continue;
			}
			if (sp.type !== 'ImportSpecifier') continue;
			const imported = sp.imported?.name;
			const local = sp.local?.name;
			if (!imported || !local) continue;
			locals.set(local, imported);
			if (
				HOOK_NAMES.has(imported) ||
				imported === 'use' ||
				(native && NATIVE_SIGNAL_HOOK_NAMES.has(imported))
			)
				importsHook = true;
		}
	}
	return {
		locals,
		importsHook:
			importsHook ||
			((hasOctaneImport || explicitlyOwned) && (importsCustomHook || hasHookMethods(ast))) ||
			// A runtime signals import makes the module Octane's. Its hooks may
			// compose one another, and each call keys the instance declarations it
			// reaches, so give their calls boundaries without an `octane` import.
			(nativeReads && (importsCustomHook || declaresHook(ast))),
		hasOctaneImport,
	};
}

function declaresHook(ast) {
	return (ast.body || []).some((statement) => {
		const node =
			statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
				? statement.declaration
				: statement;
		if (node?.type === 'FunctionDeclaration') return /^use[A-Z]/.test(node.id?.name ?? '');
		return (
			node?.type === 'VariableDeclaration' &&
			node.declarations.some((declaration) => /^use[A-Z]/.test(declaration.id?.name ?? ''))
		);
	});
}

// A disposable expression or nonescaping local const root can omit return-value
// reconciliation only when every render calls an imported compiled void body.
// The adapter resolves each export's actual ABI; lexical binding identity keeps
// shadows, aliases, escaping captures and unknown future renders on the generic
// path, while a closure that only calls render/unmount stays proven. Each
// candidate is one root and lists every relative import it renders.
// An exact one-argument call can omit options independently of that return ABI.
function collectVoidRootCandidates(ast, defaultOptionsRoot = false) {
	const factories = findRootFactoryImports(ast);
	if (factories.size === 0) return [];
	const componentImports = new Map();
	for (const node of ast.body || []) {
		if (
			node.type !== 'ImportDeclaration' ||
			typeof node.source?.value !== 'string' ||
			node.importKind === 'type'
		)
			continue;
		const request = node.source.value;
		if (!request.startsWith('./') && !request.startsWith('../')) continue;
		for (const sp of node.specifiers || []) {
			if (sp.importKind === 'type' || !sp.local?.name) continue;
			if (sp.type === 'ImportDefaultSpecifier') {
				componentImports.set(sp.local.name, { request, imported: 'default' });
			} else if (sp.type === 'ImportSpecifier') {
				const imported = sp.imported?.name ?? sp.imported?.value;
				if (typeof imported === 'string')
					componentImports.set(sp.local.name, { request, imported });
			}
		}
	}
	if (componentImports.size === 0) return [];
	return proveVoidRoots(ast, {
		factories,
		defaultOptionsRoot,
		component: (name) => componentImports.get(name),
	}).map(({ callee, helper, components }) => ({
		helper,
		components,
		start: callee.start,
		end: callee.end,
	}));
}

/**
 * Return the unique component imports used by an exactly disposable root.
 * Adapters use this before transformation so resolution and module loading can
 * establish the imported export's actual compiled contract.
 */
export function findVoidRootImports(source, id) {
	let ast;
	try {
		ast = parseHookSource(source, id).ast;
	} catch {
		return [];
	}
	const unique = new Map();
	for (const { components } of collectVoidRootCandidates(ast))
		for (const { request, imported } of components)
			unique.set(`${request}\0${imported}`, { request, imported });
	return [...unique.values()];
}

function unwrapTsNode(node) {
	while (
		node &&
		(node.type === 'TSAsExpression' ||
			node.type === 'TSSatisfiesExpression' ||
			node.type === 'TSTypeAssertion' ||
			node.type === 'TSNonNullExpression' ||
			node.type === 'ParenthesizedExpression')
	) {
		node = node.expression;
	}
	return node;
}

function extractStaticLazyImportRequest(init, lazyLocals) {
	const call = unwrapTsNode(init);
	if (
		call?.type !== 'CallExpression' ||
		call.callee?.type !== 'Identifier' ||
		!lazyLocals.has(call.callee.name) ||
		call.arguments?.length !== 1
	) {
		return null;
	}
	const loader = unwrapTsNode(call.arguments[0]);
	if (
		!loader ||
		(loader.type !== 'ArrowFunctionExpression' && loader.type !== 'FunctionExpression') ||
		loader.async === true ||
		loader.generator === true ||
		(loader.params?.length ?? 0) !== 0
	) {
		return null;
	}
	let expr = null;
	if (loader.body?.type === 'BlockStatement') {
		if (
			loader.body.body?.length === 1 &&
			loader.body.body[0]?.type === 'ReturnStatement' &&
			loader.body.body[0].argument != null
		) {
			expr = unwrapTsNode(loader.body.body[0].argument);
		}
	} else {
		expr = unwrapTsNode(loader.body);
	}
	if (expr?.type !== 'ImportExpression') return null;
	const source = unwrapTsNode(expr.source);
	if (
		source?.type === 'Literal' &&
		typeof source.value === 'string' &&
		(source.value.startsWith('./') || source.value.startsWith('../'))
	) {
		return source.value;
	}
	return null;
}

// Cross-module component calls need the same definition-site proof as a
// disposable plain-JS root. Discover only bare JSX tags backed by relative
// default/named imports (or top-level `const X = lazy(() => import('./...'))`
// bindings); member/dynamic tags and package/virtual resolution stay
// conservative. The full compiler validates the local binding again before it
// consumes the proof, so a nested lexical shadow cannot change the call ABI.
function collectVoidJsxImportCandidates(ast) {
	const imports = new Map();
	const lazyLocals = new Set();
	for (const node of ast.body || []) {
		if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
		if (node.source?.value === 'octane') {
			for (const specifier of node.specifiers || []) {
				if (
					specifier.importKind !== 'type' &&
					specifier.type === 'ImportSpecifier' &&
					(specifier.imported?.name ?? specifier.imported?.value) === 'lazy' &&
					specifier.local?.name
				) {
					lazyLocals.add(specifier.local.name);
				}
			}
			continue;
		}
		if (
			typeof node.source?.value !== 'string' ||
			(!node.source.value.startsWith('./') && !node.source.value.startsWith('../'))
		)
			continue;
		for (const specifier of node.specifiers || []) {
			if (specifier.importKind === 'type' || !specifier.local?.name) continue;
			if (specifier.type === 'ImportDefaultSpecifier') {
				imports.set(specifier.local.name, {
					request: node.source.value,
					imported: 'default',
				});
			} else if (specifier.type === 'ImportSpecifier') {
				const imported = specifier.imported?.name ?? specifier.imported?.value;
				if (typeof imported === 'string') {
					imports.set(specifier.local.name, { request: node.source.value, imported });
				}
			}
		}
	}
	if (lazyLocals.size > 0) {
		for (const statement of ast.body || []) {
			const declaration =
				statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
			for (const item of declaration.declarations || []) {
				if (item.id?.type !== 'Identifier') continue;
				const request = extractStaticLazyImportRequest(item.init, lazyLocals);
				if (request !== null) {
					imports.set(item.id.name, { request, imported: 'default' });
				}
			}
		}
	}
	if (imports.size === 0) return [];

	const candidates = [];
	const seen = new WeakSet();
	const walk = (value) => {
		if (!value || typeof value !== 'object') return;
		if (Array.isArray(value)) {
			for (const child of value) walk(child);
			return;
		}
		if (seen.has(value)) return;
		seen.add(value);
		if (value.type === 'JSXElement' || value.type === 'Element') {
			const tag = value.openingElement?.name || value.id || value.name;
			if ((tag?.type === 'Identifier' || tag?.type === 'JSXIdentifier') && imports.has(tag.name)) {
				candidates.push(imports.get(tag.name));
			}
		}
		for (const key in value) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'parent') continue;
			walk(value[key]);
		}
	};
	walk(ast.body || []);
	return candidates;
}

/**
 * Return every imported component contract a production transform can use:
 * disposable plain-JS roots plus component tags in compiled JSX output.
 */
export function findVoidComponentImports(source, id) {
	let ast;
	if (source && typeof source === 'object' && source.type === 'Program') {
		ast = source;
	} else {
		try {
			ast = parseHookSource(source, id).ast;
		} catch {
			return [];
		}
	}
	const unique = new Map();
	for (const candidate of [
		...collectVoidRootCandidates(ast).flatMap((root) => root.components),
		...collectVoidJsxImportCandidates(ast),
	]) {
		const { request, imported } = candidate;
		unique.set(`${request}\0${imported}`, { request, imported });
	}
	return [...unique.values()];
}

function collectRootEdits(candidates, defaultOptionsCalls, st, isVoidComponentImport) {
	const roots = new Map(
		defaultOptionsCalls.map(({ callee, helper }) => [
			callee.start,
			{ start: callee.start, end: callee.end, helper },
		]),
	);
	if (typeof isVoidComponentImport === 'function')
		for (const candidate of candidates)
			if (
				candidate.components.every(({ request, imported }) =>
					isVoidComponentImport(request, imported),
				)
			)
				roots.set(candidate.start, candidate);
	for (const { start, end, helper } of roots.values()) {
		let local = st.voidRootNames.get(helper);
		if (local === undefined)
			st.voidRootNames.set(helper, (local = allocSlotName(st, '_$' + helper.slice(2))));
		st.edits.push({ pos: start, end, text: local });
	}
}

const STATE_GETTER_HELPERS = {
	useState: '__useStateWithGetter',
	useLinkedState: '__useLinkedStateWithGetter',
	useReducer: '__useReducerWithGetter',
};

function allocSlotName(st, preferred) {
	let name = preferred;
	while (st.usedNames.has(name)) name += '$';
	st.usedNames.add(name);
	return name;
}

function arrayPatternObservesStateGetter(pattern) {
	const elements = pattern.elements || [];
	if (elements[2] != null) return true;
	for (let i = 0; i <= 2 && i < elements.length; i++) {
		if (elements[i]?.type === 'RestElement') return true;
	}
	return false;
}

function isTransparentStateTupleWrapper(node, child) {
	return (
		(node?.type === 'TSAsExpression' ||
			node?.type === 'TSTypeAssertion' ||
			node?.type === 'TSNonNullExpression' ||
			node?.type === 'ParenthesizedExpression' ||
			node?.type === 'ChainExpression') &&
		node.expression === child
	);
}

const PARALLEL_USE_TS_WRAPPERS = new Set([
	'TSAsExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'ParenthesizedExpression',
	'ChainExpression',
]);
function isFunctionNode(node) {
	return (
		node?.type === 'FunctionDeclaration' ||
		node?.type === 'FunctionExpression' ||
		node?.type === 'ArrowFunctionExpression'
	);
}

function unwrapParallelUseValue(node) {
	while (node && PARALLEL_USE_TS_WRAPPERS.has(node.type)) node = node.expression;
	return node;
}

function collectPatternNames(pattern, into) {
	if (!pattern) return;
	switch (pattern.type) {
		case 'Identifier':
			into.add(pattern.name);
			return;
		case 'ObjectPattern':
			for (const property of pattern.properties || []) {
				collectPatternNames(
					property.type === 'RestElement' ? property.argument : property.value,
					into,
				);
			}
			return;
		case 'ArrayPattern':
			for (const element of pattern.elements || []) collectPatternNames(element, into);
			return;
		case 'AssignmentPattern':
			collectPatternNames(pattern.left, into);
			return;
		case 'RestElement':
			collectPatternNames(pattern.argument, into);
	}
}

function isTrivialParallelUseArg(node) {
	node = unwrapParallelUseValue(node);
	if (!node) return true;
	if (node.type === 'Identifier' || node.type === 'Literal') return true;
	return node.type === 'MemberExpression' && !node.computed && isTrivialParallelUseArg(node.object);
}

function isHookShapedCall(node) {
	if (typeof node?._octaneImportedHook === 'string') return true;
	const callee = unwrapParallelUseValue(node?.callee);
	if (callee?.type === 'Identifier') {
		return callee.name === 'use' || /^use[A-Z]/.test(callee.name);
	}
	return (
		callee?.type === 'MemberExpression' &&
		!callee.computed &&
		callee.property?.type === 'Identifier' &&
		(callee.property.name === 'use' || /^use[A-Z]/.test(callee.property.name))
	);
}

// A generated memo callback cannot directly contain await/yield, and replacing
// an argument that contains any hook would either overlap a slotted hook's
// surgical edit or skip that hook on memo hits. Both shapes stay on the
// ordinary serial use() path.
function canRewriteParallelUseArg(root) {
	let safe = true;
	function visit(node, nestedFunction) {
		if (!safe || !node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, nestedFunction);
			return;
		}
		if (!nestedFunction && (node.type === 'AwaitExpression' || node.type === 'YieldExpression')) {
			safe = false;
			return;
		}
		if (node.type === 'CallExpression' && isHookShapedCall(node)) {
			safe = false;
			return;
		}
		const childNested = nestedFunction || (node !== root && isFunctionNode(node));
		for (const key in node) {
			if (
				key === 'type' ||
				key === 'start' ||
				key === 'end' ||
				key === 'loc' ||
				key === 'typeAnnotation' ||
				key === 'returnType' ||
				key === 'typeParameters' ||
				key.startsWith('_octane')
			) {
				continue;
			}
			visit(node[key], childNested);
		}
	}
	visit(root, false);
	return safe;
}

// Memoized use() arguments share the full compiler's dependency policy
// (`collectDepPaths`). Dependency arrays evaluate on every render, so they may
// only perform reads the authored argument performs: reads it defers
// (callbacks, unreplayable guards, `??`/`||`/`&&` right sides) keep `root?.prop`
// for bound roots and drop ambient globals, and reads it skips after an
// optional link and one-level method calls use the guarded `__methodDep`
// probe. Each free name resolves through the argument's enclosing scopes,
// analyzed once per module.
function collectParallelUseDependencies(arg, st) {
	const lexical = (st.moduleLexical ??= createLexicalAnalysis(st.moduleAst));
	const scope = lexical.nodeScopes.get(arg);
	const roots = new Set();
	const texts = collectDepPaths(
		arg,
		null,
		scope === undefined ? null : (name) => lexical.isBound(scope, name),
		() => requireParallelHelper(st, METHOD_DEP_IMPORT),
	).map((dependency) => printParallelUseDependency(dependency, roots));
	return { texts, roots };
}

// `collectDepPaths` returns synthesized identifiers, one-level members,
// `typeof` witnesses, `__methodDep` probes, and conditionals that replay an
// authored typeof guard. Print that closed set directly; `roots` collects every
// name a dependency reads, which decides whether its use() may join a batch.
function printParallelUseDependency(node, roots) {
	node = unwrapParallelUseValue(node);
	const group = (child) => {
		const text = printParallelUseDependency(child, roots);
		const type = unwrapParallelUseValue(child).type;
		return type === 'BinaryExpression' ||
			type === 'LogicalExpression' ||
			type === 'ConditionalExpression'
			? `(${text})`
			: text;
	};
	switch (node.type) {
		case 'Identifier':
			roots.add(node.name);
			return node.name;
		case 'Literal':
			return node.raw ?? JSON.stringify(node.value);
		case 'MemberExpression':
			return `${group(node.object)}${node.optional ? '?.' : node.computed ? '' : '.'}${
				node.computed ? `[${group(node.property)}]` : node.property.name
			}`;
		case 'CallExpression':
			return `${group(node.callee)}(${node.arguments.map(group).join(', ')})`;
		case 'UnaryExpression':
			return `${node.operator}${/^[a-z]/.test(node.operator) ? ' ' : ''}${group(node.argument)}`;
		case 'BinaryExpression':
		case 'LogicalExpression':
			return `${group(node.left)} ${node.operator} ${group(node.right)}`;
		case 'ConditionalExpression':
			return `${group(node.test)} ? ${group(node.consequent)} : ${group(node.alternate)}`;
	}
	throw new Error(`Unexpected use() dependency node: ${node.type}`);
}

// A trivial argument is passed through unmemoized; only its root binding can
// order it after an earlier use() in the same batch.
function trivialParallelUseRoots(arg) {
	let node = unwrapParallelUseValue(arg);
	while (node?.type === 'MemberExpression') node = unwrapParallelUseValue(node.object);
	return new Set(node?.type === 'Identifier' ? [node.name] : []);
}

// Mark base-hook calls whose source tuple can observe index 2. The public base
// hooks stay on the physical two-item path; escaped or ambiguous tuples
// conservatively receive the getter-enabled shape.
function collectStateGetterCalls(ast) {
	const calls = new WeakSet();
	const ancestors = [];
	function walk(node) {
		if (node == null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (node.type === 'CallExpression') {
			const imported = node._octaneImportedHook;
			if (STATE_GETTER_HELPERS[imported]) {
				let child = node;
				let i = ancestors.length - 1;
				while (i >= 0 && isTransparentStateTupleWrapper(ancestors[i], child)) {
					child = ancestors[i--];
				}
				const parent = i >= 0 ? ancestors[i] : null;
				let observed = true;
				if (parent?.type === 'VariableDeclarator' && parent.init === child) {
					observed =
						parent.id.type !== 'ArrayPattern' || arrayPatternObservesStateGetter(parent.id);
				} else if (parent?.type === 'AssignmentExpression' && parent.right === child) {
					observed =
						parent.left.type !== 'ArrayPattern' || arrayPatternObservesStateGetter(parent.left);
				} else if (parent?.type === 'MemberExpression' && parent.object === child) {
					const p = parent.property;
					const index = parent.computed && p?.type === 'Literal' ? Number(p.value) : NaN;
					observed = index !== 0 && index !== 1;
				} else if (parent?.type === 'ExpressionStatement') {
					observed = false;
				}
				if (observed) calls.add(node);
			}
		}
		ancestors.push(node);
		for (const key in node) {
			if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
			walk(node[key]);
		}
		ancestors.pop();
	}
	walk(ast);
	return calls;
}

function collectStateGetterEdit(node, imported, st) {
	if (!st.getterCalls.has(node) || !STATE_GETTER_HELPERS[imported]) return;
	let helper = st.getterHelpers.get(imported);
	if (helper === undefined) {
		const base = `_$${STATE_GETTER_HELPERS[imported]}`;
		helper = base;
		let suffix = 0;
		while (st.source.includes(helper)) helper = `${base}$${++suffix}`;
		st.getterHelpers.set(imported, helper);
	}
	st.edits.push({ pos: node.callee.start, end: node.callee.end, text: helper });
}

// DFS in SOURCE ORDER, allocating a hook's slot id BEFORE descending into its args
// — identical pre-order to rewriteHookCalls, so a base hook nested as an argument
// (e.g. in a deps array) gets its own stable id. Collects insertion edits + the
// `const _h$N = Symbol.for(...)` declarations.
function hookOwner(node, name) {
	const loc = node?.loc?.start;
	return { name, line: loc?.line ?? 0, column: loc?.column ?? 0 };
}

// Mirrors compile.js: signal-aware modules, and `$` hooks that return live
// signals, give each custom-hook call a site keying the declarations it reaches.
// Either the local or the imported hook name may carry the `$`.
function customHookSignalSite(st, node, ...names) {
	return st.domRuntime &&
		(st.nativeReads || names.some((name) => typeof name === 'string' && name.endsWith('$')))
		? signalHookCallSite(st.filename, node)
		: null;
}

function allocHookSymbol(st, owner, local, imported, node, signalSite = null) {
	const id = st.nextId++;
	const sym = allocSlotName(st, `_h$${id}`);
	let symbolExpr;
	if (st.hmr) {
		const key = `octane:${st.filename}:${owner.name}.${local}#${id}`;
		symbolExpr = `Symbol.for(${JSON.stringify(key)})`;
	} else if (st.profile) {
		// The description must be UNIQUE and non-empty: the runtime composes
		// custom-hook slot paths from slot DESCRIPTIONS (resolveSlot) — a bare
		// Symbol() collapses those paths and collides state across call sites.
		// Short filename hash + index; no module path in the output (see
		// compile.js hookSlotHash for the full rationale).
		symbolExpr = `/* @__PURE__ */ Symbol(${JSON.stringify(`${st.hash}#${id}`)})`;
	} else {
		const numericExpr = id === 0 ? st.slotBaseName : `${st.slotBaseName} + ${id}`;
		symbolExpr = `/* @__PURE__ */ Symbol(${numericExpr})`;
	}
	if (st.profile) {
		const componentId = `${st.profileFilename || '<anon>'}#${owner.name}@${owner.line}:${owner.column}`;
		const loc = node.loc?.start;
		const metadata = {
			id: `${componentId}#hook:${id}`,
			componentId,
			name: local,
			kind: imported,
			file: st.profileFilename || '<anon>',
			line: loc?.line ?? 0,
			column: loc?.column ?? 0,
			index: id,
		};
		symbolExpr = `_$__profileHook(${symbolExpr}, ${JSON.stringify(metadata)})`;
	}
	if (signalSite !== null) {
		const helper = requireParallelHelper(st, 'signalHookSite');
		symbolExpr = `/* @__PURE__ */ ${helper}(${symbolExpr}, ${JSON.stringify(signalSite)})`;
	}
	st.decls.push(`const ${sym} = ${symbolExpr};`);
	return sym;
}

function parallelUseCallOfStatement(statement) {
	let call = null;
	if (
		statement?.type === 'VariableDeclaration' &&
		(statement.kind === 'const' || statement.kind === 'let') &&
		statement.declarations?.length === 1
	) {
		call = unwrapParallelUseValue(statement.declarations[0].init);
	} else if (statement?.type === 'ExpressionStatement') {
		call = unwrapParallelUseValue(statement.expression);
	}
	if (
		call?.type !== 'CallExpression' ||
		call._octaneImportedHook !== 'use' ||
		call.arguments.length === 0 ||
		call.arguments[0]?.type === 'SpreadElement'
	) {
		return null;
	}
	return call;
}

// DOM output imports compiler-only helpers from the internal entries; universal
// renderers resolve bare `octane` requests to their own runtime.
function helperRequest(st, imported) {
	if (st.environment === 'server') {
		return st.domRuntime && !SERVER_PUBLIC_RUNTIME_EXPORTS.has(imported)
			? 'octane/internal/server'
			: 'octane/server';
	}
	return st.domRuntime && !CLIENT_PUBLIC_RUNTIME_EXPORTS.has(imported)
		? 'octane/internal/client'
		: 'octane';
}

function requireParallelHelper(st, imported) {
	const request =
		imported === 'nativePuMemo' ||
		imported === 'enableNativeReadCollection' ||
		imported === 'signalHookSite' ||
		imported === 'callWithReceiver'
			? st.environment === 'server'
				? 'octane/internal/server'
				: 'octane/internal/client'
			: helperRequest(st, imported);
	const key = `${request}\0${imported}`;
	let helper = st.parallelHelpers.get(key);
	if (helper !== undefined) return helper.local;
	helper = {
		imported,
		local: allocSlotName(st, `_$${imported}`),
		request,
	};
	st.parallelHelpers.set(key, helper);
	return helper.local;
}

function emitParallelUseRun(run, owner, st) {
	if (run.uses.length === 0) return;
	if (run.uses.every((entry) => isProvenContextUse(entry.arg, st.provenContextBindings))) {
		// Leave plain source untouched when every read is a proven context.
		return;
	}
	const memoName = st.nativeReads
		? 'nativePuMemo'
		: st.environment === 'server'
			? 'puMemo'
			: 'useMemo';
	const batchName = st.environment === 'server' ? 'puBatch' : 'useBatch';
	const batchHelper = requireParallelHelper(st, batchName);
	const temps = [];
	const declarations = [];
	for (const entry of run.uses) {
		const temp = allocSlotName(st, `__pu$${st.nextPuId++}`);
		temps.push(temp);
		let creation = st.source.slice(entry.arg.start, entry.arg.end);
		if (entry.dependencies !== null) {
			const memoHelper = requireParallelHelper(st, memoName);
			const slot = allocHookSymbol(st, owner, 'use() memo', 'useMemo', entry.call);
			creation = `${memoHelper}(() => (${creation}), [${entry.dependencies.join(', ')}], ${slot})`;
		}
		declarations.push(`const ${temp} = ${creation};`);
		st.edits.push({ pos: entry.arg.start, end: entry.arg.end, text: temp });
	}
	const prefix = `${declarations.join(' ')} ${batchHelper}([${temps.join(', ')}]); `;
	st.edits.push({ pos: run.uses[0].statement.start, text: prefix });
}

function transformParallelUseStatementList(statements, owner, st) {
	let run = null;
	const flush = () => {
		if (run !== null) emitParallelUseRun(run, owner, st);
		run = null;
	};

	for (const statement of statements || []) {
		const call = parallelUseCallOfStatement(statement);
		const arg = call?.arguments[0];
		if (call !== null && canRewriteParallelUseArg(arg)) {
			const { texts: dependencies, roots } = isTrivialParallelUseArg(arg)
				? { texts: null, roots: trivialParallelUseRoots(arg) }
				: collectParallelUseDependencies(arg, st);
			if (run !== null && [...roots].some((name) => run.names.has(name))) flush();
			if (run === null) run = { uses: [], names: new Set() };
			run.uses.push({ statement, call, arg, dependencies });
			if (statement.type === 'VariableDeclaration') {
				collectPatternNames(statement.declarations[0].id, run.names);
			}
			continue;
		}

		if (
			run !== null &&
			statement?.type === 'VariableDeclaration' &&
			(statement.kind === 'const' || statement.kind === 'let')
		) {
			for (const declaration of statement.declarations || []) {
				collectPatternNames(declaration.id, run.names);
			}
			continue;
		}

		flush();
		// Conditional blocks remain within this function's one execution scope.
		// Loops and nested functions deliberately stay untouched; each nested
		// function body is discovered and processed independently below.
		if (statement?.type === 'BlockStatement') {
			transformParallelUseStatementList(statement.body, owner, st);
		} else if (statement?.type === 'IfStatement') {
			if (statement.consequent?.type === 'BlockStatement') {
				transformParallelUseStatementList(statement.consequent.body, owner, st);
			}
			if (statement.alternate?.type === 'BlockStatement') {
				transformParallelUseStatementList(statement.alternate.body, owner, st);
			} else if (statement.alternate?.type === 'IfStatement') {
				transformParallelUseStatementList([statement.alternate], owner, st);
			}
		}
	}
	flush();
}

function collectParallelUseEdits(ast, st) {
	function scan(node, owner) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) scan(child, owner);
			return;
		}
		if (
			node.type === 'VariableDeclarator' &&
			node.id?.type === 'Identifier' &&
			isFunctionNode(node.init)
		) {
			const functionOwner = hookOwner(node.id, node.id.name);
			if (node.init.body?.type === 'BlockStatement') {
				transformParallelUseStatementList(node.init.body.body, functionOwner, st);
			}
			for (const param of node.init.params || []) scan(param, functionOwner);
			scan(node.init.body, functionOwner);
			return;
		}
		if (isFunctionNode(node)) {
			const functionOwner = node.id?.type === 'Identifier' ? hookOwner(node, node.id.name) : owner;
			if (node.body?.type === 'BlockStatement') {
				transformParallelUseStatementList(node.body.body, functionOwner, st);
			}
			for (const param of node.params || []) scan(param, functionOwner);
			scan(node.body, functionOwner);
			return;
		}
		for (const key in node) {
			if (
				key === 'type' ||
				key === 'start' ||
				key === 'end' ||
				key === 'loc' ||
				key.startsWith('_octane')
			) {
				continue;
			}
			scan(node[key], owner);
		}
	}

	scan(ast.body, hookOwner(null, 'module'));
}

// Locate the call delimiter after the callee/type arguments without consuming
// comments or TypeScript syntax. Parenthesized identifier callees are valid too.
function callOpenParen(node, source) {
	let pos = node.typeArguments?.end ?? node.callee.end;
	while (pos < node.end) {
		if (/\s/.test(source[pos]) || source[pos] === ')') pos++;
		else if (source.startsWith('/*', pos)) pos = source.indexOf('*/', pos + 2) + 2;
		else if (source.startsWith('//', pos)) {
			while (pos < node.end && source[pos] !== '\n' && source[pos] !== '\r') pos++;
		} else return source[pos] === '(' ? pos : -1;
	}
	return -1;
}

// Keep this line-preserving text edit within the surgical pass. Authored leaves
// remain source slices; generated guards never pass through an AST printer.
function emitHookMethodChain(node, owner, st) {
	const deleting = node.type === 'UnaryExpression' && node.operator === 'delete';
	if ((deleting ? node.argument : node)?.type !== 'ChainExpression') return false;
	const leaves = new WeakMap();
	const visit = (leaf) => {
		if (leaf.type === 'SpreadElement') return { ...leaf, argument: visit(leaf.argument) };
		const outerEdits = st.edits;
		st.edits = [];
		let edits;
		try {
			walk(leaf, owner, st);
			edits = st.edits;
		} finally {
			st.edits = outerEdits;
		}
		let source = st.source.slice(leaf.start, leaf.end);
		for (const edit of edits.sort((a, b) => b.pos - a.pos)) {
			source =
				source.slice(0, edit.pos - leaf.start) +
				edit.text +
				source.slice((edit.end ?? edit.pos) - leaf.start);
		}
		const opaque = b.id('_source');
		leaves.set(opaque, source);
		return opaque;
	};
	const lowered = lowerHookMethodChain(
		deleting ? node.argument : node,
		{
			locals: st.locals,
			allocateName: (name) => allocSlotName(st, name),
			visit,
			requireReceiver: () => requireParallelHelper(st, 'callWithReceiver'),
			wrap: (call, origin, method) =>
				b.call(
					requireParallelHelper(st, 'withSlot'),
					b.id(
						allocHookSymbol(
							st,
							owner,
							method,
							method,
							origin,
							customHookSignalSite(st, origin, method),
						),
					),
					b.arrow([], call),
				),
		},
		deleting,
	);
	if (lowered === null) return false;
	// The lowerer produces only these guard/call shapes. Opaque authored leaves
	// are keyed by node identity, so strings and property names cannot be replaced.
	function emit(value) {
		if (leaves.has(value)) return `(${leaves.get(value)})`;
		switch (value.type) {
			case 'Identifier':
				return value.name;
			case 'PrivateIdentifier':
				return `#${value.name}`;
			case 'Super':
				return 'super';
			case 'ThisExpression':
				return 'this';
			case 'Literal':
				return JSON.stringify(value.value);
			case 'SpreadElement':
				return `...${emit(value.argument)}`;
			case 'TSNonNullExpression':
				return `(${emit(value.expression)})!`;
			case 'MemberExpression': {
				const object = value.object.type === 'Super' ? 'super' : `(${emit(value.object)})`;
				return value.computed
					? `${object}[${emit(value.property)}]`
					: `${object}.${emit(value.property)}`;
			}
			case 'CallExpression': {
				const types = value.typeArguments
					? st.source.slice(value.typeArguments.start, value.typeArguments.end)
					: '';
				return `(${emit(value.callee)})${types}(${value.arguments.map(emit).join(', ')})`;
			}
			case 'ArrowFunctionExpression':
				return `((${value.params.map(emit).join(', ')}) => ${emit(value.body)})`;
			case 'BinaryExpression':
			case 'LogicalExpression':
				return `(${emit(value.left)} ${value.operator} ${emit(value.right)})`;
			case 'ConditionalExpression':
				return `(${emit(value.test)} ? ${emit(value.consequent)} : ${emit(value.alternate)})`;
			case 'UnaryExpression':
				return `(${value.operator} ${emit(value.argument)})`;
			default:
				throw new Error(`Unexpected optional hook-chain node: ${value.type}`);
		}
	}
	let text = emit(lowered);
	const originalLines = st.source.slice(node.start, node.end).split('\n').length;
	text += '\n'.repeat(Math.max(0, originalLines - text.split('\n').length));
	st.edits.push({ pos: node.start, end: node.end, text });
	return true;
}

function strongCallSeparator(node, st) {
	// Parser expression ranges omit grouping parentheses. Append at the CALL
	// delimiter so a new slot never becomes part of an authored comma expression.
	const tail = st.source
		.slice(node.arguments.at(-1)?.end ?? node.start, node.end - 1)
		.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
		.trimEnd();
	return tail.endsWith(',') ? ' ' : ', ';
}

function emitInferredDependencies(dependencies, st) {
	return dependencies
		.map((dependency) =>
			dependency.method
				? `${requireParallelHelper(st, METHOD_DEP_IMPORT)}(${[dependency.method.root.name, JSON.stringify(dependency.method.name), ...methodDepFlags(dependency.method)].join(', ')})`
				: st.source.slice(dependency.node.start, dependency.node.end),
		)
		.join(', ');
}

// An inferred memo in a native-read module also tracks the signals it reads.
function emitNativeInferredMemo(node, st) {
	if (node._octaneNativeInferredMemo !== true) return;
	st.edits.push({
		pos: node.callee.start,
		end: node.callee.end,
		text: requireParallelHelper(st, 'nativePuMemo'),
	});
}

// A null inference runs the hook on every render.
function inferredDependencyText(inferred, st) {
	return inferred.dependencies === null
		? 'null'
		: `[${emitInferredDependencies(inferred.dependencies, st)}]`;
}

function emitStrongMemo(node, owner, st) {
	if (node.type !== 'VariableDeclarator') return;
	const memo = st.strongMemos?.get(node.start);
	if (!memo) return;
	const slot = allocHookSymbol(st, owner, node.id.name, memo.hook, node.init);
	const helper = requireParallelHelper(
		st,
		st.nativeReads && memo.hook === 'useMemo' ? 'nativePuMemo' : memo.hook,
	);
	const dependencyText = emitInferredDependencies(memo.dependencies, st);
	st.edits.push({
		pos: node.init.start,
		text: `${helper}(${memo.hook === 'useMemo' ? '() => ' : ''}(`,
	});
	st.edits.push({ pos: node.init.end, text: `), [${dependencyText}], ${slot})` });
}

// A server render never calls this function argument of an Octane hook (see
// SERVER_UNCALLED_ARGUMENT), so the server output replaces it with `void 0`.
// The replacement keeps the function's line breaks: this pass has no source
// map, so every later line must stay where it was written.
function dropServerArgument(node, st) {
	if (st.environment !== 'server' || !st.domRuntime) return;
	const fn = node.arguments[SERVER_UNCALLED_ARGUMENT[node._octaneImportedHook]];
	if (fn?.type !== 'ArrowFunctionExpression' && fn?.type !== 'FunctionExpression') return;
	const breaks = st.source.slice(fn.start, fn.end).match(/\r\n|[\n\r\u2028\u2029]/g) ?? [];
	const edit = { pos: fn.start, end: fn.end, text: `void 0${breaks.join('')}` };
	st.edits.push(edit);
	st.dropped.set(fn, edit);
}

/**
 * Drops the edits that start inside a dropped function: its replacement owns
 * that text. One at its end, such as the call's own slot, follows it.
 */
function outsideDropped(edits, dropped) {
	if (dropped.size === 0) return edits;
	const ranges = [...dropped.values()];
	return edits.filter((edit) =>
		ranges.every((range) => edit === range || edit.pos < range.pos || edit.pos >= range.end),
	);
}

function walk(node, owner, st) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const n of node) walk(n, owner, st);
		return;
	}
	if (st.dropped.has(node)) return;

	emitStrongMemo(node, owner, st);

	// A `const x = (…) => …` / `function …` gives the enclosing name used in the
	// (debug-only) slot key. For a named declaration the id is on the node; for an
	// arrow/expr assigned to a `const`, take the declarator name.
	if (
		node.type === 'VariableDeclarator' &&
		node.id?.type === 'Identifier' &&
		(node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression')
	) {
		walk(node.init, hookOwner(node.id, node.id.name), st);
		return; // the id is a binding, no hooks there
	}
	const childOwner =
		node.type === 'FunctionDeclaration' && node.id ? hookOwner(node, node.id.name) : owner;

	if (!st.manualSlots && emitHookMethodChain(node, childOwner, st)) return;

	if (node.type === 'CallExpression') {
		const method = hookMethodName(node, st.locals);
		if (!st.manualSlots && method !== null) {
			assertSynchronousHookMethod(node);
			const sym = allocHookSymbol(
				st,
				owner,
				method,
				method,
				node,
				customHookSignalSite(st, node, method),
			);
			const helper = requireParallelHelper(st, 'withSlot');
			// Keep the complete method expression inside the boundary: receivers,
			// getters, optional calls, and argument counts retain their semantics.
			st.edits.push({ pos: node.start, text: `${helper}(${sym}, () => ` });
			st.edits.push({ pos: node.end, text: ')' });
		}
		if (!st.manualSlots && node._octaneCustomHookCall) {
			const open = callOpenParen(node, st.source);
			if (open !== -1) {
				const sym = allocHookSymbol(
					st,
					owner,
					node.callee.name,
					node._octaneCustomHookCall,
					node,
					customHookSignalSite(st, node, node.callee.name, node._octaneCustomHookCall),
				);
				const helper = requireParallelHelper(st, 'withSlot');
				// The path stack supplies identity without changing the authored
				// argument list. An alias may point at a foreign hook whose omitted
				// parameter has a default, rather than at Octane's trailing-slot ABI.
				st.edits.push({ pos: node.start, text: `${helper}(${sym}, ` });
				st.edits.push({ pos: open, end: open + 1, text: node.arguments.length ? ', ' : '' });
			}
		}
		const imported =
			node._octaneImportedHook ??
			(st.nativeReads ? node._octaneHookRuntimeImportedHook : undefined);
		dropServerArgument(node, st);
		collectStateGetterEdit(node, imported, st);
		const inferred = st.inferred.get(node);
		if (st.manualSlots && inferred !== undefined) {
			// A Strong hand-slotted call keeps its authored slot arguments and
			// receives only the list its omitted or `undefined` argument stands for.
			emitNativeInferredMemo(node, st);
			const deps = inferredDependencyText(inferred, st);
			const argument = node.arguments[inferred.depsIndex];
			st.edits.push(
				inferred.replaceDependency
					? { pos: argument.start, end: argument.end, text: deps }
					: { pos: node.end - 1, text: `${strongCallSeparator(node, st)}${deps}` },
			);
		}
		if (
			!st.manualSlots &&
			imported &&
			(HOOK_NAMES.has(imported) || (st.nativeReads && NATIVE_SIGNAL_HOOK_NAMES.has(imported)))
		) {
			const local =
				node.callee?.type === 'Identifier'
					? node.callee.name
					: `${node.callee?.object?.name || 'octane'}.${imported}`;
			const sym = allocHookSymbol(st, owner, local, imported, node);
			emitNativeInferredMemo(node, st);
			if (
				SPREAD_PATH_SLOT_HOOKS.has(imported) &&
				node.arguments.some((arg) => arg.type === 'SpreadElement')
			) {
				const open = callOpenParen(node, st.source);
				if (open !== -1) {
					const helper = requireParallelHelper(st, 'withSlot');
					st.edits.push({ pos: node.start, text: `${helper}(${sym}, ` });
					st.edits.push({ pos: open, end: open + 1, text: ', ' });
				}
			} else if (inferred !== undefined) {
				// The dependency callback is already the final user argument. Insert
				// both the generated array and slot in one edit so equal-position edit
				// ordering cannot reverse them. Dependency nodes retain original source
				// offsets, preserving arbitrary TS syntax byte-for-byte. Method-call
				// dependencies are the one synthesized form: the helper call's root is
				// a bare identifier and its name a JSON string, so no arbitrary TS
				// syntax needs reprinting there either.
				const deps = inferredDependencyText(inferred, st);
				if (inferred.replaceDependency) {
					const argument = node.arguments[inferred.depsIndex];
					st.edits.push({ pos: argument.start, end: argument.end, text: deps });
					st.edits.push({ pos: node.end - 1, text: `${strongCallSeparator(node, st)}${sym}` });
				} else {
					st.edits.push({
						pos: st.strong ? node.end - 1 : node.arguments[node.arguments.length - 1].end,
						text: `${st.strong ? strongCallSeparator(node, st) : ', '}${deps}, ${sym}`,
					});
				}
			} else if (node.arguments.length === 0) {
				// State/ref initial values may themselves be Symbols, and a lazy ref's
				// factory owns the same position. Reserve it even when empty; other
				// hooks keep their ABI.
				st.edits.push({
					pos: node.end - 1,
					text: INITIAL_VALUE_HOOKS.has(imported) ? `void 0, ${sym}` : sym,
				});
			} else {
				// `useState(0)` → `useState(0, _h$N)` — insert AFTER the last arg's end so
				// trailing commas / whitespace before `)` stay valid.
				st.edits.push({
					pos: st.strong ? node.end - 1 : node.arguments[node.arguments.length - 1].end,
					text: (st.strong ? strongCallSeparator(node, st) : ', ') + sym,
				});
			}
		}
	}

	for (const k in node) {
		if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue;
		const v = node[k];
		if (v && typeof v === 'object') walk(v, childOwner, st);
	}
}

function collectManualHookEdits(ast, providers, st) {
	function visit(node) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (providers.has(node)) {
			if (node.type === 'FunctionDeclaration') {
				const helper = requireParallelHelper(st, 'invokeManualHook');
				const implementation = allocSlotName(st, `_$manual_${node.id.name}`);
				const params = manualHookWrapperParameters(node)
					.map((param) => param.name)
					.join(', ');
				st.edits.push({
					pos: node.start,
					text: `function ${node.id.name}(${params}) { return ${helper}(${implementation}, this, arguments); } `,
				});
				st.edits.push({ pos: node.id.start, end: node.id.end, text: implementation });
			} else {
				const helper = requireParallelHelper(st, 'manualHook');
				st.edits.push({ pos: node.start, text: `/* @__PURE__ */ ${helper}(` });
				st.edits.push({ pos: node.end, text: `, ${JSON.stringify(providers.get(node))})` });
			}
		}
		for (const key in node) {
			if (key === 'loc' || key === 'metadata' || key === 'parent' || key.startsWith('_octane'))
				continue;
			const value = node[key];
			if (value && typeof value === 'object') visit(value);
		}
	}
	visit(ast);
}

/**
 * Direct calls to Octane's side-effect-free factories that still need a
 * call-site `@__PURE__` (see pure-factories.js), as start → end offsets.
 * Locals shadowed anywhere below module scope are skipped wholesale, matching
 * the compiled-module pass.
 */
function collectPureFactoryCalls(ast, source, names) {
	const calls = new Map();
	const locals = collectPureFactoryLocals(ast.body, names);
	if (locals.size === 0) return calls;
	for (const name of collectNestedBindingNames(ast.body)) locals.delete(name);
	if (locals.size === 0) return calls;
	function visit(node) {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (isPureFactoryCall(node, locals) && !hasAuthoredPureAnnotation(source, node.start)) {
			calls.set(node.start, node.end);
		}
		for (const key in node) {
			if (key === 'loc' || key === 'metadata' || key === 'parent' || key.startsWith('_octane'))
				continue;
			const value = node[key];
			if (value && typeof value === 'object') visit(value);
		}
	}
	visit(ast.body);
	return calls;
}

export function parseHookSource(source, id) {
	try {
		return { ast: parseModule(source, id), canPrint: true };
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// Some binding signatures (const generics in function types) need the
		// native parser. Its object-TS dialect retains types and source offsets,
		// but drops type parentheses required by the Program printer. Keep that
		// AST on the surgical path so every authored type stays byte-for-byte.
		return {
			ast: parseFallbackModule(source, `${id.split(/[?#]/, 1)[0]}.object.ts`),
			canPrint: false,
		};
	}
}

/**
 * Inject per-call-site hook slots into Octane base and imported/aliased hook calls in a plain
 * `.ts`/`.js` module. Returns `null` (pass through unchanged) when the module
 * imports no octane base hook or calls none.
 *
 * @param {string} source raw module text
 * @param {string} id     module id (embedded in the stable Symbol.for key)
 * @param {{ environment?: 'client' | 'server', strong?: boolean, builtinHookImports?: readonly { source: string, imported: string, hook: string }[], hmr?: boolean, dev?: boolean, profile?: boolean, profileFilename?: string, inlineHookMemo?: boolean, manualSlots?: boolean, universalRuntime?: unknown, renderer?: { target?: string }, isVoidComponentImport?: (request: string, imported: string) => boolean }} [options] `hmr: true` (dev serve) emits
 *   `Symbol.for(stableKey)` so a re-imported module resolves the same hook
 *   slots (state survives HMR); off (ordinary prod builds and SSR) emits
 *   runtime-ranged Symbols. Profiling retains short described Symbols because
 *   hook metadata is keyed by Symbol identity.
 *   `inlineHookMemo: true` enables the production-client whole-AST memo path;
 *   the default remains surgical. `manualSlots: true` permits memo and observed
 *   getter rewrites without injecting or changing the authored slot policy.
 * @returns {{ code: string, map: any, streamedSignals?: true, diagnostics?: any[] } | null}
 */
export function slotHooks(source, id, options) {
	const environment = options?.environment ?? 'client';
	if (environment !== 'client' && environment !== 'server') {
		throw new Error(
			`Unknown Octane environment ${JSON.stringify(environment)} — expected 'client' or 'server'.`,
		);
	}
	let ast;
	let canPrint;
	try {
		({ ast, canPrint } = parseHookSource(source, id));
	} catch {
		return null; // let the normal pipeline surface the parse error
	}
	assertNoLegacyContextProviders(ast, source, id);
	options = nativeReadOptions(ast, options);
	const strongAnalysis = assertStrongMode(ast, source, id, { ...options, onlyImported: true });
	const strongHints = strongAnalysis?.diagnostics.length
		? { diagnostics: strongAnalysis.diagnostics }
		: {};
	assertNativeReadDiagnostics(ast, source, id, options);
	const strongHookAnalysis = strongAnalysis?.strongHookAnalysis ?? null;
	const strongPlan = strongHookAnalysis
		? analyzeStrongMemoCandidates(ast, { ...options, onlyImported: true, strongHookAnalysis })
		: null;
	if (strongPlan?.candidates.size && options?.manualSlots)
		throw unsupportedStrongAutomaticMemo(
			ast.body[0],
			id,
			'Strong declaration caching cannot add cache slots to a manually slotted module.',
		);
	const importInfo = octaneHookLocals(
		ast,
		options?.nativeReads === true,
		// The bundler claims both pragmas for Octane (see pragmaOwnedModules) and
		// passes `owned` for the application's modules, which need neither.
		options?.owned === true ||
			['octane', 'octane/strong'].includes(findLeadingJsxImportSourcePragma(source)),
	);
	if (strongHookAnalysis?.callNames.size)
		importInfo.importsHook ||= [...strongHookAnalysis.callNames.values()].some((name) =>
			HOOK_NAMES.has(name),
		);
	const manualProviders = options?.manualSlots ? findManualHookProviders(ast) : new Map();
	const nativeReadActivation = options?.nativeReads === true && importsNativeRenderer(ast);
	const domRuntime =
		(options?.renderer?.target ?? 'dom') === 'dom' && options?.universalRuntime == null;
	const signalLowering = signalDeclarationSourceEdits(ast, id, source, {
		hmr: environment === 'client' && Boolean(options?.hmr),
	});
	const pureCalls = collectPureFactoryCalls(
		ast,
		source,
		octanePureFactoryNames({
			clientDom: environment === 'client' && domRuntime,
		}),
	);
	const defaultOptionsRoot =
		!options?.manualSlots &&
		!options?.hmr &&
		!options?.dev &&
		!options?.profile &&
		environment === 'client' &&
		domRuntime;
	const defaultOptionsCalls = defaultOptionsRoot
		? findDefaultOptionsRootCalls(ast, { factories: findRootFactoryImports(ast) })
		: [];
	const elementCalls =
		!options?.manualSlots && environment === 'client' && domRuntime
			? findSpecializedElementCalls(ast)
			: { callees: [], capabilities: new Set() };
	const canSpecializeRoot =
		!options?.manualSlots &&
		!options?.hmr &&
		!options?.profile &&
		typeof options?.isVoidComponentImport === 'function' &&
		importInfo.hasOctaneImport;
	if (
		!importInfo.importsHook &&
		!canSpecializeRoot &&
		defaultOptionsCalls.length === 0 &&
		elementCalls.callees.length === 0 &&
		!nativeReadActivation &&
		!signalLowering.usesSignals &&
		!manualProviders.size &&
		pureCalls.size === 0
	) {
		return strongAnalysis?.diagnostics.length ? { code: source, map: null, ...strongHints } : null;
	}
	// The parsed tree is never mutated: annotateHookCalls returns a COW-rebuilt
	// module whose hook calls carry their `_octane*` props (start/end offsets are
	// preserved, so the text edits below stay valid), with the dependency
	// inference keyed by the rebuilt calls.
	// Annotation preserves offsets, so the authored tree's proof stays valid.
	const voidRoots = canSpecializeRoot ? collectVoidRootCandidates(ast, defaultOptionsRoot) : [];
	let inferred = new Map();
	if (importInfo.importsHook) {
		const annotated = annotateHookCalls(ast, {
			filename: id,
			onlyImported: true,
			...(strongHookAnalysis ? { strongHookAnalysis } : {}),
			nativeReads: options?.nativeReads === true,
			...(options?.nativeReads === true
				? { hookRuntimeModules: ['octane/signals/client', 'octane/signals/server'] }
				: null),
			// Strong's model is that an omitted list is inferred, so a Strong
			// hand-slotted module keeps that model; any other one owns its lists.
			...(options?.manualSlots === true && !strongAnalysis?.enabled
				? { inferDependencies: false }
				: null),
		});
		ast = annotated.ast;
		inferred = annotated.inferred;
	}
	const getterCalls = importInfo.importsHook ? collectStateGetterCalls(ast) : new WeakSet();
	// Strong declaration caches by declarator offset, which annotation preserves.
	const strongMemos = new Map(
		[...(strongPlan?.candidates ?? [])].map(([node, hook]) => [
			node.start,
			{ hook, dependencies: strongPlan.candidateDependencies.get(node) },
		]),
	);
	if (
		// The whole-AST memo path does not apply declaration identity edits.
		!signalLowering.usesSignals &&
		canPrint &&
		options?.inlineHookMemo === true &&
		environment === 'client' &&
		!options?.hmr &&
		!options?.dev &&
		!options?.profile &&
		options?.universalRuntime == null &&
		options?.renderer?.target !== 'universal' &&
		voidRoots.length === 0
	) {
		const inlined = inlinePlainHookMemos(ast, source, id, {
			hookLocals: importInfo.locals,
			manualSlots: options?.manualSlots === true,
			strongMemos,
			hookNames:
				options?.nativeReads === true
					? new Set([...HOOK_NAMES, ...NATIVE_SIGNAL_HOOK_NAMES])
					: HOOK_NAMES,
			nativeReads: options?.nativeReads === true,
			nativeReadActivation,
			signalHookSites: domRuntime,
			inferred,
			getterCalls,
			stateGetterHelpers: STATE_GETTER_HELPERS,
			pureCalls,
			elementCalls,
		});
		// Preserve existing memo lowering; its whole-AST result takes precedence
		// over the optional call-only root rewrite below.
		if (inlined !== null) return { ...inlined, ...strongHints };
	}
	const st = {
		strong: strongAnalysis?.enabled === true,
		strongMemos,
		manualSlots: options?.manualSlots === true,
		nativeReads: options?.nativeReads === true,
		domRuntime,
		locals: importInfo.locals,
		source,
		inferred,
		getterCalls,
		getterHelpers: new Map(),
		filename: id,
		profileFilename: (options && options.profileFilename) || id,
		hmr: !!(options && options.hmr),
		profile: !!(options && options.profile),
		environment,
		hash: hookSlotHash(id),
		nextId: 0,
		nextPuId: 0,
		edits: [...signalLowering.edits],
		// Function arguments a server render never calls, to their replacements.
		dropped: new Map(),
		decls: [],
		parallelHelpers: new Map(),
		provenContextBindings: collectProvenContextBindings(ast),
		// Scope analysis for memoized use() dependencies, built on first need.
		moduleAst: ast,
		moduleLexical: null,
		// Signal lowering has already reserved its generated locals as well as
		// authored names, so subsequent helpers must allocate from the same set.
		usedNames: signalLowering.usedNames,
		slotBaseName: null,
		hookSlotsName: null,
		voidRootNames: new Map(),
	};
	if (!st.hmr && !st.profile) st.slotBaseName = allocSlotName(st, '_hs$');
	if (importInfo.importsHook) {
		if (!st.manualSlots) collectParallelUseEdits(ast, st);
		for (const node of ast.body || []) walk(node, hookOwner(null, 'module'), st);
	}
	if (manualProviders.size) {
		collectManualHookEdits(ast, findManualHookProviders(ast), st);
	}
	collectRootEdits(voidRoots, defaultOptionsCalls, st, options?.isVoidComponentImport);
	const elementCapabilityCalls = [];
	if (elementCalls.callees.length > 0) {
		for (const { callee, helper } of elementCalls.callees) {
			let local = st.voidRootNames.get(helper);
			if (local === undefined) {
				local = allocSlotName(st, `_$${helper}`);
				st.voidRootNames.set(helper, local);
			}
			st.edits.push({ pos: callee.start, end: callee.end, text: local });
		}
		for (const installer of [...elementCalls.capabilities].sort()) {
			let local = st.voidRootNames.get(installer);
			if (local === undefined) {
				local = allocSlotName(st, `_$${installer}`);
				st.voidRootNames.set(installer, local);
			}
			elementCapabilityCalls.push(`${local}();`);
		}
	}
	if (pureCalls.size) {
		// A replacement covering the call's start owns that text, so its own
		// output decides the annotation. Otherwise the mark goes first in the
		// list: among same-offset insertions it lands last, next to the call.
		const pureEdits = [];
		for (const start of pureCalls.keys()) {
			if (!st.edits.some((edit) => edit.end !== undefined && edit.pos <= start && start < edit.end))
				pureEdits.push({ pos: start, text: '/* @__PURE__ */ ' });
		}
		st.edits.unshift(...pureEdits);
	}
	if (st.edits.length === 0 && !nativeReadActivation && !signalLowering.usesSignals)
		return strongAnalysis?.diagnostics.length ? { code: source, map: null, ...strongHints } : null;
	const activation = nativeReadActivation
		? requireParallelHelper(st, 'enableNativeReadCollection')
		: null;

	// APPEND the slot consts (rather than prepend) so every original line number
	// stays put — this pass emits no source map, so aligned lines are what keep
	// stack traces / breakpoints in the user's `.ts` accurate. `Symbol.for` is
	// side-effect-free and the consts are read only inside function bodies (which
	// run after the module is fully evaluated, including cross-module imports), so
	// trailing placement has no TDZ hazard for any valid hook usage.
	// Bare `octane` here is rewritten for server builds, so only the client
	// request is chosen by name; server-only helpers already carry theirs.
	const helperImports = new Map();
	const addHelper = (request, imported, local) => {
		let specifiers = helperImports.get(request);
		if (specifiers === undefined) helperImports.set(request, (specifiers = []));
		specifiers.push(`${imported} as ${local}`);
	};
	const bareRequest = (imported) =>
		st.domRuntime && !CLIENT_PUBLIC_RUNTIME_EXPORTS.has(imported)
			? st.environment === 'server'
				? 'octane/internal/server'
				: 'octane/internal/client'
			: 'octane';
	if (!st.hmr && !st.profile && st.nextId > 0) {
		st.hookSlotsName = allocSlotName(st, '_$hookSlots');
		addHelper(bareRequest('hookSlots'), 'hookSlots', st.hookSlotsName);
	}
	for (const [hook, local] of st.getterHelpers) {
		addHelper(bareRequest(STATE_GETTER_HELPERS[hook]), STATE_GETTER_HELPERS[hook], local);
	}
	// Root specialization runs only for the DOM client.
	for (const [helper, local] of st.voidRootNames)
		addHelper('octane/internal/client', helper, local);
	for (const helper of st.parallelHelpers.values()) {
		addHelper(helper.request, helper.imported, helper.local);
	}
	const helperImport = [...helperImports]
		.map(([request, specifiers]) => `import { ${specifiers.join(', ')} } from '${request}';\n`)
		.join('');
	const signalHelperImports = new Map();
	for (const helper of signalLowering.imports) {
		let specifiers = signalHelperImports.get(helper.source);
		if (specifiers === undefined) signalHelperImports.set(helper.source, (specifiers = []));
		specifiers.push(`${helper.imported} as ${helper.local}`);
	}
	let signalActivation = '';
	if (signalLowering.usesSignals) {
		const request =
			environment === 'server'
				? 'octane/internal/server'
				: nativeReadActivation
					? 'octane/internal/client'
					: 'octane/signals';
		const imported =
			environment === 'server'
				? 'enableServerSignalBindings'
				: nativeReadActivation
					? 'enableSignalBindings'
					: '__enableSignalDocument';
		const local = allocSlotName(st, `_$${imported}`);
		let specifiers = signalHelperImports.get(request);
		if (specifiers === undefined) signalHelperImports.set(request, (specifiers = []));
		specifiers.push(`${imported} as ${local}`);
		signalActivation = `${local}(1);\n`;
	}
	const signalImports = [...signalHelperImports]
		.map(([request, specifiers]) => `import { ${specifiers.join(', ')} } from '${request}';\n`)
		.join('');
	const profileImport =
		st.profile && !st.manualSlots
			? "import { __profileHook as _$__profileHook } from 'octane/profiling';\n"
			: '';
	const slotBase =
		!st.hmr && !st.profile && st.nextId > 0
			? `const ${st.slotBaseName} = /* @__PURE__ */ ${st.hookSlotsName}(${st.nextId});\n`
			: '';
	const block =
		helperImport +
		signalImports +
		profileImport +
		slotBase +
		st.decls.join('\n') +
		'\n' +
		signalActivation +
		signalLowering.prelude;
	if (activation !== null || signalLowering.usesSignals || elementCapabilityCalls.length > 0) {
		// Plain modules may read global signals or render during evaluation.
		// Their document capability and any render slots must already exist.
		// No newline is inserted, retaining the surgical pass's line mapping.
		const index = nativeReadActivationIndex(ast.body);
		st.edits.push({
			pos: ast.body[index]?.start ?? source.length,
			text: `;${block.replace(/\n/g, ' ')}${activation === null ? '' : `${activation}(1); `}${elementCapabilityCalls.join(' ')}`,
		});
	}
	// Producer twins receive every ordinary lowering within the declaration
	// (nested signal sites and hook slots included), but not lexical-owner reads.
	// Materialize inner copies first if a producer contains another producer.
	for (const { declaration, fn, name, rename } of signalLowering.producerCopies.sort(
		(a, b) => a.fn.end - a.fn.start - (b.fn.end - b.fn.start),
	)) {
		const edits = st.edits.filter(
			(edit) =>
				!signalLowering.lexicalEdits.has(edit) &&
				edit.pos >= fn.start &&
				(edit.end ?? edit.pos) <= fn.end,
		);
		const copy = applySourceEdits(
			source,
			outsideDropped([...edits, ...rename], st.dropped),
			fn.start,
			fn.end,
		);
		st.edits.push({
			pos: declaration.end,
			text: declaration.type === 'FunctionDeclaration' ? `;${copy}` : `, ${name} = ${copy}`,
		});
	}
	let code = applySourceEdits(source, outsideDropped(st.edits, st.dropped));
	if (activation === null && !signalLowering.usesSignals && elementCapabilityCalls.length === 0)
		code = code.endsWith('\n') ? code + block : code + '\n' + block;
	return {
		code,
		map: null,
		...(signalLowering.usesSignals || nativeReadActivation ? { streamedSignals: true } : null),
		...strongHints,
	};
}

function applySourceEdits(source, edits, start = 0, end = source.length) {
	// Assemble disjoint edits once instead of copying the growing module for
	// every insertion. Descending, stable order retains the existing rule that
	// later insertions at the same offset appear before earlier insertions.
	edits.sort((a, b) => b.pos - a.pos);
	const chunks = [];
	let cursor = end;
	let overlaps = false;
	for (const edit of edits) {
		const end = edit.end ?? edit.pos;
		if (end > cursor) {
			overlaps = true;
			break;
		}
		chunks.push(source.slice(end, cursor), edit.text);
		cursor = edit.pos;
	}
	if (overlaps) {
		// Overlapping replacements refer to the already edited text. Preserve
		// that sequential behavior, including insertion/replacement ties.
		let code = source.slice(start, end);
		for (const edit of edits) {
			code =
				code.slice(0, edit.pos - start) + edit.text + code.slice((edit.end ?? edit.pos) - start);
		}
		return code;
	}
	chunks.push(source.slice(start, cursor));
	return chunks.reverse().join('');
}
