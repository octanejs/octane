/** Explicit presentation views share authored SSR markup with a renderer-free program. */
import { builders as b, strongHash } from '@tsrx/core';
import {
	createLexicalAnalysis,
	forEachRuntimeAstChild,
	isJsxBindingReference,
} from './compile-universal.js';
import { inheritHookMemoOrigin } from './inline-hook-memo.js';
import {
	ATTRIBUTE_ALIASES,
	BOOLEAN_ATTR_PROPS,
	MUST_USE_PROPERTY_PROPS,
	MATHML_ONLY_TAGS,
	POSITIVE_NUMERIC_ATTR_PROPS,
	SVG_ONLY_TAGS,
	VOID_ELEMENTS,
	isUnitlessStyleProp,
	isEnumeratedBooleanAttr,
	isSvgBooleanAttr,
	hyphenateStyleName,
} from '../dom-tables.js';
import {
	invalidHtmlNestingWithAncestor,
	invalidHtmlNestingWithParent,
} from '../html-tree-validation.js';
import { shouldSanitizeURLAttribute } from '../sanitize-url.js';
import { fixedBindingProps } from './dom-binding-fixed-props.js';
import {
	canHandoffTextareaView,
	isLayoutText,
	needsBindingProgram,
	planBindingProgram,
} from './dom-binding-program.js';
import {
	DOM_BINDING_DIRECTIVE as DIRECTIVE,
	isDomBindingDirective as isDirective,
} from './dom-binding-directive.js';
import {
	parseDomBindingRequest,
	formatDomBindingRequest,
	DOM_BINDINGS_QUERY,
	DOM_BINDINGS_MOUNT_QUERY,
	HYDRATE_ISLAND_RENDERER_QUERY,
} from './dom-binding-request.js';
import { hydrateBoundaryRequest } from './hydrate-boundaries.js';

export { DOM_BINDINGS_QUERY, DOM_BINDINGS_MOUNT_QUERY } from './dom-binding-request.js';
export const DOM_BINDING_COMPILER_ABI_VERSION = 1;
const MARKER = 'data-octane-bindings';
const NODE_MARKER = 'data-octane-binding-node';
// Scalar native channels a closed rest may hand to the renderer's host writer.
const CONDITIONAL_REST_ATTRIBUTES = new Set([
	'disabled',
	'hidden',
	'type',
	'command',
	'commandfor',
	'popovertarget',
	'popovertargetaction',
]);
const SKIP = new Set([
	'loc',
	'start',
	'end',
	'range',
	'metadata',
	'parent',
	'comments',
	'leadingComments',
	'trailingComments',
	'innerComments',
	'typeAnnotation',
	'typeParameters',
]);
const UNWRAP = new Set([
	'TSAsExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'ParenthesizedExpression',
]);
const FORBIDDEN_TAGS = new Set([
	'script',
	'style',
	'template',
	'noscript',
	'title',
	'desc',
	'meta',
	'link',
	'base',
	'head',
	'math',
	'foreignObject',
	'iframe',
	'object',
	'embed',
	'plaintext',
	'xmp',
]);
const FORBIDDEN_ATTRS = new Set([
	'ref',
	'key',
	'children',
	'dangerouslysetinnerhtml',
	'innerhtml',
	'innertext',
	'textcontent',
	'suppresshydrationwarning',
	'suppressnativechangewarning',
	'is',
	'slot',
	'download',
	'capture',
	MARKER,
	NODE_MARKER,
]);
// React's numeric props remove a value that is not a number. The binding runtime
// matches them by lowercase name, which every HTML name has here. An SVG spelling
// such as `rowSpan`, which the renderer still treats as numeric, stays unsupported.
const NUMERIC_ATTRS = new Set(['rowspan', 'start']);

function forbiddenAttribute(name, lower) {
	return FORBIDDEN_ATTRS.has(lower) || (name !== lower && NUMERIC_ATTRS.has(lower));
}
// Initial form state and submission identity stay with normal SSR/native owners.
// A presentation binding must not reset a user's edit or change its form owner.
const EXTERNAL_ATTRS = new Set([
	'autofocus',
	'value',
	'checked',
	'defaultvalue',
	'defaultchecked',
	'selected',
	'action',
	'formaction',
	'formmethod',
	'formenctype',
	'formtarget',
]);
const FORM_HOSTS = new Set(['input', 'textarea', 'select', 'button', 'option', 'optgroup', 'form']);

function externalAttribute(tag, name) {
	return (
		// A button's value and a list item's ordinal are attributes, not form state.
		(EXTERNAL_ATTRS.has(name) && !(name === 'value' && (tag === 'button' || tag === 'li'))) ||
		(MUST_USE_PROPERTY_PROPS.has(name) && !(tag === 'button' && name === 'value')) ||
		POSITIVE_NUMERIC_ATTR_PROPS.has(name) ||
		(FORM_HOSTS.has(tag) &&
			(name === 'name' ||
				name === 'id' ||
				name === 'form' ||
				name === 'multiple' ||
				(tag === 'input' && (name === 'type' || name === 'list')) ||
				(tag === 'form' && ['id', 'method', 'enctype', 'target', 'accept-charset'].includes(name))))
	);
}

function bindingKind(tag, name, raw) {
	return name === 'class'
		? 'class'
		: name === 'style'
			? 'styleAttribute'
			: shouldSanitizeURLAttribute(tag, name)
				? 'url'
				: name.startsWith('aria-') ||
					  name.startsWith('data-') ||
					  name === 'value' ||
					  isEnumeratedBooleanAttr(name.toLowerCase()) ||
					  isSvgBooleanAttr(raw)
					? 'aria'
					: BOOLEAN_ATTR_PROPS.has(name.toLowerCase())
						? 'boolean'
						: 'attr';
}
// URL sinks with an existing native sanitizer can be projected. Other URL
// shapes remain static or externally owned rather than inventing a policy.
const URL_ATTRS = new Set([
	'src',
	'href',
	'xlink:href',
	'srcset',
	'imagesrcset',
	'poster',
	'cite',
	'background',
	'data',
	'ping',
	'archive',
	'codebase',
]);

function error(filename, node, message) {
	const error = new Error(
		`Octane DOM bindings (${filename}:${node?.loc?.start?.line ?? 1}): ${message}`,
	);
	error.code = 'OCTANE_DOM_BINDINGS';
	throw error;
}

export function domBindingExportFromId(id) {
	return parseDomBindingRequest(id)?.exportName ?? null;
}

function walk(node, visit, parent = null, key = null) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) walk(child, visit, parent, key);
		return;
	}
	if (typeof node.type !== 'string') return;
	if (visit(node, parent, key) === false) return;
	for (const [childKey, child] of Object.entries(node)) {
		if (!SKIP.has(childKey)) walk(child, visit, node, childKey);
	}
}

function mapCow(node, replacements) {
	if (!node || typeof node !== 'object') return node;
	if (replacements.has(node)) return replacements.get(node);
	if (Array.isArray(node)) {
		let result = null;
		for (let index = 0; index < node.length; index++) {
			const next = mapCow(node[index], replacements);
			if (result === null && next !== node[index]) result = node.slice(0, index);
			if (result !== null && next !== null) result.push(next);
		}
		return result ?? node;
	}
	let result = null;
	for (const [key, child] of Object.entries(node)) {
		if (SKIP.has(key)) continue;
		const next = mapCow(child, replacements);
		if (next !== child) {
			result ??= { ...node };
			result[key] = next;
		}
	}
	return result ?? node;
}

function unwrap(node) {
	while (UNWRAP.has(node?.type)) node = node.expression;
	return node;
}

function statements(fn) {
	return Array.isArray(fn.body?.body) ? fn.body.body : [];
}

function attrName(attr) {
	const name = attr.name;
	return name?.type === 'JSXNamespacedName'
		? `${name.namespace.name}:${name.name.name}`
		: (name?.name ?? name);
}

function attrValueForBinding(attr) {
	return attr.value === null
		? b.literal(true)
		: unwrap(attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value);
}

function importedBindings(ast) {
	const imports = new Map();
	for (const declaration of ast.body) {
		if (declaration.type !== 'ImportDeclaration' || declaration.importKind === 'type') continue;
		for (const specifier of declaration.specifiers ?? []) {
			if (specifier.importKind === 'type') continue;
			imports.set(specifier.local.name, {
				declaration,
				specifier,
				source: declaration.source.value,
				imported: specifier.imported?.name ?? specifier.imported?.value ?? null,
			});
		}
	}
	return imports;
}

function importedProjectionCall(node, imports, lexical, parameterScope) {
	const callee = unwrap(node?.callee);
	let importedRoot = callee;
	while (importedRoot?.type === 'MemberExpression' && !importedRoot.computed)
		importedRoot = unwrap(importedRoot.object);
	const namespace =
		importedRoot !== callee &&
		importedRoot?.type === 'Identifier' &&
		imports.get(importedRoot.name)?.specifier.type === 'ImportNamespaceSpecifier'
			? importedRoot
			: null;
	const reference = namespace ?? callee;
	const imported = reference?.type === 'Identifier' ? imports.get(reference.name) : null;
	return (
		imported != null &&
		lexical.resolveBinding(lexical.nodeScopes.get(reference) ?? parameterScope, reference.name)
			?.scope === lexical.rootScope &&
		!/^use(?:[A-Z]|$)/.test(namespace ? callee.property.name : (imported.imported ?? '')) &&
		imported.source !== 'octane' &&
		!imported.source.startsWith('octane/')
	);
}

function nativeProjectionReference(node, imports, lexical, parameterScope) {
	if (
		node.type !== 'CallExpression' ||
		node.optional ||
		node.arguments.some((argument) => argument.type === 'SpreadElement')
	)
		return null;
	const callee = unwrap(node.callee);
	const member = callee?.type === 'MemberExpression' && !callee.computed && !callee.optional;
	const reference = member ? unwrap(callee.object) : callee;
	if (reference?.type !== 'Identifier') return null;
	const binding = lexical.resolveBinding(
		lexical.nodeScopes.get(reference) ?? parameterScope,
		reference.name,
	);
	if (
		binding === null &&
		((!member && reference.name === 'String' && node.arguments.length <= 1) ||
			(member && reference.name === 'Math' && callee.property.name === 'min'))
	)
		return reference;
	const imported = imports.get(reference.name);
	return binding?.scope === lexical.rootScope &&
		imported?.source === 'octane/signals' &&
		node.arguments.length === 1 &&
		(member
			? imported.specifier.type === 'ImportNamespaceSpecifier' &&
				callee.property.name === 'isSignalHandle'
			: imported.imported === 'isSignalHandle')
		? reference
		: null;
}

function projectionFactoryConfiguration(expression, imports, lexical, parameterScope) {
	const value = unwrap(expression);
	return value?.type === 'CallExpression' &&
		!value.optional &&
		value.arguments.length === 1 &&
		unwrap(value.arguments[0])?.type === 'ObjectExpression' &&
		importedProjectionCall(value, imports, lexical, parameterScope)
		? unwrap(value.arguments[0])
		: null;
}

function expressionProjection(node) {
	return (
		node?.type === 'ArrowFunctionExpression' &&
		!node.async &&
		node.body.type !== 'BlockStatement' &&
		node.params.every((param) => param.type === 'Identifier')
	);
}

function importedReadReceiver(input, imports, lexical, parameterScope, seen = new Set()) {
	const node = unwrap(input);
	if (node?.type === 'ChainExpression')
		return importedReadReceiver(node.expression, imports, lexical, parameterScope, seen);
	if (['MemberExpression', 'OptionalMemberExpression'].includes(node?.type))
		return importedReadReceiver(node.object, imports, lexical, parameterScope, seen);
	if (node?.type !== 'Identifier') return false;
	const binding = lexical.resolveBinding(lexical.nodeScopes.get(node) ?? parameterScope, node.name);
	if (binding?.scope === lexical.rootScope) return imports.has(node.name);
	const declaration = lexical.domBindingLocalDeclaration?.(node);
	if (!declaration || seen.has(declaration)) return false;
	return importedReadReceiver(
		declaration.init,
		imports,
		lexical,
		parameterScope,
		new Set([...seen, declaration]),
	);
}

/** `get()` or `latest(fallback)` on a member receiver; other calls are not signal reads. */
function signalReadName(node) {
	const callee = unwrap(node?.callee);
	if (
		(node?.type !== 'CallExpression' && node?.type !== 'OptionalCallExpression') ||
		!['MemberExpression', 'OptionalMemberExpression'].includes(callee?.type) ||
		node.arguments.some((argument) => argument.type === 'SpreadElement')
	)
		return null;
	const name = callee.computed ? callee.property?.value : callee.property?.name;
	return (name === 'get' && node.arguments.length === 0) ||
		(name === 'latest' && node.arguments.length <= 1)
		? name
		: null;
}

/**
 * `useLayoutEffect(callback, [])` or `useEffect(callback, [])` in a binding
 * view's setup. The explicit empty array is required: an omitted array would
 * be inferred, and a non-empty one would ask for updates a binding never runs.
 */
function isMountEffectShape(statement) {
	const call = statement?.type === 'ExpressionStatement' ? unwrap(statement.expression) : null;
	const callee = unwrap(call?.callee);
	return (
		call?.type === 'CallExpression' &&
		!call.optional &&
		callee?.type === 'Identifier' &&
		(callee.name === 'useLayoutEffect' || callee.name === 'useEffect') &&
		call.arguments.length === 2 &&
		['ArrowFunctionExpression', 'FunctionExpression'].includes(unwrap(call.arguments[0])?.type) &&
		!unwrap(call.arguments[0]).async &&
		!unwrap(call.arguments[0]).generator &&
		unwrap(call.arguments[1])?.type === 'ArrayExpression' &&
		unwrap(call.arguments[1]).elements.length === 0
	);
}

// Fixed-prop folding copies calls while retaining their authored source ranges.
function bindingReadOrigin(node) {
	return node.start == null || node.end == null ? node : `${node.type}:${node.start}:${node.end}`;
}

// The directive asserts imported projections are pure. Obvious writes, ambient
// reads, hooks and arbitrary calls remain diagnostics instead of silent one-shot work.
function assertProjection(
	expression,
	filename,
	imports,
	lexical,
	parameterScope,
	constants = new Set(),
) {
	const configuration =
		constants.size > 0
			? projectionFactoryConfiguration(expression, imports, lexical, parameterScope)
			: null;
	const configurationArrows = configuration ? new Set() : null;
	const collectConfiguration = (object) => {
		for (const property of object.properties) {
			if (
				property.type !== 'Property' ||
				property.kind !== 'init' ||
				property.method ||
				property.computed
			)
				continue;
			const value = unwrap(property.value);
			if (expressionProjection(value)) {
				configurationArrows.add(value);
				// Providers own invocation of these deferred projections, including
				// calls beneath an already subscribed attribute computation.
				lexical.domBindingReadExclusions.add(value);
			} else if (value?.type === 'ObjectExpression') collectConfiguration(value);
		}
	};
	if (configuration) collectConfiguration(configuration);
	const factoryProjection = (callee) => {
		const path = [];
		let receiver = callee;
		while (receiver?.type === 'MemberExpression' && !receiver.computed && !receiver.optional) {
			path.unshift(receiver.property.name);
			receiver = unwrap(receiver.object);
		}
		if (
			path.length === 0 ||
			/^use(?:[A-Z]|$)/.test(path.at(-1)) ||
			receiver?.type !== 'Identifier' ||
			lexical.resolveBinding(lexical.nodeScopes.get(receiver) ?? parameterScope, receiver.name)
				?.scope !== lexical.rootScope
		)
			return false;
		let value = projectionFactoryConfiguration(
			lexical.domBindingConstants?.get(receiver.name)?.init,
			imports,
			lexical,
			parameterScope,
		);
		for (const name of path) {
			if (
				name === '__proto__' ||
				value?.type !== 'ObjectExpression' ||
				value.properties.some((property) => property.type !== 'Property' || property.computed)
			)
				return false;
			const members = value.properties.filter(
				(property) => (property.key.name ?? property.key.value) === name,
			);
			if (members.length !== 1 || members[0].kind !== 'init' || members[0].method) return false;
			value = unwrap(members[0].value);
		}
		// The directive requires the provider to preserve its pure projections;
		// this is an author/provider assertion, not an analysis of imported code.
		// A result grants no arbitrary methods: the exact static member must come
		// from a checked projection in the immutable literal configuration.
		return expressionProjection(value);
	};
	// Like imported projections, these native reads rely on the directive's
	// immutable-props/import contract. A string result cast does not admit arbitrary
	// methods: every call in a chain must independently satisfy this boundary.
	const readReceiver = (input) => {
		let receiver = unwrap(input);
		if (receiver?.type === 'ChainExpression') return readReceiver(receiver.expression);
		if (receiver?.type === 'LogicalExpression')
			return readReceiver(receiver.left) && readReceiver(receiver.right);
		if (receiver?.type === 'ConditionalExpression')
			return readReceiver(receiver.consequent) && readReceiver(receiver.alternate);
		if (receiver?.type === 'Literal') return typeof receiver.value === 'string';
		if (['CallExpression', 'OptionalCallExpression'].includes(receiver?.type))
			return readMethod(receiver);
		while (['MemberExpression', 'OptionalMemberExpression'].includes(receiver?.type))
			receiver = unwrap(receiver.object);
		if (receiver?.type !== 'Identifier') return false;
		const binding = lexical.resolveBinding(
			lexical.nodeScopes.get(receiver) ?? parameterScope,
			receiver.name,
		);
		return binding != null && (binding.scope !== lexical.rootScope || imports.has(receiver.name));
	};
	const readMethod = (node) => {
		const callee = unwrap(node?.callee);
		const read = signalReadName(node);
		const sampled =
			read === 'get' ||
			// A latest read is subscribed, so only an imported handle may supply it.
			(read === 'latest' && importedReadReceiver(callee.object, imports, lexical, parameterScope));
		if (
			!['MemberExpression', 'OptionalMemberExpression'].includes(callee?.type) ||
			(!sampled &&
				(callee.computed ||
					!['includes', 'find', 'trim', 'slice', 'toUpperCase'].includes(callee.property.name)))
		)
			return false;
		return readReceiver(callee.object);
	};
	const nativeReferences = new Set();
	walk(expression, (node, parent, key) => {
		if (node.type.startsWith('TS') && !UNWRAP.has(node.type)) return false;
		if (
			[
				'AssignmentExpression',
				'UpdateExpression',
				'AwaitExpression',
				'YieldExpression',
				'NewExpression',
				'TaggedTemplateExpression',
			].includes(node.type) ||
			(configurationArrows !== null &&
				['ThisExpression', 'Super', 'MetaProperty', 'ImportExpression'].includes(node.type)) ||
			(['FunctionExpression', 'ArrowFunctionExpression'].includes(node.type) &&
				!configurationArrows?.has(node) &&
				!(
					key === 'arguments' &&
					readMethod(parent) &&
					['includes', 'find'].includes(unwrap(parent.callee)?.property?.name) &&
					node.body.type !== 'BlockStatement' &&
					!node.async &&
					node.params.every((param) => param.type === 'Identifier')
				)) ||
			(node.type === 'UnaryExpression' && node.operator === 'delete') ||
			/^JSX/.test(node.type)
		)
			error(filename, node, 'a binding value must be a pure props projection');
		if (isRuntimeReference(node, lexical, parent, key)) {
			const binding = lexical.resolveBinding(
				lexical.nodeScopes.get(node) ?? lexical.rootScope,
				node.name,
			);
			if (
				binding === null &&
				!nativeReferences.has(node) &&
				!['undefined', 'NaN', 'Infinity'].includes(node.name)
			) {
				error(
					filename,
					node,
					`ambient value ${JSON.stringify(node.name)} is not a props projection`,
				);
			}
			if (binding?.scope === lexical.rootScope && !imports.has(node.name)) {
				const declaration = lexical.domBindingConstants?.get(node.name);
				if (!declaration)
					error(
						filename,
						node,
						'move module-local values into props or an imported pure projection',
					);
				if (constants.has(node.name))
					error(filename, node, 'cyclic binding constants are not supported');
				assertProjection(
					declaration.init,
					filename,
					imports,
					lexical,
					parameterScope,
					new Set([...constants, node.name]),
				);
			}
			if (lexical.domBindingCallback?.(node))
				error(filename, node, 'local callbacks are supported only as native adapters');
		}
		if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
			const callee = unwrap(node.callee);
			const native = nativeProjectionReference(node, imports, lexical, parameterScope);
			if (native) nativeReferences.add(native);
			if (
				native ||
				node.metadata?.octaneNativeSignalRead ||
				readMethod(node) ||
				importedProjectionCall(node, imports, lexical, parameterScope) ||
				factoryProjection(callee)
			) {
				const read = signalReadName(node);
				if (read !== null) {
					const reads = importedReadReceiver(callee.object, imports, lexical, parameterScope)
						? lexical.domBindingImportedReads
						: lexical.domBindingSourceSamples;
					reads.add(bindingReadOrigin(node));
				}
				return;
			}
			error(
				filename,
				node,
				'calls in bindings must be imported pure projections, not hooks or live accessors',
			);
		}
	});
}

function bindingParameterNames(parameter, filename) {
	if (parameter?.type !== 'ObjectPattern') return [parameter?.name ?? null];
	return parameter.properties.map((property, index) => {
		if (
			property.type === 'RestElement' &&
			property.argument.type === 'Identifier' &&
			index === parameter.properties.length - 1
		)
			return property.argument.name;
		const value = property.value;
		const binding = value?.type === 'AssignmentPattern' ? value.left : value;
		if (
			property.type !== 'Property' ||
			property.kind !== 'init' ||
			property.method ||
			property.computed ||
			!['Identifier', 'Literal'].includes(property.key.type) ||
			binding?.type !== 'Identifier' ||
			(value.type === 'AssignmentPattern' &&
				(value.right.type !== 'Literal' ||
					(value.right.value !== null &&
						!['string', 'number', 'boolean'].includes(typeof value.right.value))))
		)
			error(
				filename,
				property,
				'binding props support only flat static names, literal defaults, and rest',
			);
		return binding.name;
	});
}

function bindingRender(fn, filename, required = true) {
	const body = statements(fn);
	const offset = isDirective(body[0]) ? 1 : 0;
	if (required && offset === 0) error(filename, fn, `place '${DIRECTIVE}' first in the view body`);
	const render =
		fn.body.type === 'JSXCodeBlock'
			? fn.body.render
			: body.at(-1)?.type === 'ReturnStatement'
				? unwrap(body.at(-1).argument)
				: null;
	const setup = body.slice(offset, fn.body.type === 'JSXCodeBlock' ? undefined : -1);
	if (
		!setup.every(
			(statement) =>
				isMountEffectShape(statement) ||
				(statement.type === 'VariableDeclaration' &&
					statement.kind === 'const' &&
					statement.declarations.every((decl) => decl.id.type === 'Identifier' && decl.init)),
		)
	)
		error(
			filename,
			fn,
			'binding setup supports only pure const aliases and mount-only effects before its output',
		);
	if (
		!render ||
		fn.async ||
		fn.generator ||
		fn.params.length > 1 ||
		(fn.params.length === 1 && !['Identifier', 'ObjectPattern'].includes(fn.params[0].type))
	) {
		error(
			filename,
			fn,
			'a binding view takes at most one ordinary props parameter and needs one template output, without early returns',
		);
	}
	bindingParameterNames(fn.params[0], filename);
	return render;
}

/** A view's setup `const` declarations by name, with the scope each one binds in. */
function bindingSetup(fn, lexical) {
	return new Map(
		statements(fn)
			.filter((statement) => statement.type === 'VariableDeclaration')
			.flatMap((statement) => statement.declarations)
			.map((declaration) => [
				declaration.id.name,
				{
					scope: lexical.resolveBinding(
						lexical.nodeScopes.get(declaration.id) ?? lexical.nodeScopes.get(fn.body),
						declaration.id.name,
					)?.scope,
					declaration,
				},
			]),
	);
}

function bindingRestSpreads(fn, render, props, lexical, filename) {
	const parameter = fn.params[0];
	const rest =
		parameter?.type === 'ObjectPattern'
			? parameter.properties.find((property) => property.type === 'RestElement')?.argument
			: null;
	if (!rest) return { render, hasRest: false };
	const scope = lexical.resolveBinding(lexical.nodeScopes.get(rest), rest.name)?.scope;
	const consumed = new Set(
		parameter.properties
			.filter((property) => property.type === 'Property')
			.map((property) => String(property.key.name ?? property.key.value)),
	);
	const keys = props?.filter((name) => !consumed.has(name));
	const replacements = new Map();
	const sites = new Map();
	let nextSite = 0;
	// Takeover hands only these closed native rest channels to the renderer's
	// transactional host writer. Child components prove their own channels.
	const conditionalKeys = keys?.every(
		(name) =>
			name === 'ref' ||
			/^on[A-Z]/.test(name) ||
			/^(?:aria|data)-[a-z][a-z0-9-]*$/.test(name) ||
			CONDITIONAL_REST_ATTRIBUTES.has(name),
	);
	let conditional = keys !== undefined;
	let hasRest = false;
	walk(render, (node) => {
		if (
			['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)
		)
			return false;
		if (!['JSXElement', 'Element'].includes(node.type)) return;
		const tag = node.openingElement?.name?.name ?? node.id?.name;
		const native = /^[a-z]/.test(tag ?? '');
		const attributes = node.openingElement?.attributes ?? node.attributes ?? [];
		const nativeSites = [];
		let spread = 0;
		for (const attribute of attributes) {
			if (!['JSXSpreadAttribute', 'SpreadAttribute'].includes(attribute.type)) continue;
			const ordinal = spread++;
			const value = unwrap(attribute.argument);
			if (
				value?.type !== 'Identifier' ||
				value.name !== rest.name ||
				lexical.resolveBinding(lexical.nodeScopes.get(value), value.name)?.scope !== scope
			)
				continue;
			hasRest = true;
			if (native) {
				nativeSites.push({ attribute, site: nextSite++, spread: ordinal, keys });
				if (!conditionalKeys || ['input', 'textarea', 'select'].includes(tag)) conditional = false;
			}
			if (keys === undefined) continue;
			if (native && keys.some((name) => ['class', 'className'].includes(name)))
				error(filename, attribute, 'closed binding rest cannot supply class groups');
			replacements.set(
				attribute,
				keys.map((name) =>
					inheritHookMemoOrigin(
						b.jsx_attribute(
							b.jsx_id(name),
							b.jsx_expression_container(b.member(value, b.literal(name), true)),
						),
						attribute,
					),
				),
			);
		}
		if (nativeSites.length > 0) sites.set(attributes, nativeSites);
		if (!attributes.some((attribute) => replacements.has(attribute))) return;
		const expanded = attributes.flatMap((attribute) => replacements.get(attribute) ?? [attribute]);
		if (!native) {
			// A child receives one props object: a repeated key keeps its first
			// position and takes its last value, exactly like an object spread.
			const positions = new Map();
			const props = [];
			for (const attribute of expanded) {
				const name = attrName(attribute);
				if (typeof name !== 'string') props.push(attribute);
				else if (positions.has(name)) props[positions.get(name)] = attribute;
				else positions.set(name, props.push(attribute) - 1);
			}
			replacements.set(attributes, props);
			return;
		}
		sites.set(expanded, nativeSites);
		const names = new Set();
		for (const attribute of expanded) {
			const raw = attrName(attribute);
			if (typeof raw !== 'string') continue;
			const name = (
				raw === 'className'
					? 'class'
					: (ATTRIBUTE_ALIASES.get(raw) ??
						raw.replace(
							/^on(DoubleClick|Focus|Blur)(Capture)?$/,
							(_, event, capture = '') =>
								`on${event === 'DoubleClick' ? 'dblclick' : event === 'Focus' ? 'focusin' : 'focusout'}${capture}`,
						))
			).toLowerCase();
			if (names.has(name))
				error(
					filename,
					attribute,
					'closed binding rest cannot collide with another native attribute',
				);
			names.add(name);
		}
		replacements.set(attributes, expanded);
	});
	// Only replace attribute lists. The original rest reference retains lexical
	// provenance, and neither the authored function nor its parameter is rewritten.
	for (const [node] of replacements) if (!Array.isArray(node)) replacements.delete(node);
	return { render: mapCow(render, replacements), hasRest, sites, conditional };
}

/**
 * A fixed view binds an only child the author asserts is a `string` or `number`
 * as one text leaf, reading a signal handle's value. Its SSR must serialize the
 * same text rather than frame a handle as a renderable child.
 */
export function isScalarTextAssertion(expression) {
	return (
		expression?.type === 'TSAsExpression' &&
		(expression.typeAnnotation.type === 'TSStringKeyword' ||
			expression.typeAnnotation.type === 'TSNumberKeyword')
	);
}

function planView(fn, filename, source, imports, lexical, native = null, reactHost = false) {
	const render = native?.element ?? bindingRender(fn, filename);
	const nodes = [];
	const elements = [];
	const bindings = [];
	const values = [];
	const projections = [];
	const signalIndices = [];
	const styleIndices = [];
	const projectionGroups = [];
	const providerBindings = new Set();
	const unboundAttributes = new Set();
	const classAttributes = new Map();
	const id = `d:${strongHash(`octane:dom-bindings:2\0${filename}\0${fn.id.name}\0${source}`)}`;
	const parameterScope = lexical.nodeScopes.get(fn.body) ?? lexical.rootScope;
	const unbound = new Map();
	let addressed = false;
	const markUnbound = (expression, opaque = false) => {
		const value = unwrap(expression);
		const callee = unwrap(value?.callee);
		const external =
			value?.type === 'CallExpression' && callee?.type === 'Identifier'
				? imports.get(callee.name)
				: null;
		if (
			external?.source !== 'octane/behavior' ||
			external.imported !== 'unbound' ||
			lexical.resolveBinding(lexical.nodeScopes.get(callee), callee.name)?.scope !==
				lexical.rootScope
		)
			return false;
		if (
			value.arguments.length !== 1 ||
			value.arguments[0].type === 'SpreadElement' ||
			value.optional
		)
			error(filename, value, 'unbound requires one externally owned value');
		// Opaque descendants remain ordinary authored output. Their expressions
		// never execute in the selected artifact, so they need no projection proof.
		if (!opaque) assertProjection(value.arguments[0], filename, imports, lexical, parameterScope);
		unbound.set(value, value.arguments[0]);
		return true;
	};
	const add = (node, kind, name, value, origin, unitless) => {
		assertProjection(value, filename, imports, lexical, parameterScope);
		// Static authored markup is not a behavior-owned channel. In particular,
		// SVG paths remain in SSR rather than shipping again in every projector.
		if (unwrap(value)?.type === 'Literal') return;
		if (kind === 'styleObject') styleIndices.push(bindings.length);
		else if (kind !== 'classToken' && kind !== 'control' && lexical.domBindingCanCarrySignal(value))
			signalIndices.push(bindings.length);
		bindings.push([node, kind, name, ...(unitless === undefined ? [] : [unitless])]);
		values.push(value);
	};
	const addClassTokens = (index, expression) => {
		const tokens = new Set();
		const reserved = new Set();
		const externalTokens = new Set();
		const collectStaticTokens = (input) => {
			const value = unwrap(input);
			if (value?.type === 'Literal') {
				if (typeof value.value === 'string' || typeof value.value === 'number') {
					for (const token of String(value.value || '').split(/[\t\n\f\r ]+/))
						externalTokens.add(token);
				}
			} else if (value?.type === 'ArrayExpression') {
				for (const child of value.elements) collectStaticTokens(child);
			} else if (value?.type === 'ObjectExpression') {
				for (const property of value.properties) {
					if (
						property.type !== 'Property' ||
						property.kind !== 'init' ||
						property.computed ||
						property.method
					)
						continue;
					const key = property.key.name ?? property.key.value;
					const condition = unwrap(property.value);
					if (typeof key === 'string' && condition?.type === 'Literal' && condition.value) {
						for (const token of key.split(/[\t\n\f\r ]+/)) externalTokens.add(token);
					}
				}
			}
		};
		const visitClass = (input) => {
			const value = unwrap(input);
			if (markUnbound(value)) {
				collectStaticTokens(value.arguments[0]);
				return;
			}
			if (value?.type === 'ArrayExpression') {
				for (const child of value.elements) {
					if (child !== null) visitClass(child);
				}
				return;
			}
			if (value?.type === 'Literal') {
				collectStaticTokens(value);
				return;
			}
			if (value?.type !== 'ObjectExpression')
				error(
					filename,
					value,
					'partial classes need fixed token objects and explicitly unbound values',
				);
			for (const property of value.properties) {
				if (
					property.type !== 'Property' ||
					property.kind !== 'init' ||
					property.computed ||
					property.method
				)
					error(filename, property, 'partial classes need fixed ordinary token properties');
				const token = property.key.name ?? property.key.value;
				if (
					typeof token !== 'string' ||
					token === '' ||
					/[\t\n\f\r ]/.test(token) ||
					token === '__proto__'
				)
					error(filename, property, 'a class binding key must be one fixed nonempty class token');
				if (tokens.has(token))
					error(filename, property, `duplicate class token ${JSON.stringify(token)}`);
				tokens.add(token);
				if (unwrap(property.value)?.type !== 'Literal') reserved.add(token);
				add(index, 'classToken', token, property.value, property);
			}
		};
		visitClass(expression);
		for (const token of reserved) {
			if (externalTokens.has(token))
				error(
					filename,
					expression,
					`unbound classes must not contribute owned token ${JSON.stringify(token)}`,
				);
		}
	};
	const hasPartialClass = (input) => {
		const value = unwrap(input);
		return (
			value?.type === 'ObjectExpression' ||
			markUnbound(value) ||
			(value?.type === 'ArrayExpression' && value.elements.some(hasPartialClass))
		);
	};
	const addClassGroups = (index, attr, input) => {
		const baseline = [];
		const groups = [];
		let needsGroup = false;
		const collect = (expression) => {
			const value = unwrap(expression);
			if (markUnbound(value)) baseline.push(value.arguments[0]);
			else if (value?.type === 'Literal') baseline.push(value);
			else if (value?.type === 'ArrayExpression') {
				for (const child of value.elements) if (child !== null) collect(child);
			} else {
				groups.push(value);
				needsGroup ||=
					value?.type !== 'ObjectExpression' ||
					value.properties.some((property) => property.type !== 'Property' || property.computed);
			}
		};
		collect(input);
		if (!needsGroup) return false;
		const receipt = `data-octane-class-${id}-${index}`;
		const value = b.array(groups);
		assertProjection(value, filename, imports, lexical, parameterScope);
		bindings.push([index, 'classGroup', receipt, 0]);
		values.push(value);
		classAttributes.set(attr, {
			...attr,
			_octaneBindingClassGroups: { receipt, baseline, groups: [value] },
		});
		return true;
	};
	const visit = (element, parent, namespace, ancestors) => {
		if (element?.type !== 'JSXElement' && element?.type !== 'Element') {
			error(
				filename,
				element,
				'binding views support fixed native elements only, without text or structural holes',
			);
		}
		const tag = element.openingElement?.name?.name ?? element.id?.name;
		if (typeof tag !== 'string' || !/^[a-z][a-zA-Z0-9]*$/.test(tag) || FORBIDDEN_TAGS.has(tag)) {
			error(
				filename,
				element,
				'component, custom, parser-sensitive and resource elements are not supported in binding views',
			);
		}
		if (reactHost && parent === -1 && SVG_ONLY_TAGS.has(tag)) namespace = 1;
		if (namespace === 0 && tag !== 'svg' && SVG_ONLY_TAGS.has(tag))
			error(filename, element, 'SVG binding descendants need an explicit svg root');
		const ns = tag === 'svg' ? 1 : namespace;
		if (ns === 1 && tag !== 'svg' && tag !== 'a' && !SVG_ONLY_TAGS.has(tag))
			error(filename, element, 'SVG binding descendants must be native SVG elements');
		if (ns === 0 && ancestors.length > 0) {
			const direct = invalidHtmlNestingWithParent(tag, ancestors.at(-1));
			if (direct) error(filename, element, direct);
			for (let i = 0; i < ancestors.length; i++) {
				const invalid = invalidHtmlNestingWithAncestor(tag, ancestors.slice(i).reverse());
				if (invalid) error(filename, element, invalid);
			}
		}
		const authoredChildren = (native === null ? (element.children ?? []) : []).filter(
			(child) =>
				(child.type !== 'JSXText' || !isLayoutText(child.raw ?? child.value)) &&
				(child.type !== 'JSXExpressionContainer' ||
					child.expression?.type !== 'JSXEmptyExpression'),
		);
		const children = authoredChildren.filter((child) => {
			const expression = child.type === 'JSXExpressionContainer' ? child.expression : null;
			return expression === null || !markUnbound(expression, true);
		});
		// A scalar leaf has one stable Text node (or no node for empty SSR).
		// Structural or opaque children retain their existing compiler contract.
		const child = children.length === 1 ? children[0] : null;
		const expression = child?.type === 'JSXExpressionContainer' ? child.expression : null;
		const text =
			tag !== 'textarea' &&
			authoredChildren.length === children.length &&
			(child?.type === 'JSXText' ||
				(expression?.type === 'Literal' && typeof expression.value === 'string') ||
				isScalarTextAssertion(expression));
		const opaqueChildren = authoredChildren.length !== children.length;
		const openChildren = tag !== 'textarea' && opaqueChildren && children.length > 0;
		if (tag === 'textarea' && children.some((child) => child.type !== 'JSXText'))
			error(filename, element, 'textarea content must be static text or explicitly unbound');
		if (openChildren) addressed = true;
		const index = nodes.length;
		// Textarea's initial value is serialized as text by the normal SSR path.
		// Its children belong to the native control, even without an authored hole.
		nodes.push([
			parent,
			tag,
			ns,
			(opaqueChildren && !openChildren) || tag === 'textarea' ? null : text ? 0 : children.length,
			...(text ? [null, 1] : openChildren ? [true] : []),
		]);
		elements.push(element);
		const owned = new Set();
		const externalNames = new Set();
		const knownFields = new Set();
		for (const attr of element.openingElement?.attributes ?? element.attributes ?? []) {
			// A provider proves normal-renderer fields, not early ownership. External
			// spreads retain the ordinary unbound checks and are stripped below.
			if (attr._octaneKnownAttributeSpread && !attr._octaneKnownAttributeSpread.unbound) {
				const argument = attr.argument ?? attr.value.expression;
				// The compiler verified the exact imported factory against its
				// provider contract. Its arguments still need the ordinary proof.
				for (const value of argument.arguments)
					assertProjection(value, filename, imports, lexical, parameterScope);
				const temporary = b.id(lexical.domBindingAllocateName('_bindingAttrs'));
				const group = attr._octaneKnownAttributeSpread.projection ? [] : null;
				if (group) projectionGroups.push(group);
				else projections.push(inheritHookMemoOrigin(b.const(temporary, argument), attr));
				for (const raw of attr._octaneKnownAttributeSpread.fields) {
					let name = raw === 'className' ? 'class' : (ATTRIBUTE_ALIASES.get(raw) ?? raw);
					if (ns === 0) name = name.toLowerCase();
					const lower = name.toLowerCase();
					if (
						forbiddenAttribute(name, lower) ||
						lower.startsWith('on') ||
						lower.startsWith('data-octane-class-') ||
						externalAttribute(tag, lower) ||
						((URL_ATTRS.has(lower) || name.includes(':')) && !shouldSanitizeURLAttribute(tag, name))
					)
						error(
							filename,
							attr,
							`known spread field ${JSON.stringify(raw)} is not a presentation channel`,
						);
					if (owned.has(name) || externalNames.has(lower))
						error(filename, attr, `known spread conflicts with attribute ${JSON.stringify(raw)}`);
					owned.add(name);
					knownFields.add(lower);
					if (group) group.push([bindings.length, raw]);
					if (name === 'style' && attr._octaneKnownAttributeSpread.style === 'object') {
						if (!group) styleIndices.push(bindings.length);
						bindings.push([index, 'styleObject', name]);
					} else {
						if (!group) signalIndices.push(bindings.length);
						bindings.push([index, bindingKind(tag, name, raw), name]);
					}
					providerBindings.add(bindings.length - 1);
					const value = group
						? inheritHookMemoOrigin(
								group.length === 1 ? b.arrow([], argument) : b.literal(null),
								attr,
							)
						: inheritHookMemoOrigin(
								b.conditional(
									b.binary('==', temporary, b.literal(null)),
									b.unary('void', b.literal(0)),
									b.member(temporary, b.literal(raw), true),
								),
								attr,
							);
					// This computation has canonical read subscriptions. Its outer
					// projector still checks setup values sampled before invocation.
					if (group && group.length === 1) lexical.domBindingReadExclusions.add(value);
					values.push(value);
				}
				continue;
			}
			if (attr.type === 'JSXSpreadAttribute' || attr.type === 'SpreadAttribute') {
				if (!markUnbound(attr.argument))
					error(filename, attr, 'binding attribute spreads must be explicitly unbound');
				if (bindings.some((binding) => binding[0] === index))
					error(filename, attr, 'unbound attribute spreads must precede owned binding attributes');
				const addExternalName = (raw, node) => {
					const name = (
						raw === 'className' ? 'class' : (ATTRIBUTE_ALIASES.get(raw) ?? raw)
					).toLowerCase();
					if (
						FORBIDDEN_ATTRS.has(name) ||
						name.startsWith('on') ||
						name.startsWith('data-octane-class-')
					)
						error(
							filename,
							node,
							`unbound spreads cannot supply reserved or structural attribute ${JSON.stringify(raw)}`,
						);
					externalNames.add(name);
					unboundAttributes.add(name);
				};
				const external = unwrap(unwrap(attr.argument).arguments[0]);
				if (attr._octaneKnownAttributeSpread) {
					for (const raw of attr._octaneKnownAttributeSpread.fields) addExternalName(raw, attr);
				} else if (external?.type === 'ObjectExpression') {
					for (const property of external.properties) {
						if (property.type !== 'Property' || property.computed) continue;
						const raw = property.key.name ?? property.key.value;
						if (typeof raw !== 'string') continue;
						addExternalName(raw, property);
					}
				}
				continue;
			}
			if (attr.type !== 'JSXAttribute' && attr.type !== 'Attribute')
				error(filename, attr, 'spread attributes are not supported in binding views');
			const raw = attrName(attr);
			let name = raw === 'className' ? 'class' : (ATTRIBUTE_ALIASES.get(raw) ?? raw);
			if (ns === 0) name = name.toLowerCase();
			const lower = name.toLowerCase();
			if (owned.has(name))
				error(
					filename,
					attr,
					`${knownFields.has(lower) ? 'known spread conflicts with' : 'duplicate binding'} attribute ${JSON.stringify(name)}`,
				);
			owned.add(name);
			if (lower === 'dangerouslysetinnerhtml' && markUnbound(attrValueForBinding(attr), true)) {
				if (authoredChildren.length > 0)
					error(filename, attr, 'an opaque HTML host cannot also declare binding children');
				nodes[index][3] = null;
				continue;
			}
			const value =
				attr.value === null
					? b.literal(true)
					: unwrap(
							attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value,
						);
			if ((lower === 'ref' || /^on[A-Z]/.test(raw)) && markUnbound(value)) {
				unboundAttributes.add(lower);
				continue;
			}
			if (
				!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name) ||
				forbiddenAttribute(name, lower) ||
				lower.startsWith('data-octane-class-')
			) {
				error(filename, attr, `attribute ${JSON.stringify(raw)} is not supported in binding views`);
			}
			if (markUnbound(value)) {
				unboundAttributes.add(lower);
				continue;
			}
			// The program planner recognizes native events from authored onXxx props.
			// Remaining on* names are attributes, not handlers. Standard hosts exclude
			// them, so early scalar writers must not introduce inline event attributes.
			// Explicitly unbound props were stripped above and retain renderer policy.
			if (lower.startsWith('on'))
				error(filename, attr, `attribute ${JSON.stringify(raw)} is not supported in binding views`);
			if (value?.type !== 'Literal' && externalNames.has(lower))
				error(
					filename,
					attr,
					`unbound spreads must not contribute owned attribute ${JSON.stringify(raw)}`,
				);
			if (externalAttribute(tag, lower)) {
				if (value?.type === 'Literal') continue;
				if (
					(lower === 'value' && ['input', 'textarea', 'select'].includes(tag)) ||
					(lower === 'checked' && tag === 'input')
				) {
					if (lower === 'checked') {
						const type = (element.openingElement?.attributes ?? element.attributes ?? []).find(
							(attribute) => attrName(attribute) === 'type',
						);
						const inputType = type && unwrap(attrValueForBinding(type));
						if (inputType?.type !== 'Literal' || !['checkbox', 'radio'].includes(inputType.value))
							error(
								filename,
								attr,
								'a checked binding requires a fixed checkbox or radio input type',
							);
					}
					add(index, 'control', lower, value, attr);
					continue;
				}
				error(
					filename,
					attr,
					`native state and identity attribute ${JSON.stringify(raw)} must be static or explicitly unbound`,
				);
			}
			if ((URL_ATTRS.has(lower) || name.includes(':')) && !shouldSanitizeURLAttribute(tag, name)) {
				if (value?.type === 'Literal') continue;
				error(
					filename,
					attr,
					'unsupported URL and namespaced attributes must be static or explicitly unbound',
				);
			}
			if (name === 'class' && hasPartialClass(value)) {
				if (!addClassGroups(index, attr, value)) addClassTokens(index, value);
			} else if (name === 'style') {
				if (
					reactHost ||
					value?.type !== 'ObjectExpression' ||
					value.properties.some(
						(property) => property.type === 'SpreadElement' || property.computed,
					)
				) {
					add(
						index,
						value?.type === 'Literal' ? 'styleAttribute' : 'styleObject',
						'style',
						value,
						attr,
					);
					continue;
				}
				const properties = new Set();
				for (const property of value.properties) {
					if (
						property.type !== 'Property' ||
						property.kind !== 'init' ||
						property.computed ||
						property.method
					)
						error(filename, property, 'binding styles need fixed ordinary properties');
					const key = property.key.name ?? property.key.value;
					if (typeof key !== 'string')
						error(filename, property, 'binding style property names must be strings');
					const cssName = hyphenateStyleName(key);
					if (!/^(?:--[A-Za-z_][\w-]*|-?[a-z][a-z-]*)$/.test(cssName))
						error(filename, property, 'invalid fixed binding style property');
					if (properties.has(cssName))
						error(filename, property, `duplicate style property ${JSON.stringify(cssName)}`);
					properties.add(cssName);
					add(
						index,
						'styleProperty',
						cssName,
						property.value,
						property,
						cssName.startsWith('--') || isUnitlessStyleProp(key),
					);
				}
			} else {
				const kind =
					name === 'class'
						? 'class'
						: shouldSanitizeURLAttribute(tag, name)
							? 'url'
							: name.startsWith('aria-') ||
								  name.startsWith('data-') ||
								  name === 'value' ||
								  isEnumeratedBooleanAttr(lower) ||
								  isSvgBooleanAttr(raw)
								? 'aria'
								: BOOLEAN_ATTR_PROPS.has(lower)
									? 'boolean'
									: 'attr';
				add(index, kind, name, value, attr);
			}
		}
		if (text) {
			if (expression) add(index, 'text', '#text', expression, child);
		} else if (tag !== 'textarea') {
			for (const child of children) visit(child, index, ns, [...ancestors, tag]);
		}
	};
	visit(render, -1, native?.namespace ?? 0, native?.ancestors ?? []);
	// Opaque descendants are outside this receipt. Only a scalar native host's
	// declared presentation channels can transfer independently of those children.
	const hostHandoff =
		nodes.length === 1 &&
		nodes[0][3] === null &&
		!addressed &&
		!['textarea', 'input', 'select'].includes(nodes[0][1]) &&
		bindings.length > 0 &&
		bindings.every(
			(binding, index) =>
				binding[0] === 0 &&
				(['class', 'styleProperty', 'styleAttribute', 'styleObject'].includes(binding[1]) ||
					(binding[1] === 'aria' &&
						((binding[2].startsWith('data-') && !binding[2].startsWith('data-octane-')) ||
							binding[2].startsWith('aria-'))) ||
					(binding[1] === 'attr' && binding[2] === 'tabindex') ||
					providerBindings.has(index)),
		) &&
		[...(render.openingElement?.attributes ?? render.attributes ?? [])].every(
			(attr) =>
				!['JSXSpreadAttribute', 'SpreadAttribute'].includes(attr.type) ||
				// Proved external fields retain renderer ownership. Reserved names and
				// collisions with early owned channels were checked above.
				attr._octaneKnownAttributeSpread,
		) &&
		!(render.openingElement?.attributes ?? render.attributes ?? []).some(
			(attr) => attrName(attr)?.toLowerCase() === 'dangerouslysetinnerhtml',
		);
	// Pure setup aliases run first in a scalar view's projector, but only those a
	// bound value reads: adoption must not evaluate a prop only an unbound value
	// uses. A program declares its setup once for all of its native elements.
	const aliases = native === null ? bindingSetup(fn, lexical) : new Map();
	const read = new Set();
	const readAliases = (expression) =>
		walk(expression, (node, parent, key) => {
			if (!isRuntimeReference(node, lexical, parent, key)) return;
			const { declaration, scope } = aliases.get(node.name) ?? {};
			if (
				!declaration ||
				read.has(declaration) ||
				lexical.resolveBinding(lexical.nodeScopes.get(node) ?? parameterScope, node.name)?.scope !==
					scope
			)
				return;
			read.add(declaration);
			assertProjection(declaration.init, filename, imports, lexical, parameterScope);
			readAliases(declaration.init);
		});
	readAliases(values);
	readAliases(projections);
	projections.unshift(
		...[...aliases.values()]
			.map(({ declaration }) => declaration)
			.filter((declaration) => read.has(declaration))
			.map((declaration) =>
				inheritHookMemoOrigin(b.const(b.id(declaration.id.name), declaration.init), declaration),
			),
	);
	const allSetupProjected = native === null && read.size === aliases.size;
	const handoff = hostHandoff
		? 'host'
		: fn.body.type === 'JSXCodeBlock' &&
			  allSetupProjected &&
			  unbound.size === 0 &&
			  !addressed &&
			  nodes.every(([, , , children]) => children !== null) &&
			  bindings.length > 0 &&
			  bindings.every(([, kind]) => kind !== 'control')
			? 'view'
			: null;
	return {
		fn,
		render,
		nodes,
		elements,
		addressed,
		bindings,
		values,
		projections,
		signalIndices,
		styleIndices,
		projectionGroups,
		unbound,
		classAttributes,
		id,
		handoff,
		unboundAttributes,
		allSetupProjected,
	};
}

function literalData(value) {
	return Array.isArray(value) ? b.array(value.map(literalData)) : b.literal(value);
}

// Mirrors the runtime's fixed scalar channels, plus URLs, whose sanitizer the
// artifact carries as its `url` capability. Richer kinds, addressed targets,
// host handoff and grouped projections keep the general fixed-layout adopter.
const SCALAR_ADOPTER_CHANNELS = new Set(['attr', 'boolean', 'aria', 'class', 'text', 'url']);

function usesScalarAdopter(plan) {
	return (
		!plan.addressed &&
		(!plan.handoff || plan.handoff === 'view') &&
		plan.styleIndices.length === 0 &&
		plan.projectionGroups.length === 0 &&
		plan.bindings.every((binding) => SCALAR_ADOPTER_CHANNELS.has(binding[1]))
	);
}

function scalarAdopter(plan) {
	if (usesScalarAdopter(plan))
		return plan.handoff === 'view' ? '__adoptFixedScalarViewBindings' : '__adoptScalarBindings';
	return plan.handoff === 'view' ? '__adoptFixedViewBindings' : '__adoptBindings';
}

/** Whether the selected scalar adopter needs the artifact's URL capability. */
function scalarURL(plan) {
	return usesScalarAdopter(plan) && plan.bindings.some((binding) => binding[1] === 'url');
}

function scalarProperties(
	plan,
	project,
	classFactory,
	signalFactory = null,
	styleFactory = null,
	controlFactory = null,
	projectionFactory = null,
	urlCapability = null,
) {
	return [
		b.prop('init', b.id('id'), b.literal(plan.id)),
		...(plan.addressed ? [b.prop('init', b.id('addressed'), b.literal(true))] : []),
		b.prop('init', b.id('nodes'), literalData(plan.nodes)),
		b.prop('init', b.id('bindings'), literalData(plan.bindings)),
		b.prop('init', b.id('project'), project),
		...(plan.handoff ? [b.prop('init', b.id('handoff'), b.literal(plan.handoff))] : []),
		...(plan.signalIndices.length
			? [
					b.prop('init', b.id('signalIndices'), literalData(plan.signalIndices)),
					b.prop('init', b.id('connectSignal'), signalFactory),
				]
			: []),
		...(classFactory ? [b.prop('init', b.id('createClassGroup'), classFactory)] : []),
		...(styleFactory
			? [
					b.prop('init', b.id('styleIndices'), literalData(plan.styleIndices)),
					b.prop('init', b.id('connectStyle'), styleFactory),
				]
			: []),
		...(controlFactory ? [b.prop('init', b.id('createControls'), controlFactory)] : []),
		...(projectionFactory
			? [
					b.prop('init', b.id('projectionGroups'), literalData(plan.projectionGroups)),
					b.prop('init', b.id('connectProjection'), projectionFactory),
				]
			: []),
		...(urlCapability ? [b.prop('init', b.id('url'), urlCapability)] : []),
	];
}

function projectionDependencies(plan, lexical) {
	const needed = new Set();
	const collect = (expression) =>
		walk(expression, (node, parent, key) => {
			if (node.type.startsWith('TS') && !UNWRAP.has(node.type)) return false;
			if (
				isRuntimeReference(node, lexical, parent, key) &&
				lexical.resolveBinding(lexical.nodeScopes.get(node) ?? lexical.rootScope, node.name)
					?.scope === lexical.rootScope
			) {
				if (needed.has(node.name)) return;
				needed.add(node.name);
				const declaration = lexical.domBindingConstants.get(node.name);
				if (declaration) collect(declaration.init);
			}
		});
	collect(plan.expressions ?? plan.values);
	collect(plan.scalar?.values);
	collect(plan.scalar?.projections?.map((declaration) => declaration.declarations[0].init));
	collect(plan.projections?.map((declaration) => declaration.declarations[0].init));
	return needed;
}

// A const declaration does not make its object immutable. Sharing is only safe
// when every use terminates in a known style consumer, including uses through
// local palettes/aliases. Unrelated exports and imperative callbacks stay local.
function shareableConstants(ast, names, lexical, imports) {
	const parents = new WeakMap();
	const aliases = new Map();
	const references = new Map();
	const bindings = new WeakMap();
	const resolve = (node) => {
		const scope = lexical.resolveBinding(
			lexical.nodeScopes.get(node) ?? lexical.rootScope,
			node.name,
		)?.scope;
		if (!scope) return null;
		if (!bindings.has(scope)) bindings.set(scope, new Map());
		const names = bindings.get(scope);
		if (!names.has(node.name)) names.set(node.name, { scope, name: node.name });
		return names.get(node.name);
	};
	walk(ast, (node, parent, key) => {
		parents.set(node, { parent, key });
		if (
			node.type === 'VariableDeclarator' &&
			node.id.type === 'Identifier' &&
			parent.kind === 'const' &&
			parents.get(parent)?.parent?.type !== 'ExportNamedDeclaration'
		)
			aliases.set(node, resolve(node.id));
		if (isRuntimeReference(node, lexical, parent, key)) {
			const binding = resolve(node);
			if (!references.has(binding)) references.set(binding, []);
			references.get(binding).push(node);
		}
	});
	const styleConsumer = (call) => {
		const callee = unwrap(call.callee);
		const member = callee?.type === 'MemberExpression' && !callee.computed;
		const provider = member ? unwrap(callee.object) : callee;
		const imported = provider?.type === 'Identifier' ? imports.get(provider.name) : null;
		return (
			imported &&
			['@octanejs/stylex', '@stylexjs/stylex'].includes(imported.source) &&
			resolve(provider)?.scope === lexical.rootScope &&
			['props', 'attrs'].includes(member ? callee.property.name : imported.imported)
		);
	};
	const checked = new Map();
	const dynamicRecipe = (call, reference) => {
		const callee = unwrap(call.callee);
		if (callee?.type !== 'MemberExpression' || callee.computed || callee.object !== reference)
			return false;
		const definition = lexical.domBindingConstants.get(reference.name)?.init;
		return (
			definition?.type === 'CallExpression' &&
			definition.arguments[0]?.properties?.some(
				(property) =>
					(property.key?.name ?? property.key?.value) === callee.property.name &&
					['ArrowFunctionExpression', 'FunctionExpression'].includes(property.value?.type),
			)
		);
	};
	const safe = (binding, visiting = new Set()) => {
		if (checked.has(binding)) return checked.get(binding);
		if (!binding || visiting.has(binding)) return false;
		const next = new Set(visiting).add(binding);
		const valid = (references.get(binding) ?? []).every((reference) => {
			let node = reference;
			while (parents.has(node)) {
				const { parent, key } = parents.get(node);
				if (!parent) return false;
				if (
					UNWRAP.has(parent.type) ||
					[
						'MemberExpression',
						'OptionalMemberExpression',
						'Property',
						'ObjectExpression',
						'ArrayExpression',
						'ConditionalExpression',
						'LogicalExpression',
						'JSXExpressionContainer',
					].includes(parent.type)
				) {
					node = parent;
					continue;
				}
				if (parent.type === 'VariableDeclarator' && key === 'init')
					return safe(aliases.get(parent), next);
				if (parent.type === 'JSXAttribute') {
					const tag = parents.get(parent)?.parent?.name;
					return (
						attrName(parent) === 'sx' && tag?.type === 'JSXIdentifier' && /^[a-z]/.test(tag.name)
					);
				}
				if (parent.type === 'CallExpression') {
					if (key !== 'callee') return styleConsumer(parent);
					if (!dynamicRecipe(parent, reference)) return false;
					// Dynamic recipes may return shared hoisted class data. Their
					// result must not escape to an imperative consumer either.
					node = parent;
					continue;
				}
				return false;
			}
			return false;
		});
		checked.set(binding, valid);
		return valid;
	};
	return names.filter((name) => safe(resolve(lexical.domBindingConstants.get(name).id)));
}

function projectProgram(ast, plan, filename, lexical) {
	const imports = importedBindings(ast);
	for (const statement of ast.body) {
		const declaration = statement.declaration ?? statement;
		if (
			statement.type === 'ImportDeclaration' ||
			statement.exportKind === 'type' ||
			declaration.type === 'TSInterfaceDeclaration' ||
			declaration.type === 'TSTypeAliasDeclaration' ||
			declaration.declare === true ||
			declaration.type === 'FunctionDeclaration'
		)
			continue;
		if (statement.type === 'ExpressionStatement' && typeof statement.directive === 'string')
			continue;
		if (
			declaration.type === 'VariableDeclaration' &&
			declaration.kind === 'const' &&
			declaration.declarations.every((item) => item.id.type === 'Identifier' && item.init)
		) {
			for (const item of declaration.declarations)
				assertProjection(
					item.init,
					filename,
					imports,
					lexical,
					lexical.rootScope,
					new Set([item.id.name]),
				);
			continue;
		}
		error(
			filename,
			statement,
			'binding view modules cannot contain eager module initialization; pass state as props',
		);
	}
	const needed = projectionDependencies(plan, lexical);
	const importNodes = ast.body.flatMap((node) => {
		const declaration = node.declaration ?? node;
		if (declaration.type === 'VariableDeclaration' && declaration.kind === 'const') {
			const declarations = declaration.declarations.filter((item) => needed.has(item.id.name));
			return declarations.length ? [{ ...declaration, declarations }] : [];
		}
		if (node.type !== 'ImportDeclaration' || node.importKind === 'type') return [];
		if (node.specifiers.length === 0) return [node];
		const specifiers = node.specifiers.filter(
			(specifier) => specifier.importKind !== 'type' && needed.has(specifier.local.name),
		);
		return specifiers.length === 0 ? [] : [{ ...node, specifiers }];
	});
	if (plan.root) {
		const names = new Set([
			...needed,
			...plan.dependencies.flatMap((node) =>
				node.specifiers.map((specifier) => specifier.local.name),
			),
			...plan.hoists.flatMap((node) => node.declarations?.map((item) => item.id.name) ?? []),
		]);
		const allocate = (prefix) => {
			let name = prefix;
			for (let index = 1; names.has(name); index++) name = `${prefix}${index}`;
			names.add(name);
			return name;
		};
		const adopt = allocate('_$adoptBindingProgram');
		const mount = allocate('_$mountBindingProgram');
		const adoptScalar = plan.scalar ? allocate('_$adoptScalarBindings') : null;
		const urlCapability = plan.scalar && scalarURL(plan.scalar) ? allocate('_bindingURL') : null;
		const signalFactory = plan.signals ? allocate('_bindingSignals') : null;
		const styleFactory = plan.styles ? allocate('_bindingStyles') : null;
		const controlFactory = plan.controls ? allocate('_bindingControls') : null;
		const hostCapability = plan.hostOperations ? allocate('_bindingHostOperations') : null;
		const initialCapability = plan.initialOperations ? allocate('_bindingInitialOperations') : null;
		const listCapability = plan.lists ? allocate('_bindingList') : null;
		const tryCapability = plan.tries ? allocate('_bindingTry') : null;
		const effectsCapability = plan.mounts ? allocate('_bindingEffects') : null;
		const projectionFactory = plan.projectionsEnabled ? allocate('_bindingProjections') : null;
		// Imported child artifacts carry their optional capabilities. Forward a
		// factory rather than loading every capability for every parent view.
		const capability = (name, local) => {
			const value = local
				? b.id(local)
				: [...plan.childPrograms]
						.map((child) =>
							name === 'initialOperations'
								? b.logical(
										'??',
										b.member(b.id(child), name),
										b.logical(
											'??',
											b.member(b.id(child), 'hostOperations'),
											b.member(b.member(b.id(child), 'adopt'), 'hostOperations'),
										),
									)
								: name === 'list' || name === 'hostOperations'
									? b.logical(
											'??',
											b.member(b.id(child), name),
											b.member(b.member(b.id(child), 'adopt'), name),
										)
									: b.member(b.id(child), name),
						)
						.reduce((left, right) => (left ? b.logical('||', left, right) : right), null);
			return value ? [b.prop('init', b.id(name), value)] : [];
		};
		const root = plan.scalar ? b.id(allocate('_bindingRoot')) : null;
		const scalar =
			plan.scalar &&
			b.object(
				scalarProperties(
					plan.scalar,
					inheritHookMemoOrigin(
						b.arrow(
							plan.fn.params,
							plan.scalar.projections.length > 0
								? b.block([...plan.scalar.projections, b.return(b.array(plan.scalar.values))])
								: b.array(plan.scalar.values),
						),
						plan.fn,
					),
					plan.scalar.bindings.some((binding) => binding[1] === 'classGroup')
						? b.member(root, 'createClassGroup')
						: null,
					signalFactory ? b.id(signalFactory) : null,
					styleFactory ? b.id(styleFactory) : null,
					controlFactory ? b.id(controlFactory) : null,
					projectionFactory ? b.id(projectionFactory) : null,
					urlCapability ? b.id(urlCapability) : null,
				),
			);
		return {
			...ast,
			body: [
				...importNodes,
				...plan.dependencies,
				...(projectionFactory
					? [
							inheritHookMemoOrigin(
								b.imports(
									[['__createBindingProjections', projectionFactory]],
									'octane/dom-binding-projections',
								),
								plan.fn,
							),
						]
					: []),
				...(styleFactory
					? [
							inheritHookMemoOrigin(
								b.imports([['__createBindingStyles', styleFactory]], 'octane/dom-binding-styles'),
								plan.fn,
							),
						]
					: []),
				...(controlFactory
					? [
							inheritHookMemoOrigin(
								b.imports(
									[['__createBindingControls', controlFactory]],
									'octane/dom-binding-controls',
								),
								plan.fn,
							),
						]
					: []),
				...(signalFactory
					? [
							inheritHookMemoOrigin(
								b.imports(
									[['__createBindingSignals', signalFactory]],
									'octane/dom-binding-signals',
								),
								plan.fn,
							),
						]
					: []),
				inheritHookMemoOrigin(
					b.imports(
						[
							['__adoptLeanBindingProgram', adopt],
							['__mountLeanBindingProgram', mount],
							...(listCapability ? [['__bindingList', listCapability]] : []),
							...(tryCapability ? [['__bindingTry', tryCapability]] : []),
							...(effectsCapability ? [['__bindingEffects', effectsCapability]] : []),
							...(hostCapability ? [['__bindingProgramHostOperations', hostCapability]] : []),
							...(initialCapability ? [['__bindingProgramInitializers', initialCapability]] : []),
						],
						'octane/dom-binding-program',
					),
					plan.fn,
				),
				...(adoptScalar
					? [
							inheritHookMemoOrigin(
								b.imports(
									[
										[scalarAdopter(plan.scalar), adoptScalar],
										...(urlCapability ? [['__bindingURL', urlCapability]] : []),
									],
									'octane/dom-bindings',
								),
								plan.fn,
							),
						]
					: []),
				...plan.hoists,
				...(root ? [inheritHookMemoOrigin(b.const(root, plan.root), plan.fn)] : []),
				inheritHookMemoOrigin(
					b.export_default(
						b.object([
							b.prop('init', b.id('id'), b.literal(plan.id)),
							b.prop(
								'init',
								b.id('root'),
								root ??
									(plan.descriptor === null ? plan.root : b.member(b.id(plan.descriptor), 'root')),
							),
							...(plan.prepareProps
								? [b.prop('init', b.id('prepareProps'), plan.prepareProps)]
								: []),
							b.prop('init', b.id('adopt'), b.id(adopt)),
							b.prop('init', b.id('mount'), b.id(mount)),
							...(scalar ? [b.prop('init', b.id('scalar'), scalar)] : []),
							...(adoptScalar ? [b.prop('init', b.id('adoptScalar'), b.id(adoptScalar))] : []),
							...capability('connectStyle', styleFactory),
							...capability('trackReads', null),
							...capability('connectProjection', projectionFactory),
							...capability('createControls', controlFactory),
							...capability('list', listCapability),
							...capability('tryRegions', tryCapability),
							...capability('effects', effectsCapability),
							...capability('hostOperations', hostCapability),
							...capability('initialOperations', initialCapability),
							...(signalFactory
								? [b.prop('init', b.id('connectSignal'), b.id(signalFactory))]
								: []),
						]),
					),
					plan.fn,
				),
			],
		};
	}
	const descriptor = scalarDescriptor(plan, lexical, importNodes, needed);
	return {
		...ast,
		body: [...importNodes, inheritHookMemoOrigin(b.export_default(descriptor), plan.fn)],
	};
}

function scalarDescriptor(plan, lexical, importNodes, needed) {
	const project = inheritHookMemoOrigin(
		b.arrow(
			plan.fn.params,
			plan.projections.length > 0
				? b.block([...plan.projections, b.return(b.array(plan.values))])
				: b.array(plan.values),
		),
		plan.fn,
	);
	let classFactory = null;
	let signalFactory = null;
	let styleFactory = null;
	let controlFactory = null;
	let projectionFactory = null;
	if (plan.projectionGroups.length > 0) {
		projectionFactory = lexical.domBindingAllocateName('_bindingProjections');
		importNodes.push(
			inheritHookMemoOrigin(
				b.imports(
					[['__createBindingProjections', projectionFactory]],
					'octane/dom-binding-projections',
				),
				plan.fn,
			),
		);
	}
	if (plan.styleIndices.length > 0) {
		styleFactory = lexical.domBindingAllocateName('_bindingStyles');
		importNodes.push(
			inheritHookMemoOrigin(
				b.imports([['__createBindingStyles', styleFactory]], 'octane/dom-binding-styles'),
				plan.fn,
			),
		);
	}
	if (plan.bindings.some((binding) => binding[1] === 'control')) {
		controlFactory = lexical.domBindingAllocateName('_bindingControls');
		importNodes.push(
			inheritHookMemoOrigin(
				b.imports([['__createBindingControls', controlFactory]], 'octane/dom-binding-controls'),
				plan.fn,
			),
		);
	}
	if (plan.signalIndices.length > 0) {
		signalFactory = lexical.domBindingAllocateName('_bindingSignals');
		importNodes.push(
			inheritHookMemoOrigin(
				b.imports([['__createBindingSignals', signalFactory]], 'octane/dom-binding-signals'),
				plan.fn,
			),
		);
	}
	if (plan.bindings.some((binding) => binding[1] === 'classGroup')) {
		classFactory = '_$createBindingClassGroup';
		while (needed.has(classFactory)) classFactory += '$';
		importNodes.push(
			inheritHookMemoOrigin(
				b.imports([['createBindingClassGroup', classFactory]], 'octane/dom-binding-classes'),
				plan.fn,
			),
		);
	}
	const adopt = lexical.domBindingAllocateName('_$adoptBindings');
	const urlCapability = scalarURL(plan) ? lexical.domBindingAllocateName('_bindingURL') : null;
	importNodes.push(
		inheritHookMemoOrigin(
			b.imports(
				[[scalarAdopter(plan), adopt], ...(urlCapability ? [['__bindingURL', urlCapability]] : [])],
				'octane/dom-bindings',
			),
			plan.fn,
		),
	);
	return b.object([
		b.prop('init', b.id('adopt'), b.id(adopt)),
		...scalarProperties(
			plan,
			project,
			classFactory ? b.id(classFactory) : null,
			signalFactory ? b.id(signalFactory) : null,
			styleFactory ? b.id(styleFactory) : null,
			controlFactory ? b.id(controlFactory) : null,
			projectionFactory ? b.id(projectionFactory) : null,
			urlCapability ? b.id(urlCapability) : null,
		),
	]);
}

function checkImportedBindingReads(artifact, lexical, program) {
	const replacements = new Map();
	const helpers = new Map();
	// A program subscribes to the sources its projections read. A fixed scalar
	// adopter has no read capability, and a read evaluated while the module loads
	// runs outside any preparation, so both keep the activation diagnostic.
	const check = (node, tracked) => {
		const imported = tracked ? '__trackBindingRead' : '__assertBindingSnapshot';
		if (!helpers.has(imported))
			helpers.set(
				imported,
				lexical.domBindingAllocateName(tracked ? '_bindingRead' : '_bindingSnapshot'),
			);
		return inheritHookMemoOrigin(b.call(b.id(helpers.get(imported)), b.arrow([], node)), node);
	};
	const hasSourceSample = (node) => {
		let sampled = false;
		walk(node, (child) => {
			if (lexical.domBindingSourceSamples.has(bindingReadOrigin(child))) sampled = true;
		});
		return sampled;
	};
	const visit = (node, deferred) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, deferred);
			return;
		}
		if (typeof node.type !== 'string' || lexical.domBindingReadExclusions.has(node)) return;
		let importedRead = false;
		if (node.type === 'ChainExpression') {
			walk(node, (child) => {
				if (lexical.domBindingImportedReads.has(bindingReadOrigin(child))) importedRead = true;
			});
		} else importedRead = lexical.domBindingImportedReads.has(bindingReadOrigin(node));
		if (importedRead) {
			// A mixed chain has no separate optional-call boundary at which to
			// check imports while preserving deliberate source sampling. A chain is
			// otherwise checked whole to preserve its optional short circuit.
			if (!hasSourceSample(node)) replacements.set(node, check(node, program && deferred));
			return;
		}
		const callable = [
			'ArrowFunctionExpression',
			'FunctionExpression',
			'FunctionDeclaration',
		].includes(node.type);
		for (const [key, child] of Object.entries(node))
			if (!SKIP.has(key)) visit(child, deferred || callable);
	};
	visit(artifact.body, false);
	if (replacements.size === 0) return artifact;
	const origin = replacements.keys().next().value;
	let checked = mapCow(artifact, replacements);
	let tracker = null;
	if (helpers.has('__trackBindingRead')) {
		tracker = lexical.domBindingAllocateName('_bindingReads');
		// The export is this module's program descriptor; its own capability
		// replaces any forwarded from imported child programs.
		const exported = checked.body.find((node) => node.type === 'ExportDefaultDeclaration');
		const descriptor = exported.declaration;
		checked = mapCow(
			checked,
			new Map([
				[
					descriptor,
					{
						...descriptor,
						properties: [
							...descriptor.properties.filter((property) => property.key?.name !== 'trackReads'),
							inheritHookMemoOrigin(b.prop('init', b.id('trackReads'), b.id(tracker)), origin),
						],
					},
				],
			]),
		);
	}
	return {
		...checked,
		body: [
			inheritHookMemoOrigin(
				b.imports(
					[...helpers, ...(tracker ? [['__createBindingReads', tracker]] : [])],
					'octane/dom-binding-signals',
				),
				origin,
			),
			...checked.body,
		],
	};
}

function isRuntimeReference(node, lexical, parent, key) {
	if (node.type === 'JSXIdentifier') return isJsxBindingReference(node, parent, key);
	if (
		node.type !== 'Identifier' ||
		lexical.bindingNodes.has(node) ||
		lexical.nonReferenceNodes.has(node)
	)
		return false;
	if (parent?.type?.startsWith('Import')) return false;
	if (parent?.type === 'ExportSpecifier' && key === 'exported') return false;
	if (
		(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
		key === 'property' &&
		!parent.computed
	)
		return false;
	if (parent?.type === 'Property' && key === 'key' && !parent.computed) return false;
	return true;
}

// React streams the projected props. The adopter receives those same values,
// so no authored helper runs again at attachment or during a commit.
function projectReactHost(plan, fn, tag, filename, lexical, imports) {
	const param = fn.params[0].name;
	const read = (expression) => {
		const member = unwrap(expression);
		if (
			member?.type === 'MemberExpression' &&
			!member.optional &&
			member.object.type === 'Identifier' &&
			member.object.name === param
		)
			return member.computed ? member.property.value : member.property.name;
	};
	const children = (plan.render.children ?? []).filter(
		(child) => child.type !== 'JSXText' || !isLayoutText(child.raw ?? child.value),
	);
	if (
		plan.nodes.length !== 1 ||
		tag !== plan.nodes[0][1] ||
		MATHML_ONLY_TAGS.has(tag) ||
		(plan.nodes[0][2] === 0 && tag !== tag.toLowerCase()) ||
		(children.length !== 0 &&
			(children.length !== 1 ||
				VOID_ELEMENTS.has(tag) ||
				plan.nodes[0][3] !== null ||
				plan.unbound.size !== 1 ||
				read(plan.unbound.values().next().value) !== 'children'))
	)
		error(
			filename,
			fn,
			'createReactCompatHost requires one matching native element, empty or with {unbound(props.children)}',
		);
	// React can supply descendants even when the authored template is empty.
	plan.nodes[0][3] = null;
	const attributes = plan.render.openingElement?.attributes ?? plan.render.attributes;
	if (
		!attributes.length ||
		plan.bindings.length !== attributes.length ||
		plan.unboundAttributes.size
	)
		error(
			filename,
			fn,
			'createReactCompatHost requires a binding for every presentation attribute',
		);
	const derived = [];
	for (const [i, attr] of attributes.entries()) {
		const name = attrName(attr);
		const prop = name === 'class' ? 'className' : name;
		if (
			!['class', 'styleObject', 'aria'].includes(plan.bindings[i][1]) ||
			!(prop === 'className' || prop === 'style' || /^(data|aria)-[a-z0-9_.-]+$/.test(prop)) ||
			/^data-oct(?:ane)?(?:-|$)/.test(prop)
		)
			error(filename, attr, 'createReactCompatHost binds only className, style, data-* or aria-*');
		const value = plan.values[i];
		if (read(value) === prop) continue;
		walk(value, (node, parent, key) => {
			if (
				[
					'ImportExpression',
					'MetaProperty',
					'ThisExpression',
					'Super',
					'TSInstantiationExpression',
				].includes(node.type) ||
				signalReadName(node) !== null
			)
				error(filename, node, 'React host bindings require pure props projections');
			if (!isRuntimeReference(node, lexical, parent, key)) return;
			const scope = lexical.resolveBinding(lexical.nodeScopes.get(node), node.name)?.scope;
			if (scope === lexical.rootScope && imports.get(node.name)?.source === 'octane/behavior')
				error(filename, node, 'React host bindings cannot read behavior intrinsics');
			if (
				node.name !== param ||
				scope !== lexical.resolveBinding(lexical.nodeScopes.get(fn.body), param)?.scope
			)
				return;
			const field = read(parent);
			if (field !== 'input' && field !== prop)
				error(
					filename,
					node,
					'derive a React host property from props.input or its corresponding prop',
				);
		});
		derived.push(b.prop('init', b.literal(prop), value));
		// The derived key can be absent from the authored input type.
		plan.values[i] = b.member(
			b.ts_as(b.id(param), b.ts_keyword_type('any')),
			b.literal(prop),
			true,
		);
	}
	return derived.length ? b.arrow(fn.params, b.object(derived)) : null;
}

function isReactHostFactory(binding) {
	return (
		binding?.imported === 'createReactCompatHost' &&
		(binding.source === 'octane/react' || binding.source === 'octane/react/server')
	);
}

export function hasReactHostImport(ast) {
	return [...importedBindings(ast).values()].some(isReactHostFactory);
}

function lowerReactHosts(
	ast,
	source,
	filename,
	helpers,
	lexical,
	imports,
	localFunctions,
	replacements,
) {
	const views = new Set();
	const added = [];
	for (const statement of ast.body) {
		const declaration = statement.declaration ?? statement;
		if (declaration.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const { init } of declaration.declarations) {
			const call = unwrap(init);
			if (
				call?.type !== 'CallExpression' ||
				call.callee.type !== 'Identifier' ||
				!isReactHostFactory(imports.get(call.callee.name))
			)
				continue;
			const argument = unwrap(call.arguments[0]);
			const fn = argument?.type === 'Identifier' && localFunctions.get(argument.name);
			if (
				call.optional ||
				call.arguments.length > 2 ||
				!helpers.strong ||
				!fn ||
				fn.params.length !== 1 ||
				fn.params[0].type !== 'Identifier' ||
				fn.body.type !== 'JSXCodeBlock' ||
				statements(fn).length !== 1 ||
				!isDirective(statements(fn)[0])
			)
				error(
					filename,
					call,
					"createReactCompatHost requires a local named Strong 'use dom bindings' template",
				);
			const tag = call.arguments.length === 1 ? 'div' : unwrap(call.arguments[1])?.value;
			const plan = planView(fn, filename, source, imports, lexical, null, true);
			const derive = projectReactHost(plan, fn, tag, filename, lexical, imports);
			const basename = filename.split(/[\\/]/).pop();
			const id = `d:${strongHash(`octane:react-host:1\0${basename}\0${source.slice(fn.start, fn.end)}`)}`;
			const server =
				helpers.server || imports.get(call.callee.name).source === 'octane/react/server';
			let descriptor = server
				? b.literal(id)
				: scalarDescriptor({ ...plan, id, handoff: null, signalIndices: [] }, lexical, added);
			if (derive) {
				if (server) descriptor = b.object([b.prop('init', b.id('id'), descriptor)]);
				descriptor.properties.push(b.prop('init', b.id('derive'), derive));
			}
			if (helpers.typescript)
				descriptor = b.ts_as(
					b.ts_as(descriptor, b.ts_keyword_type('unknown')),
					b.ts_type_query(b.id(fn.id.name)),
				);
			replacements.set(call, {
				...call,
				arguments: [inheritHookMemoOrigin(descriptor, argument), ...call.arguments.slice(1)],
				__octanePure: true,
			});
			views.add(fn);
		}
	}
	const remaining = remainingReferences(ast, lexical, new Set([...views, ...replacements.keys()]));
	for (const name of remaining)
		if (isReactHostFactory(imports.get(name)))
			error(
				filename,
				imports.get(name).specifier,
				'createReactCompatHost must initialize a module-scope const directly',
			);
	for (const fn of views) {
		if (!ast.body.includes(fn) || remaining.has(fn.id.name)) continue;
		// Preserve typeof Host and the factory's inferred props without shipping its render body.
		replacements.set(
			fn,
			helpers.typescript
				? {
						...fn,
						type: 'TSDeclareFunction',
						declare: true,
						body: null,
						returnType: fn.returnType ?? b.ts_type_annotation(b.ts_keyword_type('unknown', fn), fn),
					}
				: null,
		);
	}
	if (views.size > 0)
		pruneImports(ast, replacements, (name) => {
			const binding = imports.get(name);
			return (
				binding?.source === 'octane/behavior' &&
				binding.imported === 'unbound' &&
				!remaining.has(name)
			);
		});
	return { views, added };
}

/** Lower only statically proven imported calls; authored types keep the real view import. */
function lowerAdoptions(ast, filename) {
	const imports = importedBindings(ast);
	const intrinsics = new Set(
		[...imports]
			.filter(
				([, value]) =>
					value.source === 'octane/behavior' &&
					['adoptBindings', 'mountBindings'].includes(value.imported),
			)
			.map(([name]) => name),
	);
	if (intrinsics.size === 0) return ast;
	const lexical = createLexicalAnalysis(ast);
	const replacements = new Map();
	const consumed = new Set();
	const added = [];
	const names = new Set();
	const constructionRequests = new Set();
	walk(ast, (node) => {
		if (node.type === 'Identifier') names.add(node.name);
		if (
			node.type !== 'CallExpression' ||
			node.callee?.type !== 'Identifier' ||
			!intrinsics.has(node.callee.name) ||
			imports.get(node.callee.name).imported !== 'mountBindings' ||
			lexical.resolveBinding(lexical.nodeScopes.get(node.callee), node.callee.name)?.scope !==
				lexical.rootScope
		)
			return;
		const view = unwrap(node.arguments[1]);
		const imported = view?.type === 'Identifier' ? imports.get(view.name) : null;
		if (
			imported?.specifier.type === 'ImportSpecifier' &&
			lexical.resolveBinding(lexical.nodeScopes.get(view), view.name)?.scope === lexical.rootScope
		)
			constructionRequests.add(
				`${imported.source}?${DOM_BINDINGS_QUERY}=${encodeURIComponent(imported.imported)}`,
			);
	});
	const allocate = (prefix) => {
		let name = prefix;
		for (let index = 1; names.has(name); index++) name = `${prefix}${index}`;
		names.add(name);
		return name;
	};
	const helpers = new Map();
	const queryLocals = new Map();
	walk(ast, (node) => {
		if (
			node.type !== 'CallExpression' ||
			node.callee?.type !== 'Identifier' ||
			!intrinsics.has(node.callee.name)
		)
			return;
		if (
			lexical.resolveBinding(lexical.nodeScopes.get(node.callee), node.callee.name)?.scope !==
			lexical.rootScope
		)
			return;
		const view = unwrap(node.arguments[1]);
		const intrinsic = imports.get(node.callee.name).imported;
		const imported = view?.type === 'Identifier' ? imports.get(view.name) : null;
		if (
			node.optional ||
			node.arguments.length < 3 ||
			node.arguments.length > 4 ||
			node.arguments.some((arg) => arg.type === 'SpreadElement') ||
			!imported?.imported ||
			imported.specifier.type !== 'ImportSpecifier' ||
			lexical.resolveBinding(lexical.nodeScopes.get(view), view.name)?.scope !==
				lexical.rootScope ||
			/[?#]/.test(imported.source)
		) {
			error(
				filename,
				node,
				'adoptBindings requires a directly imported named view and explicit root, source and options arguments',
			);
		}
		let helper = helpers.get(intrinsic);
		if (intrinsic === 'mountBindings' && helper === undefined) {
			helper = allocate(`_$${intrinsic}`);
			helpers.set(intrinsic, helper);
			added.push(
				inheritHookMemoOrigin(b.imports([[`__${intrinsic}`, helper]], 'octane/dom-bindings'), node),
			);
		}
		const adoptionRequest = `${imported.source}?${DOM_BINDINGS_QUERY}=${encodeURIComponent(imported.imported)}`;
		const request = `${adoptionRequest}${constructionRequests.has(adoptionRequest) ? `&${DOM_BINDINGS_MOUNT_QUERY}=1` : ''}`;
		let local = queryLocals.get(request);
		if (local === undefined) {
			local = allocate('_$bindingView');
			queryLocals.set(request, local);
			added.push(inheritHookMemoOrigin(b.imports([['default', local]], request), node));
		}
		consumed.add(node.callee);
		consumed.add(view);
		// Replace leaves so nested adoptions in source/options remain traversable.
		// The artifact selects its own implementation. A generic adopter would
		// retain fixed-layout machinery even when every view is structural.
		replacements.set(
			node.callee,
			inheritHookMemoOrigin(
				intrinsic === 'adoptBindings' ? b.member(b.id(local), 'adopt') : b.id(helper),
				node.callee,
			),
		);
		replacements.set(view, inheritHookMemoOrigin(b.id(local), view));
	});
	const remaining = remainingReferences(ast, lexical, consumed);
	for (const name of intrinsics) {
		if (remaining.has(name))
			error(
				filename,
				imports.get(name).specifier,
				'adoptBindings must be called directly in a compiler-owned .tsrx/.tsx module',
			);
	}
	const candidates = new Set([...consumed].map((node) => node.name));
	pruneImports(ast, replacements, (name) => candidates.has(name) && !remaining.has(name));
	const lowered = mapCow(ast, replacements);
	return { ...lowered, body: [...added, ...lowered.body] };
}

function remainingReferences(ast, lexical, consumed) {
	const remaining = new Set();
	function visit(node, parent, key) {
		if (!node || consumed.has(node)) return;
		if (
			isRuntimeReference(node, lexical, parent, key) &&
			lexical.resolveBinding(lexical.nodeScopes.get(node) ?? lexical.rootScope, node.name)
				?.scope === lexical.rootScope
		)
			remaining.add(node.name);
		forEachRuntimeAstChild(node, (child, childKey) => visit(child, node, childKey));
	}
	visit(ast);
	return remaining;
}

function pruneImports(ast, replacements, remove) {
	for (const node of ast.body) {
		if (node.type !== 'ImportDeclaration') continue;
		const specifiers = node.specifiers.filter((specifier) => !remove(specifier.local.name));
		if (specifiers.length !== node.specifiers.length)
			replacements.set(node, specifiers.length === 0 ? null : { ...node, specifiers });
	}
}

/** A module specifier for `to`, resolved from the module at `from`. */
function relativeModuleRequest(from, to) {
	const fromDirectory = from.replace(/\\/g, '/').split('/').slice(0, -1);
	const target = to.replace(/\\/g, '/').split('/');
	let shared = 0;
	while (
		shared < fromDirectory.length &&
		shared < target.length - 1 &&
		fromDirectory[shared] === target[shared]
	)
		shared++;
	const up = fromDirectory.length - shared;
	return (up === 0 ? './' : '../'.repeat(up)) + target.slice(shared).join('/');
}

/**
 * Answer an independent island's activator request. Only this module can prove
 * that its export is a zero-argument binding view, which activates without the
 * renderer; any other export forwards to the host's renderer island module.
 */
function bindingIslandModule(ast, filename, island) {
	const view = ast.body.find(
		(statement) =>
			statement.type === 'ExportNamedDeclaration' &&
			statement.declaration?.type === 'FunctionDeclaration' &&
			statement.declaration.id?.name === island.exportName,
	)?.declaration;
	const origin = view ?? ast.body[0] ?? ast;
	const self = './' + filename.replace(/\\/g, '/').split('/').pop();
	if (view && view.params.length === 0 && statements(view).some(isDirective)) {
		return {
			...ast,
			body: [
				inheritHookMemoOrigin(
					b.imports(
						[['default', '_$bindingIslandView']],
						formatDomBindingRequest(self, { exportName: island.exportName }),
					),
					origin,
				),
				inheritHookMemoOrigin(
					b.imports(
						[['__createBindingIslandActivator', '_$createBindingIslandActivator']],
						'octane/dom-binding-island',
					),
					origin,
				),
				inheritHookMemoOrigin(
					b.export_default(
						b.call(b.id('_$createBindingIslandActivator'), b.id('_$bindingIslandView')),
					),
					origin,
				),
			],
		};
	}
	return {
		...ast,
		body: [
			inheritHookMemoOrigin(
				b.export(
					null,
					[b.export_specifier('default')],
					[],
					'value',
					b.literal(
						hydrateBoundaryRequest(
							relativeModuleRequest(filename, island.host),
							island.boundary,
							`&${HYDRATE_ISLAND_RENDERER_QUERY}=1`,
						),
					),
				),
				origin,
			),
		],
	};
}

/** Annotate normal SSR/client output, or select a pure adoption descriptor Program. */
export function prepareDomBindings(ast, source, filename, selectedExport, helpers) {
	if (helpers.island) return bindingIslandModule(ast, filename, helpers.island);
	if (
		helpers.fixedPropNames !== null &&
		helpers.fixedPropNames !== undefined &&
		(!Array.isArray(helpers.fixedPropNames) ||
			helpers.fixedPropNames.some((name) => typeof name !== 'string'))
	)
		throw new Error('Octane domBindingFixedProps must be an array of child prop names.');
	const fixedChildProps = helpers.fixedPropNames?.length ? new Set(helpers.fixedPropNames) : null;
	const imports = importedBindings(ast);
	// Binding state goes on a copy: the analysis is shared and frozen.
	const lexical = { ...createLexicalAnalysis(ast) };
	lexical.domBindingImportedReads = new Set();
	lexical.domBindingSourceSamples = new Set();
	lexical.domBindingReadExclusions = new WeakSet();
	lexical.domBindingConstants = new Map(
		ast.body.flatMap((statement) => {
			const declaration = statement.declaration ?? statement;
			return declaration.type === 'VariableDeclaration' && declaration.kind === 'const'
				? declaration.declarations
						.filter((item) => item.id.type === 'Identifier' && item.init)
						.map((item) => [item.id.name, item])
				: [];
		}),
	);
	const plans = new Map();
	const replacements = new Map();
	const localFunctions = new Map();
	const exportedBindingViews = new Set();
	for (const statement of ast.body) {
		const fn = statement.declaration ?? statement;
		if (fn.type !== 'FunctionDeclaration' || !fn.id) continue;
		localFunctions.set(fn.id.name, fn);
		if (statement.type === 'ExportNamedDeclaration' && statements(fn).some(isDirective))
			exportedBindingViews.add(fn);
	}
	// Local child views may recurse into each other, so programs are planned depth
	// first with Tarjan's bookkeeping. A view that enters one still open joins
	// its strongly connected component, which completes as one unit once the
	// first of its members to be entered finishes.
	const visits = new Map();
	const openVisits = [];
	const planning = [];
	let nextVisit = 0;
	// Local child views each view enters on every path, with the first such call.
	const everyPathCalls = new Map();
	const programNames = new Set(imports.keys());
	const localConstants = new Map();
	walk(ast, (node) => {
		if (node.type === 'Identifier') programNames.add(node.name);
		if (node.type === 'VariableDeclaration' && node.kind === 'const') {
			for (const declaration of node.declarations) {
				if (declaration.id.type !== 'Identifier' || !declaration.init) continue;
				const scope = lexical.resolveBinding(
					lexical.nodeScopes.get(declaration.id),
					declaration.id.name,
				)?.scope;
				if (!scope || scope === lexical.rootScope) continue;
				if (!localConstants.has(scope)) localConstants.set(scope, new Map());
				localConstants.get(scope).set(declaration.id.name, declaration);
			}
		}
	});
	const localDeclaration = (node) =>
		node?.type === 'Identifier'
			? localConstants
					.get(lexical.resolveBinding(lexical.nodeScopes.get(node), node.name)?.scope)
					?.get(node.name)
			: null;
	lexical.domBindingLocalDeclaration = localDeclaration;
	const readsImportedSignal = (fn) => {
		const scope = lexical.nodeScopes.get(fn.body) ?? lexical.rootScope;
		let found = false;
		walk(fn.body, (node) => {
			if (found || isMountEffectShape(node)) return false;
			// Native adapters sample at delivery; they never subscribe.
			if (
				(node.type === 'JSXAttribute' || node.type === 'Attribute') &&
				/^(?:ref|on[A-Z].*)$/.test(attrName(node) ?? '')
			)
				return false;
			if (
				signalReadName(node) !== null &&
				importedReadReceiver(unwrap(node.callee).object, imports, lexical, scope)
			)
				found = true;
		});
		return found;
	};
	const callbackFor = (expression) => {
		let value = unwrap(expression);
		const seen = new Set();
		while (value?.type === 'Identifier') {
			const declaration = localDeclaration(value);
			if (!declaration || seen.has(declaration)) return null;
			seen.add(declaration);
			value = unwrap(declaration.init);
		}
		return ['ArrowFunctionExpression', 'FunctionExpression'].includes(value?.type) ? value : null;
	};
	lexical.domBindingCallback = callbackFor;
	const scalarPlans = new WeakMap();
	const scalarFor = (fn, render) => {
		if (scalarPlans.has(fn)) return scalarPlans.get(fn);
		const structural =
			fn.params[0]?.type === 'ObjectPattern' ||
			needsBindingProgram(render, isUnbound) ||
			statements(fn).some(
				(statement) =>
					isMountEffectShape(statement) ||
					(statement.type === 'VariableDeclaration' &&
						statement.declarations.some((declaration) => callbackFor(declaration.init))),
			) ||
			// Only a program subscribes to the imported signals its projections read.
			readsImportedSignal(fn);
		const scalar = structural ? null : planView(fn, filename, source, imports, lexical);
		scalarPlans.set(fn, scalar);
		return scalar;
	};
	const allocateProgramName = (prefix) => {
		let name = prefix;
		for (let i = 1; programNames.has(name); i++) name = `${prefix}${i}`;
		programNames.add(name);
		return name;
	};
	lexical.domBindingAllocateName = allocateProgramName;
	lexical.domBindingCanCarrySignal = helpers.canCarryDirectSignalHandle;
	const refCallbacks = [];
	walk(ast, (node) => {
		if ((node.type === 'JSXAttribute' || node.type === 'Attribute') && attrName(node) === 'ref') {
			const callback = callbackFor(attrValueForBinding(node));
			if (callback) refCallbacks.push(callback);
		}
	});
	const refDependencies = refCallbacks.length
		? helpers.analyzeCallbackDependencies(ast, refCallbacks)
		: new Map();
	const isUnbound = (expression) => {
		const value = unwrap(expression);
		const callee = unwrap(value?.callee);
		if (value?.type !== 'CallExpression' || callee?.type !== 'Identifier') return false;
		const imported = imports.get(callee.name);
		return (
			imported?.source === 'octane/behavior' &&
			imported.imported === 'unbound' &&
			lexical.resolveBinding(lexical.nodeScopes.get(callee), callee.name)?.scope ===
				lexical.rootScope
		);
	};
	// Every member of a recursive unit enters every other member, so each one
	// needs the whole unit's capabilities, imports and hoists. Each member's
	// descriptor is declared before any hoist that enters it; the roots, which
	// enter each other, are attached once every descriptor exists.
	const completeCycle = (members) => {
		const plans = members.map((member) => member.plan);
		for (const capability of [
			'signals',
			'controls',
			'hostOperations',
			'initialOperations',
			'styles',
			'projectionsEnabled',
			'lists',
			'tries',
			'mounts',
		]) {
			const value = plans.some((plan) => plan[capability]);
			for (const plan of plans) plan[capability] = value;
		}
		// A control anywhere in the unit rules out structural handoff for each member.
		for (const plan of plans) plan.structural &&= !plan.controls;
		for (const member of members) member.finish();
		const dependencies = [...new Set(plans.flatMap((plan) => plan.dependencies))];
		const expressions = [...new Set(plans.flatMap((plan) => plan.expressions))];
		const childPrograms = new Set(plans.flatMap((plan) => [...plan.childPrograms]));
		const hoists = [
			...members.map((member) =>
				inheritHookMemoOrigin(
					b.const(
						b.id(member.descriptor),
						b.object([
							b.prop('init', b.id('id'), b.literal(member.plan.id)),
							b.prop('init', b.id('root'), b.literal(null)),
							...(member.plan.prepareProps
								? [b.prop('init', b.id('prepareProps'), member.plan.prepareProps)]
								: []),
						]),
					),
					member.fn,
				),
			),
			...new Set(plans.flatMap((plan) => plan.hoists)),
			...members.map((member) =>
				inheritHookMemoOrigin(
					b.stmt(b.assignment('=', b.member(b.id(member.descriptor), 'root'), member.plan.root)),
					member.fn,
				),
			),
		];
		for (const member of members)
			Object.assign(member.plan, {
				dependencies,
				expressions,
				childPrograms,
				hoists,
				descriptor: member.descriptor,
			});
	};
	const programFor = (fn, render, props = null, annotationsOnly = false, fixedProps = null) => {
		// Specializing a recursive call could fold a new primitive at every depth,
		// as in `depth={depth + 1}`, so recursion uses the generic program.
		if (fixedProps?.length && planning.some((visit) => visit.fn === fn)) fixedProps = null;
		// Caller prop names shape a plan only through its rest parameter.
		const shape = fn.params[0]?.properties?.some((property) => property.type === 'RestElement')
			? props
			: null;
		const key = annotationsOnly
			? 'annotations'
			: JSON.stringify(fixedProps?.length ? [shape, fixedProps] : shape);
		const known = visits.get(fn)?.get(key);
		if (known) {
			// An annotation pass merges nothing from its children, so a recursive one
			// receives its own still-open pass (null) and carries on.
			if (annotationsOnly || !known.onStack) return known.plan;
			const caller = planning.at(-1);
			caller.low = Math.min(caller.low, known.index);
			known.descriptor ??= allocateProgramName('_bindingChild');
			return { cycle: known.descriptor };
		}
		const visit = {
			fn,
			index: nextVisit,
			low: nextVisit,
			onStack: !annotationsOnly,
			descriptor: null,
			plan: null,
			finish: null,
		};
		nextVisit++;
		if (!visits.has(fn)) visits.set(fn, new Map());
		visits.get(fn).set(key, visit);
		if (!annotationsOnly) {
			openVisits.push(visit);
			planning.push(visit);
		}
		const rest = bindingRestSpreads(fn, render, props, lexical, filename);
		const setup = statements(fn)
			.filter((statement) => statement.type === 'VariableDeclaration')
			.flatMap((statement) => statement.declarations);
		for (const declaration of annotationsOnly ? [] : setup)
			if (!callbackFor(declaration.init))
				assertProjection(
					declaration.init,
					filename,
					imports,
					lexical,
					lexical.nodeScopes.get(fn.body) ?? lexical.rootScope,
				);
		const setupBindings = bindingSetup(fn, lexical);
		const scalar = !annotationsOnly && exportedBindingViews.has(fn) ? scalarFor(fn, render) : null;
		let fixedText = null;
		if (scalar?.handoff === 'view')
			for (let index = 0; index < scalar.bindings.length; index++)
				if (scalar.bindings[index][1] === 'text')
					(fixedText ??= new Set()).add(scalar.values[index]);
		const fixed = fixedBindingProps(fn, fixedProps, lexical, localDeclaration, isRuntimeReference);
		const effects = statements(fn)
			.filter(isMountEffectShape)
			.map((statement) => {
				const call = unwrap(statement.expression);
				const hook = imports.get(call.callee.name);
				if (
					hook?.source !== 'octane' ||
					hook.imported !== call.callee.name ||
					lexical.resolveBinding(lexical.nodeScopes.get(call.callee), call.callee.name)?.scope !==
						lexical.rootScope
				)
					error(
						filename,
						call,
						`binding effects must call ${call.callee.name} imported from 'octane'`,
					);
				return call.arguments[0];
			});
		const projectionBody = (value, expressions, temporaries = []) => {
			value = fixed.fold(value);
			const required = new Set();
			const visit = (expression) =>
				walk(expression, (node, parent, key) => {
					if (!isRuntimeReference(node, lexical, parent, key)) return;
					const binding = setupBindings.get(node.name);
					const declaration =
						binding?.scope ===
						lexical.resolveBinding(lexical.nodeScopes.get(node) ?? lexical.rootScope, node.name)
							?.scope
							? binding?.declaration
							: undefined;
					if (!declaration || required.has(declaration)) return;
					required.add(declaration);
					visit(fixed.fold(declaration.init));
				});
			visit(value);
			for (const temporary of temporaries) {
				const expression = temporary.declarations[0].init;
				visit(expression);
				expressions.push(expression);
			}
			if (required.size === 0 && temporaries.length === 0) return value;
			const declarations = setup.filter((declaration) => required.has(declaration));
			expressions.push(...declarations.map((declaration) => fixed.fold(declaration.init)));
			return b.block([
				...declarations.map((declaration) =>
					inheritHookMemoOrigin(b.const(declaration.id, fixed.fold(declaration.init)), declaration),
				),
				...temporaries,
				b.return(value),
			]);
		};
		const context = {
			fixedText,
			source,
			filename,
			helpers,
			isUnbound,
			mapCow,
			imports,
			lexical,
			readExclusions: lexical.domBindingReadExclusions,
			allocateProgramName,
			projectionBody,
			annotationsOnly,
			effects,
			fixed,
			fixedChildProps,
			restSites: rest.sites,
			parameterNames: bindingParameterNames(fn.params[0], filename),
			refDependencies: (expression) => {
				const records = refDependencies.get(callbackFor(expression)) ?? null;
				if (records?.some((record) => callbackFor(record.node)))
					error(filename, expression, 'native ref callbacks cannot capture local callbacks');
				return records;
			},
			isChildSlot: (expression) => {
				const value = unwrap(expression);
				const parameter = fn.params[0];
				const member =
					value?.type === 'MemberExpression' &&
					!value.optional &&
					(value.computed ? value.property.value : value.property.name) === 'children';
				let reference = member ? value.object : null;
				let binding = parameter;
				if (parameter?.type === 'ObjectPattern') {
					const children = parameter.properties.find(
						(property) =>
							property.type === 'Property' &&
							(property.key.name ?? property.key.value) === 'children' &&
							(member ||
								(property.value.type === 'AssignmentPattern' ? property.value.left : property.value)
									.name === value?.name),
					);
					if (member) {
						if (children) return false;
						binding = parameter.properties.find(
							(property) => property.type === 'RestElement',
						)?.argument;
					} else {
						reference = value;
						binding = children?.value;
					}
				}
				const fallback = binding?.type === 'AssignmentPattern' ? binding.right : null;
				if (fallback) binding = binding.left;
				const matches =
					reference?.type === 'Identifier' &&
					reference.name === binding?.name &&
					lexical.resolveBinding(lexical.nodeScopes.get(reference), reference.name)?.scope ===
						lexical.resolveBinding(lexical.nodeScopes.get(binding), binding.name)?.scope;
				if (matches && fallback && fallback.value !== null)
					error(filename, fallback, 'binding child slot defaults must be null');
				return matches;
			},
			canCarryValue: (expression) => {
				if (!helpers.canCarryDirectSignalHandle(expression)) return false;
				let renderable = false;
				walk(expression, (node) => {
					if (node.type.startsWith('JSX')) renderable = true;
				});
				return !renderable;
			},
			localProgram: (name, props, annotationsOnly = false, fixedProps = null, everyPath = null) => {
				const child = localFunctions.get(name);
				if (!child) return null;
				if (everyPath !== null) {
					if (!everyPathCalls.has(fn)) everyPathCalls.set(fn, new Map());
					if (!everyPathCalls.get(fn).has(child)) everyPathCalls.get(fn).set(child, everyPath);
				}
				return programFor(
					child,
					bindingRender(child, filename, false),
					props,
					annotationsOnly,
					fixedProps,
				);
			},
			nativePlan: (element, namespace, ancestors) =>
				planView(fn, filename, source, imports, lexical, { element, namespace, ancestors }),
			assertProjection: (expression) =>
				assertProjection(
					expression,
					filename,
					imports,
					lexical,
					lexical.nodeScopes.get(fn.body) ?? lexical.rootScope,
				),
			assertAdapter: (expression) => {
				const seen = new Set();
				const visit = (value) =>
					walk(value, (node, parent, key) => {
						if (node.type.startsWith('TS') && !UNWRAP.has(node.type)) return false;
						if (!isRuntimeReference(node, lexical, parent, key)) return;
						if (
							lexical.resolveBinding(lexical.nodeScopes.get(node) ?? lexical.rootScope, node.name)
								?.scope === lexical.rootScope &&
							!imports.has(node.name)
						)
							error(
								filename,
								node,
								'native adapters must receive module-local callbacks through props or imports',
							);
						const declaration = localDeclaration(node);
						if (declaration && callbackFor(declaration.init) && !seen.has(declaration)) {
							seen.add(declaration);
							visit(declaration.init);
						}
					});
				visit(expression);
			},
		};
		const plan = planBindingProgram(fn, rest.render, context);
		visit.plan = plan;
		// Handoff proof reads the capabilities of every entered child, so a
		// recursive member finishes only once its whole unit has completed.
		const finish = () => {
			const authored =
				!annotationsOnly && rest.hasRest
					? planBindingProgram(fn, render, { ...context, annotationsOnly: true })
					: plan;
			if (annotationsOnly) {
				const structuralPresentation =
					!rest.hasRest && plan.structural && fn.body.type === 'JSXCodeBlock';
				replacements.set(fn, {
					...mapCow(fn, authored.replacements),
					_octaneBindingView: { id: plan.id },
					_octanePresentationHydration: {
						id: plan.id,
						supported: structuralPresentation,
						...(structuralPresentation ? { structural: true } : {}),
						...(rest.hasRest && fn.body.type === 'JSXCodeBlock'
							? { structural: true, conditionalRest: true }
							: {}),
					},
				});
				return;
			}
			const field = (name) =>
				plan.root.properties.find((property) => property.key.name === name)?.value;
			const fixedPresentation =
				!rest.hasRest &&
				fn.body.type === 'JSXCodeBlock' &&
				!plan.controls &&
				field('regions').elements.length === 0 &&
				field('bindings').elements.every((binding) => binding.elements[1].value !== 'text');
			const conditionalRest =
				rest.hasRest && rest.conditional && plan.structural && fn.body.type === 'JSXCodeBlock';
			plan.structural &&= !rest.hasRest && fn.body.type === 'JSXCodeBlock';
			const structuralPresentation = !fixedPresentation && plan.structural;
			let createHandoff;
			if (structuralPresentation || conditionalRest) {
				createHandoff = allocateProgramName('_bindingHandoff');
				plan.dependencies.push(
					inheritHookMemoOrigin(
						b.imports(
							[['__createStructuralBindingHandoff', createHandoff]],
							'octane/dom-binding-program',
						),
						fn,
					),
				);
			}
			plan.root = {
				...plan.root,
				properties: [
					...plan.root.properties,
					b.prop(
						'init',
						b.id('handoff'),
						b.literal(structuralPresentation ? 'structural' : fixedPresentation),
					),
					...(createHandoff ? [b.prop('init', b.id('createHandoff'), b.id(createHandoff))] : []),
					// A receipt is not a lease capability. The runtime must explicitly
					// validate the caller/range and prepare its host writers before takeover.
					...(rest.hasRest && props !== null
						? [b.prop('init', b.id('closedProps'), b.array(props.map((name) => b.literal(name))))]
						: []),
					...(conditionalRest ? [b.prop('init', b.id('conditionalRest'), b.literal(true))] : []),
				],
			};
			if (scalar?.handoff !== 'view')
				replacements.set(fn, {
					...mapCow(fn, authored.replacements),
					_octaneBindingView: { id: plan.id },
					// Normal renderer ownership transfer is narrower than binding-program
					// adoption. Keep its proof separate from the existing SSR view stamp.
					_octanePresentationHydration: {
						id: plan.id,
						supported: fixedPresentation || structuralPresentation,
						...(field('nodes').elements.some((node) => node.elements[5]?.value === 'value')
							? { nativeControl: true }
							: {}),
						...(structuralPresentation || conditionalRest ? { structural: true } : {}),
						...(conditionalRest ? { conditionalRest: true } : {}),
					},
				});
		};
		if (annotationsOnly) {
			finish();
			return plan;
		}
		planning.pop();
		const caller = planning.at(-1);
		if (caller) caller.low = Math.min(caller.low, visit.low);
		if (visit.low < visit.index) {
			// This view entered an earlier open view and completes with its unit.
			visit.finish = finish;
			visit.descriptor ??= allocateProgramName('_bindingChild');
			return { cycle: visit.descriptor };
		}
		const members = openVisits.splice(openVisits.indexOf(visit));
		for (const member of members) member.onStack = false;
		// Only a recursive unit entered its first member while that member was open.
		if (visit.descriptor === null) {
			finish();
			return plan;
		}
		visit.finish = finish;
		completeCycle(members);
		return plan;
	};
	const reactHosts = helpers.reactHosts
		? lowerReactHosts(
				ast,
				source,
				filename,
				helpers,
				lexical,
				imports,
				localFunctions,
				replacements,
			)
		: null;
	walk(ast, (node, parent) => {
		if (
			!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)
		)
			return;
		const setup = statements(node);
		if (!setup.some(isDirective)) return;
		if (reactHosts?.views.has(node) && replacements.has(node)) return false;
		if (
			!reactHosts?.views.has(node) &&
			(node.type !== 'FunctionDeclaration' ||
				parent?.type !== 'ExportNamedDeclaration' ||
				!ast.body.includes(parent) ||
				!node.id)
		) {
			error(filename, node, 'binding views must be named top-level exported functions');
		}
		const render = bindingRender(node, filename);
		if (
			selectedExport !== node.id.name &&
			bindingRestSpreads(node, render, null, lexical, filename).hasRest
		) {
			programFor(node, render, null, true);
			return false;
		}
		const scalar = scalarFor(node, render);
		const structural = scalar === null;
		const textareaHandoff =
			scalar !== null && scalar.allSetupProjected && canHandoffTextareaView(scalar);
		if (structural || textareaHandoff || (helpers.mount && selectedExport === node.id.name)) {
			const plan = programFor(
				node,
				render,
				selectedExport === node.id.name ? helpers.props : null,
				false,
				selectedExport === node.id.name ? helpers.fixedProps : null,
			);
			if (!structural && !textareaHandoff) plan.scalar = scalar;
			plans.set(node.id.name, plan);
			return false;
		}
		const plan = scalar;
		plans.set(node.id.name, plan);
		const rewritten = new Map([...plan.unbound, ...plan.classAttributes]);
		// Rewrite from leaves to root so parent replacements retain every child
		// address and stripped ownership intrinsic without mutating the parser AST.
		for (let index = plan.elements.length - 1; index >= 0; index--) {
			if (index !== 0 && !plan.addressed) continue;
			const element = plan.elements[index];
			const markers = [];
			if (index === 0) {
				markers.push(
					inheritHookMemoOrigin(b.jsx_attribute(b.jsx_id(MARKER), b.literal(plan.id)), element),
				);
			}
			if (plan.addressed) {
				markers.push(
					inheritHookMemoOrigin(
						b.jsx_attribute(b.jsx_id(NODE_MARKER), b.literal(`${plan.id}:${index}`)),
						element,
					),
				);
			}
			const target = mapCow(element, rewritten);
			rewritten.set(
				element,
				target.openingElement
					? {
							...target,
							openingElement: {
								...target.openingElement,
								attributes: [...target.openingElement.attributes, ...markers],
							},
						}
					: { ...target, attributes: [...target.attributes, ...markers] },
			);
		}
		for (const [node, replacement] of rewritten) replacements.set(node, replacement);
		if (!plan.handoff)
			replacements.set(node, {
				...mapCow(node, rewritten),
				_octaneScalarBindingClaims: true,
			});
		else
			replacements.set(node, {
				...mapCow(node, rewritten),
				...(plan.handoff === 'view' ? { _octaneScalarBindingClaims: true } : {}),
				_octanePresentationHydration: {
					id: plan.id,
					supported: true,
					...(plan.handoff === 'host'
						? { host: true, unboundAttributes: plan.unboundAttributes }
						: { structural: true, fixed: true }),
				},
			});
	});
	// Recursion that enters a view again on every path never ends, in the
	// browser or on the server. Each such cycle must pass through a branch,
	// list or caller slot.
	const entered = new Map();
	const path = [];
	const assertRecursionEnds = (fn) => {
		entered.set(fn, false);
		path.push(fn);
		for (const [child, call] of everyPathCalls.get(fn) ?? []) {
			if (entered.get(child) === false) {
				const cycle = [...path.slice(path.indexOf(child)), child].map((view) => view.id.name);
				error(
					filename,
					call,
					`binding view ${child.id.name} renders itself on every path (${cycle.join(' → ')}); place the recursive call inside @if, @for or @try`,
				);
			}
			if (!entered.has(child)) assertRecursionEnds(child);
		}
		path.pop();
		entered.set(fn, true);
	};
	for (const fn of everyPathCalls.keys()) if (!entered.has(fn)) assertRecursionEnds(fn);
	if (selectedExport !== null) {
		const plan = plans.get(selectedExport);
		if (!plan)
			error(
				filename,
				ast,
				`export ${JSON.stringify(selectedExport)} is not an opted-in static binding view`,
			);
		helpers.collectConstants?.(
			shareableConstants(
				ast,
				[...projectionDependencies(plan, lexical)].filter((name) =>
					lexical.domBindingConstants.has(name),
				),
				lexical,
				imports,
			),
		);
		return checkImportedBindingReads(
			projectProgram(ast, plan, filename, lexical),
			lexical,
			Boolean(plan.root),
		);
	}
	if (helpers.collectConstants) {
		const names = new Set();
		for (const fn of new Set(
			[...plans.values()].map((plan) => plan.fn).concat([...visits.keys()]),
		)) {
			// Open rest-prop views only need annotations in the ordinary renderer;
			// their authored body still identifies the shared module constants.
			for (const name of projectionDependencies({ values: fn }, lexical)) {
				if (lexical.domBindingConstants.has(name)) names.add(name);
			}
		}
		helpers.collectConstants(shareableConstants(ast, [...names], lexical, imports));
	}
	const lowered = mapCow(ast, replacements);
	return lowerAdoptions(
		reactHosts?.added.length
			? { ...lowered, body: [...lowered.body, ...reactHosts.added] }
			: lowered,
		filename,
	);
}
