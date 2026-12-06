import { inputValueConstraintType } from '../dom-tables.js';
import {
	createLexicalAnalysis,
	forEachRuntimeAstChild,
	isIdentifierReference,
} from './compile-universal.js';

const ELEMENT_FACTORY_HELPERS = {
	createElement: '__createElement',
	cloneElement: '__cloneElement',
};

const COMPONENT_WRAPPER_IMPORTS = new Set(['memo', 'lazy', 'createContext', 'forwardRef']);
const COMPONENT_SENTINEL_IMPORTS = new Set([
	'Suspense',
	'Activity',
	'ViewTransition',
	'ErrorBoundary',
	'Hydrate',
]);

function unwrapRuntimeExpr(node) {
	let current = node;
	while (
		current &&
		(current.type === 'ParenthesizedExpression' ||
			current.type === 'TSAsExpression' ||
			current.type === 'TSTypeAssertion' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSNonNullExpression')
	) {
		current = current.expression;
	}
	return current;
}

/**
 * Map a classified host/Fragment/dynamic/clone call site's prop flags to the
 * runtime capability installers it requires.
 */
export function collectHostPropCapabilities(kind, hostTag, flags, add) {
	const { spread, key, action, controlAttr, orderedInputProp, autoFocusAttr, ref } = flags;
	if (kind !== 'componentSlot' && (key || spread)) {
		add('enableKeyedDescriptors');
	}
	if (kind === 'component') return;
	if (kind === 'host' || kind === 'dynamic') {
		add('enableHostDescriptors');
		if (
			hostTag === 'input' ||
			(kind === 'dynamic' && (spread || controlAttr || orderedInputProp))
		) {
			add('enableOrderedInputProps');
		}
	} else if (kind === 'clone' && (spread || controlAttr || orderedInputProp)) {
		add('enableOrderedInputProps');
	}
	if (!spread && !action && !controlAttr && !autoFocusAttr && !ref) return;
	if (
		kind !== 'fragment' &&
		(action || spread) &&
		(kind !== 'host' || hostTag === 'form' || hostTag === 'button' || hostTag === 'input')
	) {
		add('enableDescriptorFormActions');
	}
	if (
		kind !== 'fragment' &&
		(controlAttr || spread) &&
		(kind !== 'host' || hostTag === 'input' || hostTag === 'textarea' || hostTag === 'select')
	) {
		add('enableFormControlAttrs');
	}
	if (
		kind !== 'fragment' &&
		autoFocusAttr &&
		(kind !== 'host' ||
			hostTag === 'button' ||
			hostTag === 'input' ||
			hostTag === 'textarea' ||
			hostTag === 'select')
	) {
		add('enableAutoFocusAttr');
	}
	if (kind !== 'host' && kind !== 'componentSlot' && (ref || spread)) {
		add('enableDescriptorFragmentRefs');
	}
}

export function classifyDescriptorPropName(name, flags) {
	if (name === 'key') flags.key = true;
	else if (name === 'action' || name === 'formAction' || name === 'formaction') flags.action = true;
	else if (
		name === 'value' ||
		name === 'checked' ||
		name === 'defaultValue' ||
		name === 'defaultChecked'
	) {
		flags.controlAttr = true;
	} else if (name === 'autoFocus') flags.autoFocusAttr = true;
	else if (name === 'ref') flags.ref = true;
	else {
		const lower = name.toLowerCase();
		if (
			lower === 'name' ||
			lower === 'type' ||
			lower === 'form' ||
			inputValueConstraintType(lower) !== null
		) {
			flags.orderedInputProp = true;
		}
	}
}

function collectObjectPropFlags(node, analysis, flags) {
	const expr = unwrapRuntimeExpr(node);
	if (expr == null) return;
	if (expr.type === 'Literal' && expr.value === null) return;
	if (
		expr.type === 'Identifier' &&
		expr.name === 'undefined' &&
		analysis.resolveBinding(analysis.nodeScopes.get(expr), 'undefined') === null
	) {
		return;
	}
	if (expr.type === 'UnaryExpression' && expr.operator === 'void') return;
	if (expr.type === 'ConditionalExpression') {
		collectObjectPropFlags(expr.consequent, analysis, flags);
		collectObjectPropFlags(expr.alternate, analysis, flags);
		return;
	}
	if (expr.type !== 'ObjectExpression') {
		flags.spread = true;
		return;
	}
	for (const prop of expr.properties || []) {
		if (prop.type === 'SpreadElement') {
			flags.spread = true;
			continue;
		}
		if (prop.type !== 'Property') {
			flags.spread = true;
			continue;
		}
		let name = null;
		if (prop.computed) {
			if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') name = prop.key.value;
		} else if (prop.key?.type === 'Identifier') {
			name = prop.key.name;
		} else if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') {
			name = prop.key.value;
		}
		if (name === null) flags.spread = true;
		else classifyDescriptorPropName(name, flags);
	}
}

function collectPatternIdentifiers(pattern, out) {
	if (!pattern || typeof pattern !== 'object') return;
	switch (pattern.type) {
		case 'Identifier':
			out.push(pattern);
			return;
		case 'RestElement':
			collectPatternIdentifiers(pattern.argument, out);
			return;
		case 'AssignmentPattern':
			collectPatternIdentifiers(pattern.left, out);
			return;
		case 'ArrayPattern':
			for (const el of pattern.elements || []) collectPatternIdentifiers(el, out);
			return;
		case 'ObjectPattern':
			for (const prop of pattern.properties || []) {
				if (prop.type === 'RestElement') collectPatternIdentifiers(prop.argument, out);
				else if (prop.type === 'Property') collectPatternIdentifiers(prop.value, out);
			}
			return;
	}
}

function collectReassignedRootNames(ast, analysis) {
	const reassigned = new Set();
	let hasOpaqueScope = false;
	const mark = (id) => {
		if (id?.type !== 'Identifier') return;
		const binding = analysis.resolveBinding(analysis.nodeScopes.get(id), id.name);
		if (binding?.scope === analysis.rootScope) reassigned.add(id.name);
	};
	const visit = (node, parent, key) => {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'WithStatement') {
			hasOpaqueScope = true;
		} else if (
			node.type === 'Identifier' &&
			node.name === 'eval' &&
			isIdentifierReference(node, parent, key, analysis) &&
			analysis.resolveBinding(analysis.nodeScopes.get(node), 'eval') === null
		) {
			hasOpaqueScope = true;
		} else if (node.type === 'AssignmentExpression') {
			const ids = [];
			collectPatternIdentifiers(node.left, ids);
			for (const id of ids) mark(id);
		} else if (node.type === 'UpdateExpression') {
			mark(node.argument);
		} else if (
			(node.type === 'ForInStatement' || node.type === 'ForOfStatement') &&
			node.left?.type !== 'VariableDeclaration'
		) {
			const ids = [];
			collectPatternIdentifiers(node.left, ids);
			for (const id of ids) mark(id);
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	};
	visit(ast, null, null);
	return { reassigned, hasOpaqueScope };
}

/**
 * Collect root-scope bindings that provably hold a component function or
 * built-in component sentinel (never a host tag string).
 */
export function collectImmutableComponentNames(ast, analysis, octaneLocals) {
	const { reassigned, hasOpaqueScope } = collectReassignedRootNames(ast, analysis);
	const isRootOctaneImport = (id) => {
		if (id?.type !== 'Identifier') return false;
		const binding = analysis.resolveBinding(analysis.nodeScopes.get(id), id.name);
		return binding?.scope === analysis.rootScope && binding.importSource?.value === 'octane';
	};
	const immutableComponents = new Set();
	if (octaneLocals) {
		for (const [local, imported] of octaneLocals) {
			if (COMPONENT_SENTINEL_IMPORTS.has(imported)) immutableComponents.add(local);
		}
	}
	const registerTopLevelDeclaration = (decl) => {
		if (!decl) return;
		if (
			!hasOpaqueScope &&
			(decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
			decl.id?.name &&
			!decl.metadata?.octaneMutableComponent &&
			!reassigned.has(decl.id.name)
		) {
			immutableComponents.add(decl.id.name);
		} else if (decl.type === 'VariableDeclaration' && decl.kind === 'const') {
			for (const declarator of decl.declarations || []) {
				if (declarator.id?.type !== 'Identifier') continue;
				const init = unwrapRuntimeExpr(declarator.init);
				if (!init) continue;
				if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
					immutableComponents.add(declarator.id.name);
				} else if (
					init.type === 'CallExpression' &&
					init.optional !== true &&
					init.callee?.type === 'Identifier' &&
					octaneLocals &&
					COMPONENT_WRAPPER_IMPORTS.has(octaneLocals.get(init.callee.name)) &&
					isRootOctaneImport(init.callee)
				) {
					immutableComponents.add(declarator.id.name);
				}
			}
		}
	};
	for (const statement of ast.body || []) {
		if (
			statement.type === 'ExportNamedDeclaration' ||
			statement.type === 'ExportDefaultDeclaration'
		)
			registerTopLevelDeclaration(statement.declaration);
		else registerTopLevelDeclaration(statement);
	}
	return immutableComponents;
}

/**
 * Find direct calls to module-scope `createElement` / `cloneElement` imported
 * from `'octane'`, and compute the minimal set of descriptor capability
 * installers their static types and props can ever require.
 *
 * Read-only on the parsed AST; callers own the rewrite.
 */
export function findSpecializedElementCalls(ast, { skip } = {}) {
	const factories = new Map();
	const octaneLocals = new Map();
	for (const statement of ast.body || []) {
		if (
			statement.type !== 'ImportDeclaration' ||
			statement.source?.value !== 'octane' ||
			statement.importKind === 'type'
		) {
			continue;
		}
		for (const specifier of statement.specifiers || []) {
			if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue;
			const imported = specifier.imported?.name ?? specifier.imported?.value;
			const local = specifier.local?.name;
			if (!local || typeof imported !== 'string') continue;
			octaneLocals.set(local, imported);
			if (Object.hasOwn(ELEMENT_FACTORY_HELPERS, imported)) factories.set(local, imported);
		}
	}
	if (factories.size === 0) return { callees: [], capabilities: new Set() };

	const analysis = createLexicalAnalysis(ast);
	const isRootOctaneImport = (id, expected) => {
		if (id?.type !== 'Identifier') return false;
		if (expected !== undefined && octaneLocals.get(id.name) !== expected) return false;
		const binding = analysis.resolveBinding(analysis.nodeScopes.get(id), id.name);
		return binding?.scope === analysis.rootScope && binding.importSource?.value === 'octane';
	};
	const immutableComponents = collectImmutableComponentNames(ast, analysis, octaneLocals);

	const capabilities = new Set();
	const addCapability = (name) => capabilities.add(name);
	const classifyTypeArg = (node, flags) => {
		const expr = unwrapRuntimeExpr(node);
		if (!expr) {
			collectHostPropCapabilities('dynamic', null, flags, addCapability);
			return;
		}
		if (expr.type === 'ConditionalExpression') {
			classifyTypeArg(expr.consequent, flags);
			classifyTypeArg(expr.alternate, flags);
			return;
		}
		if (expr.type === 'Literal' && typeof expr.value === 'string') {
			collectHostPropCapabilities('host', expr.value.toLowerCase(), flags, addCapability);
			return;
		}
		if (expr.type === 'TemplateLiteral' && (expr.expressions?.length ?? 0) === 0) {
			const cooked = expr.quasis?.[0]?.value?.cooked;
			if (typeof cooked === 'string') {
				collectHostPropCapabilities('host', cooked.toLowerCase(), flags, addCapability);
				return;
			}
		}
		if (expr.type === 'FunctionExpression' || expr.type === 'ArrowFunctionExpression') {
			collectHostPropCapabilities('component', null, flags, addCapability);
			return;
		}
		if (expr.type === 'Identifier') {
			const binding = analysis.resolveBinding(analysis.nodeScopes.get(expr), expr.name);
			if (binding?.scope === analysis.rootScope) {
				if (
					octaneLocals.get(expr.name) === 'Fragment' &&
					binding.importSource?.value === 'octane'
				) {
					collectHostPropCapabilities('fragment', null, flags, addCapability);
					return;
				}
				if (immutableComponents.has(expr.name)) {
					collectHostPropCapabilities('component', null, flags, addCapability);
					return;
				}
			}
		}
		collectHostPropCapabilities('dynamic', null, flags, addCapability);
	};

	const callees = [];
	let opaque = false;
	const visit = (node, parent, key, skipped) => {
		if (!node || typeof node !== 'object') return;
		if (skip?.(node)) skipped = true;
		if (node.type === 'WithStatement') {
			opaque = true;
			return;
		}
		if (
			node.type === 'Identifier' &&
			node.name === 'eval' &&
			isIdentifierReference(node, parent, key, analysis) &&
			analysis.resolveBinding(analysis.nodeScopes.get(node), 'eval') === null
		) {
			opaque = true;
			return;
		}
		if (
			!skipped &&
			node.type === 'CallExpression' &&
			node.optional !== true &&
			node.callee?.type === 'Identifier'
		) {
			const factory = factories.get(node.callee.name);
			if (factory !== undefined && isRootOctaneImport(node.callee, factory)) {
				const args = node.arguments || [];
				if (
					args.length >= 1 &&
					args[0].type !== 'SpreadElement' &&
					(args.length < 2 || args[1].type !== 'SpreadElement')
				) {
					const flags = {
						spread: false,
						key: false,
						action: false,
						controlAttr: false,
						orderedInputProp: false,
						autoFocusAttr: false,
						ref: false,
					};
					if (args.length >= 2) collectObjectPropFlags(args[1], analysis, flags);
					if (factory === 'createElement') classifyTypeArg(args[0], flags);
					else collectHostPropCapabilities('clone', null, flags, addCapability);
					callees.push({ callee: node.callee, helper: ELEMENT_FACTORY_HELPERS[factory] });
				}
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey, skipped));
	};
	visit(ast, null, null, false);
	return opaque ? { callees: [], capabilities: new Set() } : { callees, capabilities };
}
