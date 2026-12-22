/**
 * Experimental Valdi writer backend.
 *
 * This pass owns only template lowering. It emits the same JSXBootstrap writer
 * operations as Valdi's TSX compiler, then gives its JSX-free Program to the
 * existing client finisher for hook slots, inferred dependencies, TypeScript
 * erasure, and the single source-map print. It never enters the DOM planner or
 * constructs a universal renderer tree.
 */
import { undefinedNode } from './undefined-node.js';
import { builders as b, DIAGNOSTIC_CODES } from '@tsrx/core';
import { parseModule } from '#octane/compiler-parser';
import {
	createLexicalAnalysis,
	isIdentifierReference,
	isJsxBindingReference,
	lowerArmExitsAst,
	validateRendererAst,
} from './compile-universal.js';
import { HOOK_NAMES, NATIVE_SIGNAL_HOOK_NAMES } from './hook-names.js';
import { rendererSupportsSignals, isValdiSignalModule } from './native-read-diagnostics.js';
import {
	VALDI_HOOKS,
	VALDI_COMPONENT_RUNTIME,
	projectValdiRuntimeImports,
} from './valdi-runtime-imports.js';
import {
	analyzeRendererBoundaries,
	assertRendererBoundaryAnalysis,
} from './renderer-boundaries.js';
import { directlyCalledName, soleRenderPropChild } from './descriptor-lowering.js';

/** Bump when the generated Valdi runtime contract changes. */
export const VALDI_COMPILER_ABI_VERSION = 1;

/** @typedef {'boolean' | 'number' | 'string' | 'function' | 'style'} ValdiWriterEffectiveType */
/**
 * A type-checker fact for one complete authored expression. Offsets are UTF-16
 * code units and `end` is exclusive. Nullish members are represented separately,
 * as in Valdi's own effective-type classification.
 * @typedef {{ start: number, end: number, effectiveType: ValdiWriterEffectiveType, isNullable: boolean }} ValdiWriterExpressionFact
 */
/** @typedef {{ version: 1, expressions: readonly ValdiWriterExpressionFact[] }} ValdiWriterFacts */

const VALDI_WRITER_TYPES = new Set(['boolean', 'number', 'string', 'function', 'style']);
export const VALDI_COMPILER_RUNTIME_IMPORTS = new Set([
	...VALDI_COMPONENT_RUNTIME,
	'signalHookSite',
	'__methodDep',
	'__useStateWithGetter',
	'__useLinkedStateWithGetter',
	'__useReducerWithGetter',
	'hookSlots',
	'withSlot',
]);

const AST_SKIP_KEYS = new Set([
	'end',
	'loc',
	'metadata',
	'parent',
	'range',
	'start',
	'returnType',
	'typeAnnotation',
	'typeArguments',
	'typeParameters',
]);
const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
]);
const TRANSPARENT_EXPRESSIONS = new Set([
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
]);

// Nearly every Valdi rejection is a feature the writer does not support yet. A
// mistake other targets also reject keeps that rule's code, Octane's or core's.
function valdiError(state, node, message, code = 'OCTANE_VALDI_UNSUPPORTED') {
	const start = node?.loc?.start;
	const at = start ? ` at ${state.filename}:${start.line}:${start.column}` : '';
	return Object.assign(new Error(`Octane Valdi compiler: ${message}${at}`), { code });
}

function forEachChild(node, visit) {
	for (const [key, child] of Object.entries(node)) {
		if (!AST_SKIP_KEYS.has(key)) visit(child, node, key);
	}
}

function walk(root, visit) {
	const seen = new WeakSet();
	const descend = (node, parent, key) => {
		if (node === null || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) descend(child, parent, key);
			return;
		}
		if (visit(node, parent, key) !== false) forEachChild(node, descend);
	};
	descend(root);
}

// Authored subtrees are shared and can be frozen. Only unlocated generated
// spines are rebuilt; every authored expression retains its precise location.
function withOrigin(root, origin) {
	const visit = (node) => {
		if (node === null || typeof node !== 'object') return node;
		if (Array.isArray(node)) {
			let output = null;
			for (let index = 0; index < node.length; index++) {
				const child = visit(node[index]);
				if (output === null && child !== node[index]) output = node.slice(0, index);
				if (output !== null) output.push(child);
			}
			return output ?? node;
		}
		let output = null;
		if (typeof node.type === 'string' && node.loc == null && origin?.loc != null) {
			output = b.set_location({ ...node }, origin);
		}
		for (const [key, child] of Object.entries(node)) {
			if (AST_SKIP_KEYS.has(key)) continue;
			const next = visit(child);
			if (next !== child) {
				output ??= { ...node };
				output[key] = next;
			}
		}
		return output ?? node;
	};
	return visit(root);
}

function allocName(state, preferred) {
	let name = preferred;
	while (state.names.has(name)) name += '$';
	state.names.add(name);
	return name;
}

function helper(state, imported) {
	let local = state.helpers.get(imported);
	if (local === undefined) {
		local = allocName(state, `__octaneValdi${imported[0].toUpperCase()}${imported.slice(1)}`);
		state.helpers.set(imported, local);
	}
	return b.id(local);
}

function call(state, imported, args, origin) {
	return withOrigin(b.call(helper(state, imported), ...args), origin);
}

function writerCall(state, method, args, origin) {
	const writer = state.useSignalWriter ? 'signalJsx' : 'jsx';
	let facade = state.jsxFacades.get(writer);
	if (facade === undefined) {
		const name = state.useSignalWriter ? '__octaneValdiSignalJsxFacade' : '__octaneValdiJsxFacade';
		facade = allocName(state, name);
		state.jsxFacades.set(writer, facade);
	}
	return withOrigin(b.call(b.member(b.id(facade), method), ...args), origin);
}

function writerStatement(state, method, args, origin) {
	return withOrigin(b.stmt(writerCall(state, method, args, origin)), origin);
}

function unwrap(node) {
	while (TRANSPARENT_EXPRESSIONS.has(node?.type)) node = node.expression;
	return node;
}

function isTemplate(node) {
	return (
		node?.type === 'Element' ||
		node?.type === 'Fragment' ||
		(typeof node?.type === 'string' && node.type.startsWith('JSX'))
	);
}

function assertNoTemplate(node, state, context) {
	walk(node, (child) => {
		if (isTemplate(child) || child.type === 'Tsrx' || child.type === 'Tsx') {
			throw valdiError(state, child, `${context} is not supported by the Valdi writer target.`);
		}
	});
	return node;
}

// Only an actual Octane import (including aliases) or the compiler's unbound
// builtin shorthand is a builtin. A locally bound useEffect/object.useEffect
// is a custom hook by Octane's reserved use[A-Z] convention, not an import of
// the unsupported effect phase.
function importedHookName(node, state) {
	const callee = unwrap(node?.callee);
	if (callee?.type === 'Identifier') {
		const binding = state.lexical.resolveBinding(
			state.lexical.nodeScopes.get(callee) ?? state.lexical.rootScope,
			callee.name,
		);
		if (binding?.scope === state.lexical.rootScope && state.runtimeImports.has(callee.name)) {
			return state.runtimeImports.get(callee.name);
		}
		if (binding === null || binding === undefined) {
			if (HOOK_NAMES.has(callee.name) || callee.name === 'use' || callee.name === 'useContext') {
				return callee.name;
			}
		}
		return null;
	}
	return null;
}

function slotHookName(node, state) {
	const imported = importedHookName(node, state);
	if (imported !== null) {
		return HOOK_NAMES.has(imported) || NATIVE_SIGNAL_HOOK_NAMES.has(imported) ? imported : null;
	}
	const callee = unwrap(node?.callee);
	if (
		callee?.type === 'Identifier' &&
		/^use[A-Z]/.test(callee.name) &&
		callee.name !== 'useContext'
	)
		return callee.name;
	if (
		callee?.type === 'MemberExpression' &&
		!callee.computed &&
		callee.property?.type === 'Identifier' &&
		/^use[A-Z]/.test(callee.property.name) &&
		callee.property.name !== 'useContext'
	) {
		return callee.property.name;
	}
	return null;
}

function ownerHookName(node, state) {
	const slot = slotHookName(node, state);
	if (slot !== null) return slot;
	const callee = unwrap(node?.callee);
	return importedHookName(node, state) === 'useContext' ||
		(callee?.type === 'Identifier' && callee.name === 'useContext') ||
		(callee?.type === 'MemberExpression' &&
			!callee.computed &&
			callee.property?.name === 'useContext')
		? 'useContext'
		: null;
}

export function routeValdiSignalImports(ast, module) {
	if (module === undefined) return ast;
	return {
		...ast,
		body: ast.body.map((node) => {
			const request = node.source?.value;
			if (!isValdiSignalModule(request)) return node;
			const target =
				request === 'octane/signals/core'
					? module + '/core'
					: request === 'octane/signals'
						? module
						: module + '/universal';
			return { ...node, source: withOrigin(b.literal(target), node.source) };
		}),
	};
}

function writerAbi(state) {
	if (state.helpers.has('markValdiTemplate')) return 7;
	if (state.usesOnlyText) return 6;
	if (state.readsSignals) return 5;
	if (state.componentRuntime) return 4;
	if (state.textSites) return 3;
	if (state.renderer.text === 'host' || state.renderer.capabilities?.includes('host-ref')) return 2;
	return VALDI_COMPILER_ABI_VERSION;
}

function validateRuntimeImports(ast, state) {
	const supported = state.componentRuntime ? VALDI_COMPONENT_RUNTIME : VALDI_HOOKS;
	const forbidden = state.renderer.validation?.forbiddenRuntimeImports;
	const supports = (name) => supported.has(name) && !forbidden?.includes(name);
	for (const node of ast.body ?? []) {
		if (node.importKind === 'type' || node.exportKind === 'type') continue;
		if (
			(node.specifiers?.length ?? 0) > 0 &&
			node.specifiers.every(
				(specifier) => specifier.importKind === 'type' || specifier.exportKind === 'type',
			)
		)
			continue;
		const request = node.source?.value;
		if (node.type === 'ImportDeclaration' && request === 'stylex/src/StyleX') {
			for (const specifier of node.specifiers) {
				if (specifier.importKind === 'type') {
					continue;
				}
				const name = specifier.imported?.name ?? specifier.imported?.value ?? 'default';
				(state.styleXImports ??= new Map()).set(specifier.local.name, name);
			}
			continue;
		}
		if (request === 'server' || request === 'worker' || request === 'sharedWorker') {
			throw valdiError(state, node, `\`module ${request}\` imports are not supported yet.`);
		}
		if (typeof request !== 'string' || (request !== 'octane' && !request.startsWith('octane/')))
			continue;
		if (state.signalsModule !== undefined && isValdiSignalModule(request)) {
			for (const specifier of node.specifiers ?? []) {
				if (specifier.importKind === 'type') continue;
				if (node.type === 'ImportDeclaration' && specifier.type !== 'ImportSpecifier') {
					throw valdiError(state, specifier, 'Valdi signals require named imports.');
				}
				const name = specifier.imported?.name ?? specifier.imported?.value;
				if (NATIVE_SIGNAL_HOOK_NAMES.has(name)) {
					state.runtimeImports.set(specifier.local.name, name);
				}
			}
			continue;
		}
		if (node.type !== 'ImportDeclaration' || request !== 'octane') {
			throw valdiError(state, node, `runtime request ${JSON.stringify(request)} is unsupported.`);
		}
		for (const specifier of node.specifiers ?? []) {
			if (specifier.importKind === 'type') continue;
			if (specifier.type !== 'ImportSpecifier') {
				throw valdiError(state, specifier, 'Valdi modules require named imports from octane.');
			}
			const name = specifier.imported?.name ?? specifier.imported?.value;
			if (!supports(name)) {
				throw valdiError(
					state,
					specifier,
					`runtime import ${JSON.stringify(name)} has no Valdi writer implementation.`,
				);
			}
			state.runtimeImports.set(specifier.local.name, name);
		}
	}
	walk(ast, (node) => {
		if (node.type === 'TSModuleDeclaration' && node.declare !== true && node.kind === 'module') {
			const name = node.id?.name ?? node.id?.value;
			throw valdiError(state, node, `\`module ${name}\` is not supported yet.`);
		}
		if (node.type !== 'CallExpression') return;
		const name = importedHookName(node, state);
		if (name !== null && !supports(name) && !NATIVE_SIGNAL_HOOK_NAMES.has(name)) {
			throw valdiError(state, node, `hook ${JSON.stringify(name)} is not supported yet.`);
		}
	});
}

function hasOwnTemplate(body) {
	let found = false;
	walk(body, (node) => {
		if (FUNCTION_TYPES.has(node.type)) return false;
		if (isTemplate(node)) {
			found = true;
			return false;
		}
	});
	return found;
}

function componentShape(node, state) {
	const exportKind =
		node.type === 'ExportNamedDeclaration'
			? 'named'
			: node.type === 'ExportDefaultDeclaration'
				? 'default'
				: null;
	const declaration = exportKind === null ? node : node.declaration;
	if (declaration?.type === 'FunctionDeclaration') {
		return { node, fn: declaration, name: declaration.id?.name, exportKind };
	}
	if (
		exportKind === 'default' &&
		(declaration?.type === 'FunctionExpression' || declaration?.type === 'ArrowFunctionExpression')
	) {
		return { node, fn: declaration, name: declaration.id?.name, exportKind };
	}
	const item =
		declaration?.type === 'VariableDeclaration' ? declaration.declarations[0] : undefined;
	if (exportKind !== 'default' && item?.id.type !== 'Identifier') return null;
	const initializer = item ? item.init : declaration;
	const value = unwrap(initializer);
	const memo =
		state.componentRuntime &&
		value?.type === 'CallExpression' &&
		importedHookName(value, state) === 'memo'
			? value
			: undefined;
	if (!item && !memo) return null;
	const fn = memo ? unwrap(memo.arguments[0]) : value;
	if (fn?.type !== 'FunctionExpression' && fn?.type !== 'ArrowFunctionExpression') return null;
	// A default memo's inner name belongs to the function, never the module.
	return { node, fn, name: item?.id.name, exportKind, binding: item?.id, initializer, memo };
}

// Any module-scope declarator can be a component, which is emitted as its own
// `const`. One statement per declarator lets every pass apply the same rules;
// the bindings and their order are unchanged.
function splitDeclarators(ast) {
	const body = ast.body.flatMap((node) => {
		const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
		if (declaration?.type !== 'VariableDeclaration' || declaration.declarations.length < 2) {
			return [node];
		}
		return declaration.declarations.map((declarator, index) => {
			// The statement's leading comments document only its first declarator.
			const comments = index === 0 ? null : { leadingComments: undefined };
			const split = { ...declaration, ...comments, declarations: [declarator] };
			return declaration === node ? split : { ...node, ...comments, declaration: split };
		});
	});
	return body.length === ast.body.length ? ast : { ...ast, body };
}

function collectComponents(ast, state) {
	const called = new WeakSet();
	const referenced = new Set();
	walk(ast, (node) => {
		if (state.componentRuntime) recordFunctionUse(node, state, called);
		const name = node.openingElement?.name;
		if (name?.type === 'JSXIdentifier' && !/^[a-z]/.test(name.name)) referenced.add(name.name);
		if (!state.componentRuntime) return;
		let target;
		if (name?.type === 'JSXExpressionContainer') target = unwrap(name.expression);
		else if (node.type === 'CallExpression' && importedHookName(node, state) === 'memo') {
			target = unwrap(node.arguments[0]);
		}
		if (target?.type === 'Identifier') {
			const { lexical } = state;
			const scope = lexical.nodeScopes.get(target) ?? lexical.rootScope;
			if (lexical.resolveBinding(scope, target.name)?.scope === lexical.rootScope) {
				referenced.add(target.name);
			}
		}
	});
	for (const node of ast.body ?? []) {
		const shape = componentShape(node, state);
		if (shape === null) continue;
		if (
			!shape.memo &&
			!hasOwnTemplate(shape.fn.body) &&
			!referenced.has(shape.name) &&
			shape.exportKind !== 'default' &&
			!(shape.exportKind === 'named' && /^[A-Z]/.test(shape.name ?? ''))
		) {
			continue;
		}
		if (called.has(shape.fn)) {
			if (state.descriptors.has(shape.fn) || shape.exportKind !== null) {
				throw valdiError(
					state,
					shape.fn,
					'a Valdi component descriptor cannot also be called as a JSX helper.',
				);
			}
			continue;
		}
		state.descriptors.add(shape.fn);
		const declaration = node.declaration ?? node;
		if (declaration.type === 'VariableDeclaration' && declaration.kind !== 'const') {
			throw valdiError(state, declaration, 'component function bindings must use const.');
		}
		shape.name ??= allocName(state, '__octaneValdiDefault');
		state.components.set(shape.name, shape);
		state.componentNodes.set(node, shape);
	}
}

function forEachAssignmentBinding(pattern, visit) {
	const node = unwrap(pattern);
	if (node?.type === 'Identifier') visit(node);
	else if (node?.type === 'RestElement') forEachAssignmentBinding(node.argument, visit);
	else if (node?.type === 'AssignmentPattern') forEachAssignmentBinding(node.left, visit);
	else if (node?.type === 'ArrayPattern') {
		for (const element of node.elements) forEachAssignmentBinding(element, visit);
	} else if (node?.type === 'ObjectPattern') {
		for (const property of node.properties) {
			forEachAssignmentBinding(
				property.type === 'RestElement' ? property.argument : property.value,
				visit,
			);
		}
	}
}

// Visits every identifier a node writes. Inside a function body, a var
// initializer or a var for-in/of head also replaces a function declaration of
// the same name without any assignment expression.
function forEachWrittenBinding(node, visit) {
	if (node.type === 'AssignmentExpression') forEachAssignmentBinding(node.left, visit);
	else if (node.type === 'UpdateExpression') forEachAssignmentBinding(node.argument, visit);
	else if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
		const { left } = node;
		if (left.type !== 'VariableDeclaration') forEachAssignmentBinding(left, visit);
		else if (left.kind === 'var') forEachAssignmentBinding(left.declarations[0].id, visit);
	} else if (node.type === 'VariableDeclaration' && node.kind === 'var') {
		for (const declaration of node.declarations) {
			if (declaration.init != null) forEachAssignmentBinding(declaration.id, visit);
		}
	}
}

function hasParameter(fn, name) {
	let found = false;
	for (const parameter of fn.params) {
		forEachAssignmentBinding(parameter, (binding) => {
			if (binding.name === name) found = true;
		});
	}
	return found;
}

function validateComponentBindings(ast, state) {
	const lexical = state.lexical;
	const assertStable = (identifier) => {
		if (state.componentRuntime && templateFunction(identifier, state)) {
			throw valdiError(
				state,
				identifier,
				'component and JSX helper bindings must not be reassigned.',
			);
		}
		const shape = state.components.get(identifier.name);
		if (shape === undefined) return;
		const scope = lexical.resolveBinding(
			lexical.nodeScopes.get(identifier) ?? lexical.rootScope,
			identifier.name,
		)?.scope;
		let componentBinding = scope === lexical.rootScope;
		// The lexical analysis also records a declaration's self-name in its
		// parameter scope. It denotes the component unless a parameter shadows it.
		if (
			!componentBinding &&
			shape.fn.type === 'FunctionDeclaration' &&
			shape.fn.id?.name === identifier.name &&
			scope === lexical.nodeScopes.get(shape.fn.id)
		) {
			componentBinding = !hasParameter(shape.fn, identifier.name);
		}
		if (componentBinding) {
			throw valdiError(state, identifier, 'component bindings must not be reassigned.');
		}
	};
	walk(ast, (node) => forEachWrittenBinding(node, assertStable));
}

function hasRenderTimeCalls(fn, state) {
	let found = false;
	walk(fn, (node) => {
		if (found || (node !== fn && FUNCTION_TYPES.has(node.type))) return false;
		if (
			node.type === 'NewExpression' ||
			(node.type === 'CallExpression' && !isStyleXProps(node, state))
		) {
			found = true;
			return false;
		}
	});
	return found;
}

function emitCodeBlock(node, state, keys, allowReturn) {
	return [
		...emitNodes(node.body, state, keys, allowReturn),
		...emitRenderable(node.render, state, keys),
	];
}

function writerBody(fn, state) {
	if (fn.body.type === 'JSXCodeBlock') return emitCodeBlock(fn.body, state, [], true);
	if (fn.body.type === 'BlockStatement') return emitNodes(fn.body.body, state, [], true);
	return emitRenderable(fn.body, state, []);
}

function lowerRenderCallback(fn, state) {
	if (state.descriptors.has(fn))
		throw valdiError(state, fn, 'nested component declarations cannot be registered.');
	if (fn.async || fn.generator)
		throw valdiError(state, fn, 'render callbacks must be synchronous.');
	walk(state.componentRuntime ? fn : fn.body, (node) => {
		if (!state.componentRuntime && FUNCTION_TYPES.has(node.type)) return false;
		if (node.type === 'CallExpression' && ownerHookName(node, state) !== null) {
			throw valdiError(state, node, 'hooks inside render callbacks require a child component.');
		}
	});
	for (const parameter of fn.params)
		assertNoTemplate(parameter, state, 'render callback parameters');
	if (!state.componentRuntime) {
		return { ...fn, body: withOrigin(b.block(writerBody(fn, state)), fn.body), expression: false };
	}
	// A helper is an ordinary function. Its setup and scalar returns run on the
	// call, while each JSX value is written in the scope that receives it.
	if (fn.body.type === 'JSXCodeBlock') {
		const statements = [...lowerChildValues(fn.body.body, state)];
		if (fn.body.render) {
			statements.push(
				withOrigin(b.return(lowerChildValues(fn.body.render, state)), fn.body.render),
			);
		}
		return { ...fn, body: withOrigin(b.block(statements), fn.body), expression: false };
	}
	return { ...fn, body: lowerChildValues(fn.body, state) };
}

function deferredChildren(statements, state, origin) {
	walk(statements, (node) => {
		if (node.type === 'CallExpression' && ownerHookName(node, state) !== null) {
			throw valdiError(
				state,
				node,
				'hooks inside deferred children require a child component; evaluate parent hooks before creating children.',
			);
		}
	});
	return call(
		state,
		state.useSignalWriter ? 'createValdiSignalChildren' : 'createValdiChildren',
		[withOrigin(b.arrow([], b.block(statements)), origin)],
		origin,
	);
}

// Only JSX in a result position makes a child template. An event callback
// can also contain JSX, e.g. () => notify(<Message />).
function isTemplateResult(expression, state) {
	const value = unwrap(expression);
	if (value?.type === 'Identifier') {
		const binding = valueBinding(value, value.name, state);
		if (!binding || binding.written) return false;
		if (binding.templateResult === undefined) {
			// A cycle alone cannot prove JSX. Memoize shared chains of const aliases.
			binding.templateResult = false;
			binding.templateResult = isTemplateResult(binding.initializer, state);
		}
		return binding.templateResult;
	}
	if (value?.type === 'ConditionalExpression')
		return isTemplateResult(value.consequent, state) || isTemplateResult(value.alternate, state);
	if (value?.type === 'LogicalExpression')
		return (
			(value.operator !== '&&' && isTemplateResult(value.left, state)) ||
			isTemplateResult(value.right, state)
		);
	if (value?.type === 'ArrayExpression')
		return value.elements.some((element) => isTemplateResult(element, state));
	return isTemplate(value);
}

function isChildTemplate(fn, state) {
	if (fn.params.length || fn.async || fn.generator) return false;
	if (fn.body.type !== 'BlockStatement') return isTemplateResult(fn.body, state);
	let found = false;
	walk(fn.body, (node) => {
		if (found || FUNCTION_TYPES.has(node.type)) return false;
		if (node.type === 'ReturnStatement') found = isTemplateResult(node.argument, state);
	});
	return found;
}

// Child values retain their authored closures; the adapter owns where they render.
// Local component functions cannot be descriptors until registered at module scope.
function lowerChildValues(node, state, inline) {
	if (node === null || typeof node !== 'object') return node;
	if (Array.isArray(node)) {
		let result = node;
		for (let index = 0; index < node.length; index++) {
			const child = lowerChildValues(node[index], state, inline);
			if (child !== node[index]) {
				if (result === node) result = node.slice();
				result[index] = child;
			}
		}
		return result;
	}
	if (isTemplate(node)) return deferredChildren(emitRenderable(node, state, []), state, node);
	const isFunction = FUNCTION_TYPES.has(node.type);
	const template =
		isFunction && state.templateChildren && node !== inline && isChildTemplate(node, state);
	if (isFunction && (template || hasOwnTemplate(node.body))) {
		const fn = lowerRenderCallback(node, state);
		if (!template) return fn;
		if (node.type === 'FunctionDeclaration') {
			(state.templateDeclarations ??= new Set()).add(fn);
			return fn;
		}
		return call(state, 'markValdiTemplate', [fn], node);
	}
	// Dependency inference needs to see an inline hook argument. useCallback
	// returns the template itself, so mark its result instead of its argument.
	const hook =
		state.templateChildren && node.type === 'CallExpression' && importedHookName(node, state);
	const input = hook
		? unwrap(node.arguments[0])
		: node.type === 'MethodDefinition' ||
			  (node.type === 'Property' && (node.method || node.kind !== 'init'))
			? node.value
			: inline;
	let result = node;
	for (const [key, child] of Object.entries(node)) {
		if (AST_SKIP_KEYS.has(key)) continue;
		const value = lowerChildValues(child, state, input);
		if (value !== child) {
			if (result === node) result = { ...node };
			result[key] = value;
		}
	}
	if (hook === 'useCallback' && FUNCTION_TYPES.has(input?.type) && isChildTemplate(input, state)) {
		return call(state, 'markValdiTemplate', [result], node);
	}
	return result;
}

function needsCallbackContext(node) {
	if (node.type === 'ParenthesizedExpression') return needsCallbackContext(node.expression);
	if (node.type === 'ConditionalExpression')
		return needsCallbackContext(node.consequent) || needsCallbackContext(node.alternate);
	return (
		FUNCTION_TYPES.has(node.type) && node.params.some((parameter) => !parameter.typeAnnotation)
	);
}

function componentProp(value, state, receiver, prop) {
	const fn = unwrap(value);
	let lowered;
	if (state.componentRuntime) {
		lowered = lowerChildValues(value, state);
	} else if (FUNCTION_TYPES.has(fn?.type) && hasOwnTemplate(fn.body)) {
		// Preserve authored assertions around a render callback when lowering its template.
		const wrap = (node) =>
			node === fn ? lowerRenderCallback(fn, state) : { ...node, expression: wrap(node.expression) };
		lowered = wrap(value);
	} else {
		lowered = assertNoTemplate(value, state, 'JSX-valued attributes');
	}
	if (state.output !== 'ts' || !needsCallbackContext(value)) return lowered;
	// Writer setters accept unknown. Restore the context JSX gave the callback
	// using the receiver's prop type, Parameters<typeof Child>[0]["row"].
	const parameters = b.ts_type_reference(
		b.id('Parameters', fn),
		b.ts_type_parameter_instantiation(
			[b.ts_type_query(receiver.name, receiver.typeArguments, fn)],
			fn,
		),
		fn,
	);
	const index = (objectType, key) =>
		b.set_location(
			{
				type: 'TSIndexedAccessType',
				objectType,
				indexType: b.ts_literal_type(b.literal(key, undefined, fn), fn),
			},
			fn,
		);
	return withOrigin(
		{
			type: 'TSSatisfiesExpression',
			expression: lowered,
			typeAnnotation: index(index(parameters, 0), prop),
		},
		fn,
	);
}

function attributeValue(attribute, state, receiver) {
	if (attribute.value == null) return withOrigin(b.literal(true), attribute);
	const value =
		attribute.value.type === 'JSXExpressionContainer'
			? attribute.value.expression
			: attribute.value;
	if (!value || value.type === 'JSXEmptyExpression') {
		throw valdiError(state, attribute, 'empty attribute expressions are unsupported.');
	}
	return receiver
		? componentProp(value, state, receiver, attribute.name.name)
		: assertNoTemplate(value, state, 'JSX-valued attributes');
}

function attributeEntries(node, state, receiver) {
	return (node.openingElement?.attributes ?? node.attributes ?? []).map((attribute) => {
		if (attribute.type === 'JSXSpreadAttribute' || attribute.type === 'SpreadAttribute') {
			return {
				name: null,
				value: assertNoTemplate(attribute.argument, state, 'JSX-valued spread attributes'),
				origin: attribute,
			};
		}
		const name = attribute.name?.type === 'JSXIdentifier' ? attribute.name.name : null;
		if (name === null) throw valdiError(state, attribute, 'namespaced attributes are unsupported.');
		if (
			(name === 'children' && receiver === null) ||
			(name === 'ref' && (receiver !== null || !state.renderer.capabilities?.includes('host-ref')))
		) {
			throw valdiError(state, attribute, `authored ${name} props are not supported yet.`);
		}
		return {
			name,
			value: attributeValue(attribute, state, receiver),
			origin: attribute,
		};
	});
}

function isStaticAttribute(value) {
	const node = unwrap(value);
	return (
		(node?.type === 'Literal' &&
			(node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value))) ||
		(node?.type === 'UnaryExpression' &&
			(node.operator === '+' || node.operator === '-') &&
			node.argument?.type === 'Literal' &&
			typeof node.argument.value === 'number')
	);
}

function normalizeWriterFacts(facts, sourceLength, filename) {
	if (facts === undefined) return null;
	const invalid = (message) => {
		throw new TypeError(`Octane Valdi writer facts for ${filename}: ${message}`);
	};
	if (
		facts === null ||
		typeof facts !== 'object' ||
		Array.isArray(facts) ||
		facts.version !== 1 ||
		!Array.isArray(facts.expressions)
	) {
		invalid('expected version 1 and an expressions array.');
	}
	const ranges = new Map();
	for (let index = 0; index < facts.expressions.length; index++) {
		const fact = facts.expressions[index];
		if (
			fact === null ||
			typeof fact !== 'object' ||
			Array.isArray(fact) ||
			!Number.isInteger(fact.start) ||
			!Number.isInteger(fact.end) ||
			fact.start < 0 ||
			fact.end <= fact.start ||
			fact.end > sourceLength ||
			!VALDI_WRITER_TYPES.has(fact.effectiveType) ||
			typeof fact.isNullable !== 'boolean'
		) {
			invalid(`invalid expression record at index ${index}.`);
		}
		const key = `${fact.start}:${fact.end}`;
		const previous = ranges.get(key);
		if (
			previous !== undefined &&
			(previous.effectiveType !== fact.effectiveType || previous.isNullable !== fact.isNullable)
		) {
			invalid(`conflicting expression records at ${key}.`);
		}
		ranges.set(key, fact);
	}
	return ranges;
}

function suppliedAttributeKind(expression, state) {
	if (state.writerFacts === null) return null;
	// Never unwrap or follow bindings here: a fact about a subexpression or a
	// different occurrence does not prove the complete authored attribute value.
	// In particular, explicit keys may have replaced that value with a temporary.
	// Valdi's typed writers also clear nullish values, so its effective type is
	// sufficient even when the type-checker record has isNullable: true.
	return state.writerFacts.get(`${expression.start}:${expression.end}`)?.effectiveType ?? null;
}

// The tag and attribute proofs share lexical bindings. Variable initializers
// are reliable only for consts. validateComponentBindings checks function writes.
function collectValueBindings(ast, state) {
	const { lexical } = state;
	const bindings = new WeakMap();
	const writes = [];
	const recordWrite = (id) => writes.push(id);
	const record = (scope, name, initializer) => {
		let locals = bindings.get(scope);
		if (locals === undefined) bindings.set(scope, (locals = new Map()));
		locals.set(name, { initializer, kind: undefined, resolving: false });
	};
	walk(ast, (node) => {
		if (state.componentRuntime) forEachWrittenBinding(node, recordWrite);
		if (state.componentRuntime && node.id) {
			if (node.type === 'FunctionDeclaration') {
				record(lexical.nodeScopes.get(node) ?? lexical.rootScope, node.id.name, node);
			} else if (node.type === 'FunctionExpression' && !hasParameter(node, node.id.name)) {
				record(lexical.nodeScopes.get(node.id), node.id.name, node);
			}
		}
		if (node.type !== 'VariableDeclaration' || node.declare) return;
		for (const declaration of node.declarations ?? []) {
			if (declaration.id?.type !== 'Identifier' || declaration.init == null) continue;
			if (node.kind !== 'const') {
				const fn = unwrap(declaration.init);
				if (state.componentRuntime && FUNCTION_TYPES.has(fn.type) && hasOwnTemplate(fn.body)) {
					throw valdiError(state, declaration, 'component and JSX helper bindings must use const.');
				}
				continue;
			}
			const name = declaration.id.name;
			const scope = lexical.resolveBinding(
				lexical.nodeScopes.get(declaration.id) ?? lexical.rootScope,
				name,
			)?.scope;
			if (scope === undefined) continue;
			record(scope, name, declaration.init);
		}
	});
	for (const id of writes) {
		const scope = lexical.resolveBinding(
			lexical.nodeScopes.get(id) ?? lexical.rootScope,
			id.name,
		)?.scope;
		const binding = bindings.get(scope)?.get(id.name);
		if (binding) binding.written = true;
	}
	return bindings;
}

function valueBinding(node, name, state) {
	const lexical = state.lexical;
	const scope = lexical.resolveBinding(
		lexical.nodeScopes.get(node) ?? lexical.rootScope,
		name,
	)?.scope;
	return state.bindings.get(scope)?.get(name);
}

function templateFunction(expression, state, name) {
	const node = unwrap(expression);
	if (FUNCTION_TYPES.has(node?.type)) return hasOwnTemplate(node.body) ? node : null;
	if (!name && node?.type !== 'JSXIdentifier' && node?.type !== 'Identifier') return null;
	const binding = valueBinding(node, name ?? node.name, state);
	if (!binding || binding.resolving) return null;
	if (binding.template === undefined) {
		binding.resolving = true;
		binding.template = templateFunction(binding.initializer, state);
		binding.resolving = false;
	}
	return binding.template;
}

// Follow only statically known local bindings, never runtime props or imported
// factories. A known local function is always defined, so an optional call of
// it is an ordinary call.
function stableLocalValue(expression, state) {
	const seen = new Set();
	let node = expression;
	for (;;) {
		node = unwrap(node);
		if (node?.type === 'ChainExpression') node = unwrap(node.expression);
		if (node?.type !== 'Identifier' && node?.type !== 'JSXIdentifier') return node;
		const binding = valueBinding(node, node.name, state);
		if (!binding || binding.written || seen.has(binding)) return null;
		seen.add(binding);
		node = binding.initializer;
	}
}

function recordDescriptorUse(expression, state) {
	const fn = templateFunction(expression, state);
	if (fn) {
		state.descriptors.add(fn);
		return;
	}
	// A JSX tag or export can come from a local factory. If its own return refers to a
	// template function, classify that function as a descriptor as well. A
	// nested descriptor cannot be registered by the module-level Valdi writer,
	// and lowerRenderCallback diagnoses that instead of emitting a plain helper.
	const value = stableLocalValue(expression, state);
	if (value?.type !== 'CallExpression') return;
	const factory = stableLocalValue(value.callee, state);
	if (!FUNCTION_TYPES.has(factory?.type) || factory.async || factory.generator) return;
	const recordReturn = (expression) => {
		const returned = stableLocalValue(expression, state);
		if (FUNCTION_TYPES.has(returned?.type) && hasOwnTemplate(returned.body)) {
			state.descriptors.add(returned);
		}
	};
	if (factory.body.type !== 'BlockStatement') {
		recordReturn(factory.body);
		return;
	}
	walk(factory.body, (node) => {
		if (FUNCTION_TYPES.has(node.type)) return false;
		if (node.type === 'ReturnStatement') recordReturn(node.argument);
	});
}

function recordFunctionUse(node, state, called) {
	const name = directlyCalledName(node);
	if (name !== null) {
		const fn = templateFunction(node, state, name);
		if (fn) called.add(fn);
	}
	let descriptor;
	let children = node.children;
	if ((node.openingElement || node.type === 'Element') && intrinsicTag(node) === null) {
		const tag = elementName(node);
		descriptor = tag?.type === 'JSXExpressionContainer' ? tag.expression : tag;
		children = componentChildren(node, state);
	} else if (node.type === 'ExportDefaultDeclaration') {
		descriptor = node.declaration;
	} else if (node.type === 'ExportNamedDeclaration' && !node.source && node.exportKind !== 'type') {
		for (const entry of node.declaration?.declarations ?? node.specifiers ?? []) {
			// A destructuring declarator exports parts of its initializer, not the value.
			if (entry.id && entry.id.type !== 'Identifier') continue;
			const local = unwrap(entry.local ?? entry.init);
			// collectComponents classifies an exported function initializer itself.
			if (entry.exportKind === 'type' || FUNCTION_TYPES.has(local?.type)) continue;
			recordDescriptorUse(local, state);
		}
	} else if (node.type === 'CallExpression' && importedHookName(node, state) === 'memo') {
		descriptor = node.arguments[0];
	}
	if (descriptor) recordDescriptorUse(descriptor, state);
	if (Array.isArray(children)) {
		for (const child of children) {
			if (child?.type !== 'JSXExpressionContainer') continue;
			const fn = templateFunction(child.expression, state);
			if (fn) called.add(fn);
		}
	}
}

function attributeBindingKind(identifier, state) {
	const binding = valueBinding(identifier, identifier.name, state);
	if (binding === undefined || binding.resolving) return null;
	if (binding.kind !== undefined) return binding.kind;
	binding.resolving = true;
	binding.kind = attributeExpressionKind(binding.initializer, state);
	binding.resolving = false;
	return binding.kind;
}

// Keep source-level proofs local to this target. Unknown expressions use the
// generic setter; an integration can provide exact checked expression facts.
function attributeExpressionKind(expression, state) {
	const node = unwrap(expression);
	if (node?.type === 'Literal') {
		const kind = typeof node.value;
		return kind === 'string' || kind === 'number' || kind === 'boolean' ? kind : null;
	}
	if (node?.type === 'TemplateLiteral') return 'string';
	if (node?.type === 'Identifier') return attributeBindingKind(node, state);
	if (node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression')
		return 'function';
	if (node?.type === 'ConditionalExpression') {
		const consequent = attributeExpressionKind(node.consequent, state);
		return consequent === attributeExpressionKind(node.alternate, state) ? consequent : null;
	}
	if (node?.type === 'BinaryExpression' && node.operator === '+') {
		return attributeExpressionKind(node.left, state) === 'string' ||
			attributeExpressionKind(node.right, state) === 'string'
			? 'string'
			: null;
	}
	if (node?.type === 'CallExpression' && importedHookName(node, state) === 'useCallback') {
		return attributeExpressionKind(node.arguments?.[0], state) === 'function' ? 'function' : null;
	}
	return null;
}

function encodedKeyExpression(state, prototype, keys, origin) {
	// Key encoding belongs to the adapter. Prototypes and returned keys are
	// opaque: generated code never reads their fields or assumes a string format.
	return call(state, 'valdiKey', [prototype, ...keys], origin);
}

function keyExpression(state, prototype, keys, explicit, origin) {
	const base =
		keys.length === 0 ? undefinedNode() : encodedKeyExpression(state, prototype, keys, origin);
	if (explicit === null) return withOrigin(base, origin);
	return withOrigin(
		b.conditional(
			b.binary('==', explicit, b.literal(null)),
			base,
			encodedKeyExpression(state, prototype, [...keys, explicit], origin),
		),
		origin,
	);
}

function mergedAttributes(entries, state, origin) {
	const component = intrinsicTag(origin) === null;
	const allowRef = !component && state.renderer.capabilities?.includes('host-ref');
	const keyName = allocName(state, '__octaneValdiKey');
	const refName = allocName(state, '__octaneValdiRef');
	const childrenName = allocName(state, '__octaneValdiChildren');
	const propsName = allocName(state, '__octaneValdiProps');
	let expression = b.object(
		entries.map((entry) =>
			entry.name === null
				? b.spread(entry.value)
				: b.prop('init', b.literal(entry.name), entry.value, entry.name === '__proto__'),
		),
	);
	if (state.output === 'ts') {
		// The merged object may have none of the reserved fields, so a spread
		// union need not overlap this optional view. Inspect it through unknown
		// without adding or asserting any required properties.
		expression = b.ts_as(
			b.ts_as(expression, b.ts_keyword_type('unknown', origin), origin),
			b.ts_type_literal(
				['key', 'ref', 'children'].map((name) => ({
					...b.ts_property_signature(
						b.id(name, origin),
						b.ts_type_annotation(b.ts_keyword_type('unknown', origin), origin),
						origin,
					),
					optional: true,
				})),
				origin,
			),
			origin,
		);
	}
	const pattern = b.object_pattern([
		b.prop('init', b.id('key'), b.id(keyName)),
		...(allowRef ? [] : [b.prop('init', b.id('ref'), b.id(refName))]),
		...(component ? [] : [b.prop('init', b.id('children'), b.id(childrenName))]),
		b.rest(b.id(propsName)),
	]);
	const reserved = [];
	if (!allowRef) reserved.push(refName);
	if (!component) reserved.push(childrenName);
	const defined = reserved.map((name) => b.binary('!==', b.id(name), undefinedNode()));
	const prelude = [
		b.const(pattern, expression),
		b.if(
			defined.reduce((left, right) => b.logical('||', left, right)),
			b.block([
				b.throw_error(
					component
						? 'Octane Valdi compiler: spread ref props are not supported yet.'
						: 'Octane Valdi compiler: spread ref/children props are not supported yet.',
				),
			]),
			null,
		),
	];
	return {
		prelude: prelude.map((statement) => withOrigin(statement, origin)),
		key: withOrigin(b.id(keyName), origin),
		props: withOrigin(b.id(propsName), origin),
	};
}

// Native StyleX props supply only style. Check the binding before
// treating the spread as a regular host attribute.
function isStyleXProps(value, state) {
	if (!state.styleXImports || value.type !== 'CallExpression' || value.optional) {
		return false;
	}
	const callee = value.callee;
	const member = callee.type === 'MemberExpression';
	if (member && (callee.computed || callee.optional || callee.property.name !== 'props')) {
		return false;
	}
	const id = member ? callee.object : callee;
	if (
		id.type !== 'Identifier' ||
		state.styleXImports.get(id.name) !== (member ? 'default' : 'props')
	) {
		return false;
	}
	const { nodeScopes, resolveBinding, rootScope } = state.lexical;
	return resolveBinding(nodeScopes.get(id), id.name)?.scope === rootScope;
}

function prepareAttributes(entries, state, origin) {
	const counts = new Map();
	let spread;
	for (const entry of entries) {
		counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
		if (entry.name === null) {
			spread = entry;
		}
	}
	if (spread) {
		if (
			counts.size !== entries.length ||
			counts.has('style') ||
			intrinsicTag(origin) === null ||
			!isStyleXProps(spread.value, state)
		) {
			return {
				...mergedAttributes(entries, state, origin),
				statics: [],
				dynamic: [],
				spread: true,
			};
		}
		spread.name = 'style';
		spread.value = withOrigin(b.member(spread.value, 'style'), spread.origin);
		counts.delete(null);
		counts.set('style', 1);
	}
	// The signal writer binds only the final value of a host attribute.
	let finalWrites = null;
	if (state.readsSignals && counts.size !== entries.length && intrinsicTag(origin) !== null) {
		finalWrites = new Map();
		for (const entry of entries) {
			finalWrites.set(entry.name, entry);
		}
	}
	const hasKey = counts.has('key');
	const prelude = [];
	const statics = [];
	const dynamic = [];
	let key = null;
	for (const entry of entries) {
		if (
			entry.name !== 'key' &&
			entry.name !== 'ref' &&
			counts.get(entry.name) === 1 &&
			isStaticAttribute(entry.value)
		) {
			statics.push(withOrigin(b.literal(entry.name), entry.origin), entry.value);
			continue;
		}
		let value = entry.value;
		if (hasKey) {
			const name = allocName(state, '__octaneValdiAttribute');
			prelude.push(withOrigin(b.const(name, value), entry.origin));
			value = withOrigin(b.id(name), entry.origin);
		}
		if (entry.name === 'key') {
			key = value;
		} else if (finalWrites === null || finalWrites.get(entry.name) === entry) {
			dynamic.push({ ...entry, value, originalValue: entry.value });
		} else if (!hasKey) {
			dynamic.push({ ...entry, value, overwritten: true });
		}
	}
	return { prelude, statics, dynamic, key, spread: false };
}

function setterForAttribute(entry, state) {
	if (entry.name === 'style') return 'setAttributeStyle';
	const value = unwrap(entry.originalValue);
	const literalKind = value?.type === 'Literal' ? typeof value.value : null;
	const kind =
		literalKind === 'boolean' || literalKind === 'number'
			? literalKind
			: (attributeExpressionKind(entry.originalValue, state) ??
				suppliedAttributeKind(entry.originalValue, state));
	// These names have extra work in Valdi's generic writer. Only select a
	// typed writer whose contract includes that same normalization/observation.
	if (
		entry.name === 'ref' ||
		entry.name === '$ref' ||
		entry.name === '$onLayout' ||
		((entry.name === 'class' || entry.name === '$class') && kind !== 'string') ||
		((entry.name === 'onVisibilityChanged' || entry.name === 'onViewportChanged') &&
			kind !== 'function')
	)
		return 'setAttribute';
	if (kind === 'boolean') return 'setAttributeBool';
	if (kind === 'number') return 'setAttributeNumber';
	if (kind === 'string') return 'setAttributeString';
	if (kind === 'function') return 'setAttributeFunction';
	if (kind === 'style') return 'setAttributeStyle';
	return 'setAttribute';
}

function componentExpression(name, state, origin) {
	if (state.componentRuntime) {
		if (name?.type === 'JSXExpressionContainer') {
			if (name.expression.type === 'Literal') {
				throw valdiError(state, name, 'computed component tags require a registered descriptor.');
			}
			return assertNoTemplate(name.expression, state, 'JSX in dynamic component tags');
		}
		if (name?.type === 'JSXMemberExpression' || name?.type === 'MemberExpression') {
			return withOrigin(
				b.member(componentExpression(name.object, state, origin), b.id(name.property.name)),
				name,
			);
		}
		if (name?.type === 'JSXIdentifier' || name?.type === 'Identifier') {
			return withOrigin(b.id(name.name), name);
		}
	}
	if (name?.type !== 'JSXIdentifier' && name?.type !== 'Identifier') {
		throw valdiError(state, origin, 'dynamic component tags are not supported yet.');
	}
	if (!isStableComponent(name, state)) {
		throw valdiError(
			state,
			origin,
			'component tags must name a stable imported or module component.',
		);
	}
	return withOrigin(b.id(name.name), name);
}

function isStableComponent(name, state) {
	if (name?.type !== 'JSXIdentifier' && name?.type !== 'Identifier') {
		return false;
	}
	const lexical = state.lexical;
	const binding = lexical.resolveBinding(
		lexical.nodeScopes.get(name) ?? lexical.rootScope,
		name.name,
	);
	const current = state.currentComponent;
	const selfScope = current?.fn.id
		? lexical.resolveBinding(lexical.nodeScopes.get(current.fn.id) ?? lexical.rootScope, name.name)
				?.scope
		: null;
	return !(
		binding === null ||
		binding === undefined ||
		(binding.scope !== lexical.rootScope &&
			!(current?.name === name.name && binding.scope === selfScope)) ||
		(binding.importSource === null && !state.components.has(name.name))
	);
}

function hoistPrototype(state, method, args, origin) {
	const name = allocName(state, `__octaneValdiPrototype${state.prototypes.length}`);
	state.prototypes.push(withOrigin(b.const(name, writerCall(state, method, args, origin)), origin));
	return withOrigin(b.id(name), origin);
}

function elementName(node) {
	return node.openingElement?.name ?? node.name;
}

function intrinsicTag(node) {
	const name = elementName(node);
	const tag = name?.type === 'JSXIdentifier' || name?.type === 'Identifier' ? name.name : null;
	return typeof tag === 'string' && (/^[a-z]/.test(tag) || tag.includes('-')) ? tag : null;
}

function emitIntrinsicContents(node, state, attrs) {
	const statements = [];
	if (attrs.spread) {
		statements.push(
			withOrigin(
				b.stmt(
					call(
						state,
						state.useSignalWriter ? 'setValdiSignalAttributes' : 'setValdiAttributes',
						[attrs.props],
						node,
					),
				),
				node,
			),
		);
	} else {
		for (const entry of attrs.dynamic) {
			if (entry.overwritten) {
				statements.push(withOrigin(b.stmt(entry.value), entry.origin));
				continue;
			}
			statements.push(
				writerStatement(
					state,
					setterForAttribute(entry, state),
					[b.literal(entry.name), entry.value],
					entry.origin,
				),
			);
		}
	}
	// Valdi matches children within this virtual parent. Its own key already
	// consumed the pending loop path; only loops below it need new key parts.
	const children = node.children ?? [];
	let count = children.length;
	if (state.templateChildren && count > 1) {
		count = 0;
		for (const child of children) {
			if (!isEmptyChild(child, state) && ++count === 2) break;
		}
	}
	statements.push(...emitNodes(children, state, [], false, state.templateChildren && count === 1));
	return statements;
}

function isEmptyChild(node, state) {
	const raw = node?.raw ?? node?.value ?? '';
	return (
		node == null ||
		(node.type === 'JSXText' &&
			(state.renderer.text === 'host'
				? /^[ \t\r\n]*$/.test(raw) && /[\r\n]/.test(raw)
				: /^[ \t\r\n;]*$/.test(raw))) ||
		(node.type === 'JSXExpressionContainer' && node.expression?.type === 'JSXEmptyExpression')
	);
}

// Template children run at the receiving site. Render props must stay callable.
function componentChildren(node, state) {
	let expression = null;
	for (const child of node.children ?? []) {
		if (isEmptyChild(child, state)) continue;
		if (expression || child.type !== 'JSXExpressionContainer') return node.children;
		expression = child;
	}
	if (!expression || !state.templateChildren) return expression;
	const callable =
		soleRenderPropChild([expression]) || templateFunction(expression.expression, state);
	return callable ? expression : node.children;
}

function emitElement(node, state, keys) {
	const name = elementName(node);
	const tag = intrinsicTag(node);
	const intrinsic = tag !== null;
	const dynamicName =
		!intrinsic && state.componentRuntime && !isStableComponent(name, state)
			? allocName(state, '__octaneValdiComponent')
			: null;
	const descriptor = intrinsic ? null : componentExpression(name, state, node);
	const component = dynamicName ? withOrigin(b.id(dynamicName), name) : descriptor;
	const receiver = intrinsic
		? null
		: { name: component, typeArguments: node.openingElement?.typeArguments };
	const entries = attributeEntries(node, state, receiver);
	if (!intrinsic) {
		const children = componentChildren(node, state);
		if (children !== null) {
			const child = Array.isArray(children) ? null : children;
			if (state.componentRuntime) {
				const only = child?.expression ?? null;
				entries.push({
					name: 'children',
					value:
						only !== null
							? componentProp(only, state, receiver, 'children')
							: deferredChildren(emitNodes(children, state, [], false), state, node),
					origin: node,
				});
			} else {
				const fn = unwrap(child?.expression);
				if (!(
					FUNCTION_TYPES.has(fn?.type) ||
					fn?.type === 'Identifier' ||
					fn?.type === 'MemberExpression'
				)) {
					throw valdiError(state, node, 'component children must be a single render callback.');
				}
				entries.push({
					name: 'children',
					value: componentProp(child.expression, state, receiver, 'children'),
					origin: child,
				});
			}
		}
	}
	const attrs = prepareAttributes(entries, state, node);
	const prototypeArgs = intrinsic ? [b.literal(tag)] : [];
	if (attrs.statics.length > 0) prototypeArgs.push(b.array(attrs.statics));
	const prototype = hoistPrototype(
		state,
		intrinsic ? 'makeNodePrototype' : 'makeComponentPrototype',
		prototypeArgs,
		node,
	);
	let key = keyExpression(state, prototype, keys, attrs.key, node);
	const statements = [...attrs.prelude];
	if (intrinsic) {
		if (tag === 'slot' || tag === 'slotted' || tag === 'style') {
			throw valdiError(state, node, `<${tag}> is not supported by the Valdi writer target.`);
		}
		statements.push(writerStatement(state, 'beginRender', [prototype, key], node));
		statements.push(...emitIntrinsicContents(node, state, attrs));
		statements.push(writerStatement(state, 'endRender', [], node.closingElement ?? node));
		return statements;
	}
	if (dynamicName !== null) {
		statements.unshift(withOrigin(b.const(dynamicName, descriptor), node));
		key = keyExpression(state, prototype, [...keys, component], attrs.key, node);
	}
	statements.push(
		writerStatement(
			state,
			'beginComponent',
			[call(state, 'getValdiComponentConstructor', [component], node), prototype, key],
			node,
		),
	);
	if (attrs.spread) {
		statements.push(writerStatement(state, 'setViewModelFull', [attrs.props], node));
	} else {
		for (const entry of attrs.dynamic) {
			statements.push(
				writerStatement(
					state,
					'setViewModelProperty',
					[b.literal(entry.name), entry.value],
					entry.origin,
				),
			);
		}
	}
	statements.push(writerStatement(state, 'endComponent', [], node.closingElement ?? node));
	return statements;
}

function emitSignalRow(nodes, state, keys, origin, readsContext) {
	const prototype = hoistPrototype(state, 'makeComponentPrototype', [], origin);
	const key = keyExpression(state, prototype, keys, null, origin);
	const render = withOrigin(b.arrow([], b.block(emitNodes(nodes, state, keys, false))), origin);
	const helper = readsContext ? 'renderValdiContextSignalRegion' : 'renderValdiSignalRegion';
	return [withOrigin(b.stmt(call(state, helper, [prototype, key, render], origin)), origin)];
}

function emitFor(node, state, keys) {
	if (node.await || node.statementType === 'ForInStatement') {
		throw valdiError(
			state,
			node,
			'only synchronous @for-of is supported.',
			DIAGNOSTIC_CODES.TARGET_FOR_AWAIT_UNSUPPORTED,
		);
	}
	if (!node.key) throw valdiError(state, node, '@for requires an explicit key.');
	if (node.left?.type !== 'VariableDeclaration' || node.left.declarations?.length !== 1) {
		throw valdiError(state, node, '@for requires one item binding.', 'OCTANE_FOR_ITEM_BINDING');
	}
	let declaresSignal = false;
	let readsContext = false;
	walk(node.body, (child) => {
		if (FUNCTION_TYPES.has(child.type)) return false;
		declaresSignal ||= child._octaneValdiSignalDeclaration === true;
		if (child.type !== 'CallExpression') return;
		if (slotHookName(child, state) !== null) {
			throw valdiError(
				state,
				child,
				'hooks directly inside @for are not supported yet; use a child component.',
			);
		}
		readsContext ||= ownerHookName(child, state) === 'useContext';
	});
	const keyName = allocName(state, '__octaneValdiItemKey');
	const indexName = node.index || node.empty ? allocName(state, '__octaneValdiIndex') : null;
	const prefix = [];
	if (node.index) {
		prefix.push(b.const(node.index, b.update('++', b.id(indexName), false)));
	} else if (indexName !== null) {
		prefix.push(b.stmt(b.update('++', b.id(indexName), false)));
	}
	prefix.push(b.const(keyName, assertNoTemplate(node.key, state, '@for keys containing JSX')));
	const row = node.body?.body ?? [];
	const rowKeys = [...keys, withOrigin(b.id(keyName), node.key)];
	const body = b.block([
		...prefix.map((statement) => withOrigin(statement, node)),
		...(state.useSignalWriter && declaresSignal
			? emitSignalRow(row, state, rowKeys, node, readsContext)
			: emitNodes(row, state, rowKeys, false)),
	]);
	const output = [];
	if (indexName !== null) output.push(withOrigin(b.let(indexName, b.literal(0)), node));
	output.push(
		withOrigin(
			b.for_of(node.left, assertNoTemplate(node.right, state, '@for sources containing JSX'), body),
			node,
		),
	);
	if (node.empty) {
		output.push(
			withOrigin(
				b.if(
					b.binary('===', b.id(indexName), b.literal(0)),
					b.block(emitNodes(node.empty.body ?? [], state, keys, false)),
					null,
				),
				node.empty,
			),
		);
	}
	return output;
}

function emitIf(node, state, keys) {
	const alternate = node.alternate;
	return [
		withOrigin(
			b.if(
				assertNoTemplate(node.test, state, '@if conditions containing JSX'),
				b.block(emitNodes(node.consequent?.body ?? [node.consequent], state, keys, false)),
				alternate == null
					? null
					: alternate.type === 'JSXIfExpression'
						? emitIf(alternate, state, keys)[0]
						: b.block(emitNodes(alternate.body ?? [alternate], state, keys, false)),
			),
			node,
		),
	];
}

function emitSwitch(node, state, keys) {
	const test = assertNoTemplate(node.discriminant, state, '@switch conditions containing JSX');
	const cases = node.cases.map((arm) => ({
		...arm,
		test: assertNoTemplate(arm.test, state, '@case conditions containing JSX'),
		consequent: [b.block(emitNodes(arm.consequent, state, keys, false)), b.break],
	}));
	return [withOrigin(b.switch(test, cases), node)];
}

function emitSignalTry(node, state, keys) {
	const arm = (block, params = []) => {
		walk(block, (child) => {
			if (FUNCTION_TYPES.has(child.type)) return false;
			if (child.type === 'CallExpression' && ownerHookName(child, state) !== null) {
				throw valdiError(state, child, 'hooks in @try arms require a child component.');
			}
		});
		return withOrigin(b.arrow(params, b.block(emitNodes(block.body, state, keys, false))), block);
	};
	const prototype = hoistPrototype(state, 'makeComponentPrototype', [], node);
	const key = keyExpression(state, prototype, keys, null, node);
	const handler = node.handler;
	return [
		withOrigin(
			b.stmt(
				call(
					state,
					'renderValdiSignalBoundary',
					[
						prototype,
						key,
						arm(node.block),
						node.pending ? arm(node.pending) : undefinedNode(),
						handler
							? arm(handler.body, [handler.param, handler.resetParam].filter(Boolean))
							: undefinedNode(),
					],
					node,
				),
			),
			node,
		),
	];
}

function isNullishOutput(node, state) {
	const value = unwrap(node);
	return (
		value == null ||
		(value.type === 'Literal' && (value.value === null || typeof value.value === 'boolean')) ||
		(value.type === 'Identifier' &&
			value.name === 'undefined' &&
			state.lexical.resolveBinding(
				state.lexical.nodeScopes.get(value) ?? state.lexical.rootScope,
				value.name,
			) == null) ||
		(value.type === 'UnaryExpression' && value.operator === 'void')
	);
}

function emitRenderable(node, state, keys, onlyChild) {
	const value = unwrap(node);
	if (state.readsSignals && value?.type === 'JSXTryExpression')
		return emitSignalTry(value, state, keys);
	if (isNullishOutput(value, state)) {
		return value?.type === 'UnaryExpression'
			? [withOrigin(b.stmt(assertNoTemplate(value, state, 'JSX inside a void expression')), node)]
			: [];
	}
	if (
		state.textSites &&
		(value?.type === 'ConditionalExpression' ||
			value?.type === 'LogicalExpression' ||
			value?.type === 'ArrayExpression')
	) {
		let template = false;
		walk(value, (child) => {
			if (template) return false;
			if (isTemplate(child)) {
				template = true;
				return false;
			}
		});
		// A scalar expression is one authored site, even when its value chooses
		// different branches. Preserve its normal short-circuit evaluation.
		if (!template) return emitHostText(value, state, keys, node, onlyChild);
		if (value.type === 'ArrayExpression') {
			return value.elements.flatMap((element) =>
				element?.type === 'SpreadElement'
					? emitHostText(
							withOrigin(
								b.array([assertNoTemplate(element, state, 'JSX within a text spread')]),
								element,
							),
							state,
							keys,
							element,
						)
					: emitRenderable(element, state, keys),
			);
		}
	}
	if (value?.type === 'ConditionalExpression') {
		return [
			withOrigin(
				b.if(
					assertNoTemplate(value.test, state, 'conditional JSX tests'),
					b.block(emitRenderable(value.consequent, state, keys)),
					b.block(emitRenderable(value.alternate, state, keys)),
				),
				node,
			),
		];
	}
	if (value?.type === 'LogicalExpression' && value.operator === '&&') {
		if (state.textSites) {
			const name = allocName(state, '__octaneWriterCondition');
			const condition = withOrigin(b.id(name), value.left);
			return [
				withOrigin(
					b.const(name, assertNoTemplate(value.left, state, 'conditional JSX tests')),
					value.left,
				),
				withOrigin(
					b.if(
						condition,
						b.block(emitRenderable(value.right, state, keys)),
						b.block(emitHostText(condition, state, keys, node)),
					),
					node,
				),
			];
		}
		return [
			withOrigin(
				b.if(
					assertNoTemplate(value.left, state, 'conditional JSX tests'),
					b.block(emitRenderable(value.right, state, keys)),
					null,
				),
				node,
			),
		];
	}
	if (value?.type === 'JSXElement' || value?.type === 'Element')
		return emitElement(value, state, keys);
	if (value?.type === 'JSXFragment' || value?.type === 'Fragment')
		return emitNodes(value.children ?? [], state, keys, false);
	if (value?.type === 'JSXForExpression') return emitFor(value, state, keys);
	if (value?.type === 'JSXIfExpression') return emitIf(value, state, keys);
	if (state.componentRuntime && value?.type === 'JSXCodeBlock')
		return [withOrigin(b.block(emitCodeBlock(value, state, keys, false)), value)];
	if (state.componentRuntime && value?.type === 'JSXSwitchExpression')
		return emitSwitch(value, state, keys);
	if (state.componentRuntime && !isTemplate(value)) {
		const body = templateFunction(value, state);
		// A directly rendered helper is called here and never escapes to the writer.
		let child = lowerChildValues(node, state, body);
		if (body && !state.descriptors.has(body)) {
			if (body.params.length !== 0) {
				throw valdiError(state, node, 'call a JSX helper with its arguments before rendering it.');
			}
			child = withOrigin(b.call(child), node);
		}
		return emitHostText(child, state, keys, node, onlyChild);
	}
	if (state.renderer.text === 'host') {
		return emitHostText(assertNoTemplate(node, state, 'JSX within host text'), state, keys, node);
	}
	if (
		value?.type === 'CallExpression' ||
		(value?.type === 'ChainExpression' && value.expression.type === 'CallExpression')
	) {
		// A writer callback emits into the active scope and returns no renderable.
		// Keep rejecting scalar output on targets without host text.
		return [
			withOrigin(
				b.if(
					b.binary('!=', assertNoTemplate(value, state, 'JSX in call arguments'), b.literal(null)),
					b.block([b.throw_error('Octane Valdi compiler: render callbacks must return no value.')]),
					null,
				),
				node,
			),
		];
	}
	throw valdiError(
		state,
		node,
		`unsupported renderable ${value?.type ?? 'value'}; render text with a <label value={...} />.`,
	);
}

function emitHostText(value, state, keys, origin, onlyChild) {
	if (!state.textSites) return [writerStatement(state, 'appendText', [value], origin)];
	const prototype = hoistPrototype(state, 'makeNodePrototype', [b.literal('#text')], origin);
	if (onlyChild) {
		state.usesOnlyText = true;
		return [writerStatement(state, 'renderOnlyText', [prototype, value], origin)];
	}
	const key = keyExpression(state, prototype, keys, null, origin);
	return [writerStatement(state, 'renderText', [prototype, value, key], origin)];
}

function rewriteComponentStatement(node, state, keys, allowReturn) {
	if (node?.type === 'ReturnStatement') {
		if (!allowReturn) {
			throw valdiError(state, node, 'early returns inside template regions are not supported yet.');
		}
		return withOrigin(
			b.block([...emitRenderable(node.argument, state, keys), b.return(null)]),
			node,
		);
	}
	if (!state.componentRuntime && FUNCTION_TYPES.has(node?.type)) {
		return assertNoTemplate(node, state, 'nested component declarations');
	}
	if (node?.type === 'BlockStatement') {
		return { ...node, body: emitNodes(node.body ?? [], state, keys, allowReturn) };
	}
	if (node?.type === 'IfStatement') {
		return {
			...node,
			test: assertNoTemplate(node.test, state, 'JavaScript conditions containing JSX'),
			consequent: rewriteComponentStatement(node.consequent, state, keys, allowReturn),
			alternate: node.alternate
				? rewriteComponentStatement(node.alternate, state, keys, allowReturn)
				: null,
		};
	}
	if (!allowReturn && (node?.type === 'BreakStatement' || node?.type === 'ContinueStatement')) {
		throw valdiError(
			state,
			node,
			'JavaScript jumps inside template regions are not supported yet.',
		);
	}
	// Jumps buried in a try, loop or switch must not skip the enclosing endRender.
	if (
		!allowReturn &&
		state.componentRuntime &&
		node.type.endsWith('Statement') &&
		node.type !== 'ExpressionStatement'
	) {
		lowerArmExitsAst(node, state, (exit) => {
			throw valdiError(state, exit, 'early returns inside template regions are not supported yet.');
		});
	}
	return state.componentRuntime
		? lowerChildValues(node, state)
		: assertNoTemplate(node, state, 'JSX in JavaScript setup');
}

function emitNodes(nodes, state, keys, allowReturn, onlyChild) {
	const output = [];
	for (const node of nodes) {
		if (isEmptyChild(node, state)) continue;
		if (node.type === 'JSXText') {
			if (state.renderer.text === 'ignore') continue;
			if (state.renderer.text === 'host') {
				output.push(...emitHostText(b.literal(node.value), state, keys, node, onlyChild));
				continue;
			}
			throw valdiError(
				state,
				node,
				'authored text children are unsupported; use <label value={...} />.',
			);
		}
		if (
			node.type === 'JSXExpressionContainer' ||
			(state.componentRuntime &&
				node.type === 'ExpressionStatement' &&
				node.expression.type === 'JSXCodeBlock')
		) {
			output.push(...emitRenderable(node.expression, state, keys, onlyChild));
		} else if (isTemplate(node)) {
			output.push(...emitRenderable(node, state, keys));
		} else {
			output.push(rewriteComponentStatement(node, state, keys, allowReturn));
		}
	}
	return output;
}

function usesSelfName(fn, lexical) {
	if (!fn.id) return false;
	const self = lexical.nodeScopes.get(fn.id);
	let used = false;
	walk(fn, (node, parent, key) => {
		if (used) return false;
		if (node.name !== fn.id.name) return;
		const reference =
			node.type === 'Identifier'
				? isIdentifierReference(node, parent, key, lexical)
				: isJsxBindingReference(node, parent, key);
		if (reference)
			used = lexical.resolveBinding(lexical.nodeScopes.get(node), node.name)?.scope === self;
	});
	return used;
}

const PLAIN_COMPONENT_SYNTAX = new Set([
	'JSXCodeBlock',
	'JSXOpeningElement',
	'JSXClosingElement',
	'JSXFragment',
	'JSXOpeningFragment',
	'JSXClosingFragment',
	'JSXIdentifier',
	'JSXText',
	'JSXAttribute',
	'JSXExpressionContainer',
	'JSXEmptyExpression',
	'JSXIfExpression',
	'BlockStatement',
	'ExpressionStatement',
	'ReturnStatement',
	'EmptyStatement',
	'VariableDeclaration',
	'VariableDeclarator',
	'Literal',
	'ConditionalExpression',
	'LogicalExpression',
	'BinaryExpression',
	'UnaryExpression',
	'TemplateLiteral',
	'TemplateElement',
	'ObjectExpression',
	'ArrayExpression',
]);

// Keep collecting reads whenever authored code or a value passed to the writer
// might use signals. Calls, property reads (including getters), spreads and
// opaque handlers deliberately fall back to the signal-aware writer.
function isPlainComponent(fn, state) {
	let plain = true;
	walk(fn, (node, parent, key) => {
		if (!plain) {
			return false;
		}
		if (node.type === 'JSXElement') {
			plain = intrinsicTag(node) !== null;
		} else if (node.type === 'Identifier') {
			if (isIdentifierReference(node, parent, key, state.lexical)) {
				const kind = attributeBindingKind(node, state);
				plain = kind === 'string' || kind === 'number' || kind === 'boolean';
			}
		} else if (node.type === 'Property') {
			plain = node.kind === 'init' && !node.computed && !node.method;
		} else if (node.type !== undefined) {
			plain =
				PLAIN_COMPONENT_SYNTAX.has(node.type) ||
				FUNCTION_TYPES.has(node.type) ||
				TRANSPARENT_EXPRESSIONS.has(node.type);
		}
		return plain;
	});
	return plain;
}

function emitComponent(shape, state) {
	const { fn, name, exportKind } = shape;
	if (fn.async || fn.generator) {
		throw valdiError(
			state,
			fn,
			'async/generator components are not supported yet.',
			'OCTANE_COMPONENT_FUNCTION_KIND',
		);
	}
	for (const parameter of fn.params ?? [])
		assertNoTemplate(parameter, state, 'component parameters');
	const readsSignals = state.readsSignals && !isPlainComponent(fn, state);
	state.currentComponent = shape;
	state.useSignalWriter = readsSignals;
	const statements = writerBody(fn, state);
	state.useSignalWriter = state.readsSignals;
	state.currentComponent = null;
	// A named expression called `name` would shadow the outer branded component
	// inside its own body, breaking recursive <Name /> calls. The raw writer body
	// gets a distinct binding; authored self-references keep the public descriptor.
	const renderName = allocName(state, `__octaneValdiRender${name}`);
	const render = withOrigin(
		b.function(b.id(renderName), fn.params ?? [], b.block(statements), false, fn.typeParameters),
		fn,
	);
	const options = b.object([
		...(state.templateChildren
			? [b.prop('init', b.id('name'), b.literal(fn.id?.name ?? shape.binding?.name ?? 'default'))]
			: []),
		b.prop('init', b.id('hasHooks'), b.literal(hasRenderTimeCalls(fn, state))),
		...(readsSignals ? [b.prop('init', b.id('readsSignals'), b.literal(true))] : []),
	]);
	let initializer = call(state, 'defineValdiComponent', [render, options], fn);
	if (shape.memo && usesSelfName(fn, state.lexical)) {
		// The inner binding interrupts contextual typing from memo<Props>.
		if (state.output === 'ts' && shape.memo.typeArguments && !fn.params[0]?.typeAnnotation) {
			initializer.typeArguments = shape.memo.typeArguments;
		}
		// A named function expression sees the original (unmemoized) component.
		const self = b.id(fn.id.name);
		initializer = b.call(
			b.arrow([], b.block([b.const(self, initializer), b.return(b.id(fn.id.name))])),
		);
	}
	if (shape.initializer !== undefined && (state.output === 'ts' || shape.memo !== undefined)) {
		// Keep the memo call and any authored type constraints around its component.
		const wrap = (node) => {
			if (node === fn) return initializer;
			if (node === shape.memo) {
				const [component, ...rest] = node.arguments;
				return { ...node, arguments: [wrap(component), ...rest] };
			}
			return { ...node, expression: wrap(node.expression) };
		};
		initializer = wrap(shape.initializer);
	}
	const declaration = withOrigin(
		b.const(state.output === 'ts' ? (shape.binding ?? name) : name, initializer),
		fn,
	);
	const output =
		exportKind === 'named'
			? [withOrigin(b.export(declaration), shape.node)]
			: exportKind === 'default'
				? [declaration, withOrigin(b.export_default(b.id(name)), shape.node)]
				: [declaration];
	if (state.output === 'ts') output[0].leadingComments = shape.node.leadingComments;
	return output;
}

/** Lower an authored module and finish it through the shared client pipeline. */
export function compileValdi(
	source,
	filename,
	renderer,
	compileClient,
	options = {},
	parsedAst = null,
) {
	if (
		!renderer ||
		typeof renderer.id !== 'string' ||
		typeof renderer.module !== 'string' ||
		renderer.target !== 'valdi'
	) {
		throw new TypeError('Octane Valdi compiler requires a resolved Valdi renderer.');
	}
	const ast = splitDeclarators(parsedAst ?? parseModule(source, filename));
	const state = {
		filename,
		output: options.output,
		renderer,
		names: new Set(),
		helpers: new Map(),
		jsxFacades: new Map(),
		prototypes: [],
		components: new Map(),
		descriptors: new WeakSet(),
		componentNodes: new Map(),
		currentComponent: null,
		runtimeImports: new Map(),
		styleXImports: null,
		templateDeclarations: null,
		usesOnlyText: false,
		lexical: createLexicalAnalysis(ast),
		bindings: null,
		writerFacts: normalizeWriterFacts(options.valdiWriterFacts, source.length, filename),
		textSites: renderer.capabilities?.includes('host-text-site') === true,
		componentRuntime: renderer.capabilities?.includes('component-runtime') === true,
		templateChildren: renderer.capabilities?.includes('template-children') === true,
		signalsModule: rendererSupportsSignals(renderer) ? renderer.signalsModule : undefined,
		readsSignals:
			(options.nativeReads || options.__signalModuleImport) && rendererSupportsSignals(renderer),
	};
	state.useSignalWriter = state.readsSignals;
	if (state.signalsModule !== undefined && !state.signalsModule.trim()) {
		throw valdiError(state, ast, 'signalsModule must name a signals entry.');
	}
	if (state.templateChildren && !state.componentRuntime) {
		throw valdiError(state, ast, 'template-children requires the component-runtime capability.');
	}
	if (state.signalsModule !== undefined && !state.componentRuntime) {
		throw valdiError(state, ast, 'signal-bindings requires the component-runtime capability.');
	}
	if (state.textSites && renderer.text !== 'host') {
		throw valdiError(state, ast, 'the host-text-site capability requires text: "host".');
	}
	if (state.componentRuntime && !state.textSites) {
		throw valdiError(state, ast, 'the component-runtime capability requires host-text-site.');
	}
	if (options.hmr !== undefined && options.hmr !== false) {
		throw valdiError(state, ast, 'HMR is not supported yet; compile with hmr: false.');
	}
	if (options.profile === true) {
		throw valdiError(
			state,
			ast,
			'Octane profiling is not supported by the Valdi writer target yet.',
		);
	}
	const boundaries = assertRendererBoundaryAnalysis(
		analyzeRendererBoundaries(source, {
			ast,
			filename,
			rendererBoundaries: options.rendererBoundaries,
		}),
	);
	if (boundaries.boundaries.length > 0) {
		throw valdiError(state, ast, 'cross-renderer boundaries are not supported yet.');
	}
	walk(ast, (node) => {
		if (
			(node.type === 'Identifier' || node.type === 'JSXIdentifier') &&
			typeof node.name === 'string'
		)
			state.names.add(node.name);
	});
	validateRuntimeImports(ast, state);
	validateRendererAst(ast, filename, renderer);
	state.bindings = collectValueBindings(ast, state);
	collectComponents(ast, state);
	validateComponentBindings(ast, state);
	const hoisted = [];
	const statements = [];
	for (const node of projectValdiRuntimeImports(ast, renderer, false).body ?? []) {
		const shape = state.componentNodes.get(node);
		// A module initializer such as memo(Row) can precede the declaration of Row.
		const body =
			state.componentRuntime && shape?.fn.type === 'FunctionDeclaration' ? hoisted : statements;
		if (shape !== undefined) body.push(...emitComponent(shape, state));
		else if (state.componentRuntime) body.push(lowerChildValues(node, state));
		else body.push(assertNoTemplate(node, state, 'JSX outside a component'));
	}
	// Hoisted helpers can be passed as values before their declaration. Mark them
	// at the start of their own scope, keeping the original binding and identity.
	if (state.templateDeclarations) {
		walk({ body: statements, hoisted }, (scope) => {
			if (!Array.isArray(scope.body)) return;
			let markers;
			for (const node of scope.body) {
				const fn = node.declaration ?? node;
				if (!state.templateDeclarations.has(fn)) continue;
				const mark = call(state, 'markValdiTemplate', [b.id(fn.id.name)], fn);
				(markers ??= []).push(withOrigin(b.stmt(mark), fn));
			}
			if (markers) scope.body.unshift(...markers);
		});
	}
	const origin = ast.body?.[0] ?? ast;
	const guard = withOrigin(
		b.stmt(call(state, 'assertValdiCompilerAbi', [b.literal(writerAbi(state))], origin)),
		origin,
	);
	const writerPrelude = [...state.jsxFacades].map(([writer, facade]) =>
		withOrigin(b.const(facade, helper(state, writer)), origin),
	);
	const signalsPrelude =
		state.signalsModule !== undefined && (state.readsSignals || ast._octaneSignalDeclarations)
			? [withOrigin(b.stmt(call(state, 'enableValdiSignals', [], origin)), origin)]
			: [];
	const imports = [withOrigin(b.imports([...state.helpers], renderer.module), origin)];
	return compileClient(
		{
			...ast,
			body: [
				...imports,
				...signalsPrelude,
				...writerPrelude,
				...state.prototypes,
				...hoisted,
				...statements,
			],
		},
		guard,
	);
}
