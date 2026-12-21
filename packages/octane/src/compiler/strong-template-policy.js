import { armJump } from './arm-exits.js';
import {
	createLexicalAnalysis,
	forEachRuntimeAstChild,
	isIdentifierReference,
	isJsxBindingReference,
} from './compile-universal.js';
import { createRendererRegionResolver } from './renderer-boundaries.js';
import { logicalJsxSuggestion } from './strong-fixes.js';

const COMPAT_EXPORTS = new Set(['unstable_batchedUpdates', 'StrictMode']);
// APIs that build or inspect element descriptors, by import source.
const ELEMENT_EXPORTS = new Set([
	'createElement',
	'cloneElement',
	'isValidElement',
	'Children',
	'descriptorChildren',
]);
const JSX_RUNTIME_EXPORTS = new Set(['jsx', 'jsxs', 'jsxDEV', 'Fragment']);
const JSX_RUNTIME = /^octane\/(?:strong\/)?jsx(?:-dev)?-runtime$/;
const SUPPRESSION_PROPS = new Set(['suppressHydrationWarning', 'suppressNativeChangeWarning']);
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const LOOP = /^(?:For|While|DoWhile)/;
// Octane can render one of these for the whole page, however many rows hold it.
const RESOURCE_TAGS = new Set(['link', 'script', 'style']);
const SKIP_KEYS = new Set(['type', 'loc', 'start', 'end', 'range', 'metadata', 'parent']);

// These checks share the Strong visitor's lexical bindings. The policy itself
// never annotates the parser tree or changes the output of valid programs.
export function createStrongTemplatePolicy({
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
}) {
	const pending = [];
	const seen = new WeakMap();
	const jsxReturns = new WeakMap();
	const localComponents = new WeakSet();
	const templateDialect = /\.tsrx(?:[?#]|$)/.test(filename);
	const domAt =
		options.rendererRegionResolver ?? createRendererRegionResolver(ast, source, filename, options);
	function add(code, node, message, suggestions = []) {
		let codes = seen.get(node);
		if (codes?.has(code)) return;
		if (!codes) seen.set(node, (codes = new Set()));
		codes.add(code);
		pending.push({ code, node, message, suggestions });
	}
	function recordComponent(value, lazy = false) {
		if (value?.kind === 'callback-choice') {
			for (const choice of value.values) recordComponent(choice, lazy);
			return;
		}
		if (value?.kind !== 'callback') return;
		if (!lazy) {
			localComponents.add(value.node);
			return;
		}
		// lazy invokes the loader without renderer arguments. Follow a simple
		// local result, leaving arbitrary thenables and imported modules opaque.
		const { node } = value;
		let result = unwrap(node.body);
		if (result.type === 'BlockStatement') {
			if (result.body.length !== 1 || result.body[0].type !== 'ReturnStatement') return;
			result = unwrap(result.body[0].argument);
		}
		const scope = createFunctionScope(node, value.scope);
		const callee = result?.type === 'CallExpression' ? unwrap(result.callee) : null;
		if (
			callee?.type === 'MemberExpression' &&
			!callee.computed &&
			callee.object.name === 'Promise' &&
			!resolve(scope, 'Promise') &&
			callee.property.name === 'resolve'
		) {
			result = unwrap(result.arguments[0]);
		} else if (!node.async) return;
		if (result?.type === 'ObjectExpression') {
			const prop = result.properties.findLast(
				(p) => p.type !== 'Property' || p.computed || (p.key.name ?? p.key.value) === 'default',
			);
			if (prop?.type !== 'Property' || prop.computed || prop.kind !== 'init') return;
			result = prop.value;
		}
		if (result) recordComponent(callableValue(result, scope));
	}
	// The renderer calls bodies with (props, scope, extra) and can supply the
	// block as the receiver. Check source before lowering, including deferred
	// handlers and parameter defaults. Only ordinary functions own a new frame.
	function checkRendererScope(functions, renderRoots, hookNamedRoots) {
		if (!templateDialect) return;
		const component = (fn) =>
			fn.body?.type === 'JSXCodeBlock' ||
			localComponents.has(fn) ||
			(renderRoots.has(fn) && !hookNamedRoots.has(fn));
		const code = 'OCTANE_STRONG_RENDERER_SCOPE';
		const inspect = /\b(?:arguments|this|eval|__s|__block|__extra)\b|\\u/.test(source);
		function walk(node, parent, key, frame) {
			if (!node?.type) return;
			if (FUNCTIONS.has(node.type)) {
				if (component(node)) return;
				if (node.type !== 'ArrowFunctionExpression') frame = false;
			}
			if (node.type === 'StaticBlock' || (parent.type === 'PropertyDefinition' && key === 'value'))
				frame = false;
			const name = node.type === 'ThisExpression' ? 'this' : node.name;
			// ESM forbids runtime bindings named eval. An ambient declaration
			// is erased and must not hide a direct call to the intrinsic.
			if (
				node.type === 'CallExpression' &&
				!node.optional &&
				unwrap(node.callee)?.name === 'eval'
			) {
				add(
					code,
					node.callee,
					'Direct eval can read private renderer bindings. Use an ordinary function.',
				);
			} else if (
				(frame && (name === 'arguments' || name === 'this')) ||
				name === '__s' ||
				name === '__block' ||
				name === '__extra'
			) {
				const lexical = createLexicalAnalysis(ast);
				if (
					node.type === 'ThisExpression' ||
					isJsxBindingReference(node, parent, key) ||
					(node.type === 'Identifier' &&
						(isIdentifierReference(node, parent, key, lexical) || lexical.bindingNodes.has(node)))
				)
					add(
						code,
						node,
						`\`${name}\` can expose or shadow a private renderer input. Use a named props parameter and alias conflicting names.`,
					);
			}
			forEachRuntimeAstChild(node, (child, childKey) => walk(child, node, childKey, frame));
		}
		for (const { node } of functions) {
			if (!component(node)) continue;
			const first = node.params[0]?.name === 'this' ? 1 : 0;
			const props = node.params[first];
			const extra = props?.type === 'RestElement' ? props : node.params[first + 1];
			if (extra)
				add(
					code,
					extra,
					'A Strong component accepts only props. Extra or rest parameters receive private renderer inputs. Destructure additional values from props.',
				);
			if (inspect) {
				if (props) walk(props, node, 'params', true);
				walk(node.body, node, 'body', true);
			}
		}
	}
	function elementApi(name, node) {
		add(
			'OCTANE_STRONG_ELEMENT_API',
			node,
			`\`${name}\` builds or inspects element descriptors, which render through the generic descriptor renderer instead of compiled templates. Write template JSX, pass the component itself (\`icon={Plus}\`), or pass a \`() => @{ … }\` render function.`,
		);
	}
	function namespaceAccess(name, node) {
		if (COMPAT_EXPORTS.has(name))
			add(
				'OCTANE_STRONG_COMPAT_IMPORT',
				node,
				`\`${name}\` is a compatibility API. Remove this access in Strong mode.`,
			);
		else if (ELEMENT_EXPORTS.has(name)) elementApi(name, node);
	}
	// `[value]`, but not `[a, b]`, `[...rows]`, or a hole.
	function singleItemArray(expression) {
		const node = unwrap(expression);
		return (
			node?.type === 'ArrayExpression' &&
			node.elements.length === 1 &&
			node.elements[0] != null &&
			node.elements[0].type !== 'SpreadElement'
		);
	}
	function singleItemFor(node) {
		add(
			'OCTANE_STRONG_SINGLE_ITEM_FOR',
			node,
			'`@for` over a one-item array renders a single row. To remount a subtree when a value changes, key it as in React: wrap it in `<Fragment key={value}>…</Fragment>` or put `key` on its only element or component. To render one value, render it directly.',
		);
	}
	// `const` declarations of one-item literals, and `@for` iterables that are
	// identifiers, as the visitor meets them.
	const singleItemConstants = new Set();
	const iteratedNames = new Set();
	// A loop over `const rows = [value]` is still one row when no other
	// identifier in the module spells `rows`, so nothing can add a row or shadow it.
	function reportSingleItemAliases() {
		const names = new Set();
		for (const id of singleItemConstants) names.add(id.name);
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) walk(child);
				return;
			}
			if (node.type === 'Identifier' && !singleItemConstants.has(node) && !iteratedNames.has(node))
				names.delete(node.name);
			for (const key in node)
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) walk(node[key]);
		})(ast);
		for (const identifier of iteratedNames)
			if (names.has(identifier.name)) singleItemFor(identifier);
	}
	// Whether an arm's setup can end it before its output.
	function mayEndEarly(node, loop) {
		if (!node || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some((child) => mayEndEarly(child, loop));
		if (FUNCTIONS.has(node.type) || node.type?.startsWith('JSX')) return false;
		if (armJump(node, loop, true) !== null) return true;
		const inLoop = loop || LOOP.test(node.type);
		for (const key in node)
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane') && mayEndEarly(node[key], inLoop))
				return true;
		return false;
	}
	// Elements that each row of an `@for` renders, by the loop's iterable. A
	// conditional arm, a callback, a prop value, and the output of a row that can
	// end early are left out: if only one row renders them, a static `id` is unique.
	// A nested `@for` collects its own rows.
	const rowElements = new Map();
	const staticRowIds = [];
	function collectRowElements(value, iterable) {
		const node = unwrap(value);
		switch (node?.type) {
			case 'BlockStatement':
				if (!mayEndEarly(node.body, false))
					for (const statement of node.body) collectRowElements(statement, iterable);
				return;
			case 'JSXCodeBlock':
				collectRowElements(node.render, iterable);
				return;
			case 'JSXTryExpression':
				collectRowElements(node.block, iterable);
				return;
			case 'JSXExpressionContainer':
				collectRowElements(node.expression, iterable);
				return;
			case 'JSXElement':
				if (!RESOURCE_TAGS.has(node.openingElement.name?.name))
					rowElements.set(node.openingElement, iterable);
				// A `<template>` holds a separate tree with its own IDs.
				if (node.openingElement.name?.name === 'template') return;
			// falls through
			case 'JSXFragment':
				for (const child of node.children) collectRowElements(child, iterable);
		}
	}
	function checkKey(expression, scope) {
		const node = unwrap(expression);
		if (!node || typeof node !== 'object' || FUNCTIONS.has(node.type)) return;
		if (Array.isArray(node)) {
			for (const child of node) checkKey(child, scope);
			return;
		}
		if (node.type === 'Identifier' && resolve(scope, node.name)?.strongIndex === true) {
			add(
				'OCTANE_STRONG_INDEX_KEY',
				node,
				'An `@for` key must identify the item independently of its position. Use a stable item ID instead of the loop index.',
			);
			return;
		}
		// Looking up an item by position does not make the returned identity a
		// positional key. Only the receiver, not the lookup index, contributes.
		if (node.type === 'MemberExpression') {
			checkKey(node.object, scope);
			return;
		}
		if (node.type === 'Property') {
			checkKey(node.value, scope);
			return;
		}
		for (const key in node)
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane')) checkKey(node[key], scope);
	}
	function expressionHasJSX(node, aliasIsJSX) {
		const value = unwrap(node);
		if (!value || FUNCTIONS.has(value.type)) return false;
		if (value.type === 'Identifier' && aliasIsJSX) return aliasIsJSX(value);
		if (
			value.type === 'JSXElement' ||
			value.type === 'JSXFragment' ||
			value.type === 'JSXCodeBlock'
		)
			return true;
		if (value.type === 'ConditionalExpression') {
			const test = unwrap(value.test);
			if (test?.type === 'Literal' && typeof test.value === 'boolean')
				return expressionHasJSX(test.value ? value.consequent : value.alternate, aliasIsJSX);
			return (
				expressionHasJSX(value.consequent, aliasIsJSX) ||
				expressionHasJSX(value.alternate, aliasIsJSX)
			);
		}
		if (value.type === 'LogicalExpression')
			return expressionHasJSX(value.left, aliasIsJSX) || expressionHasJSX(value.right, aliasIsJSX);
		if (value.type === 'SequenceExpression')
			return expressionHasJSX(value.expressions.at(-1), aliasIsJSX);
		if (value.type === 'ArrayExpression')
			return value.elements.some((element) => expressionHasJSX(element, aliasIsJSX));
		return false;
	}
	function returnsJSX(fn) {
		if (jsxReturns.has(fn)) return jsxReturns.get(fn);
		const constants = [];
		const returnValues = [];
		function returned(value) {
			if (!value || typeof value !== 'object') return false;
			if (Array.isArray(value)) return value.some(returned);
			if (
				FUNCTIONS.has(value.type) ||
				value.type === 'ClassDeclaration' ||
				value.type === 'ClassExpression'
			)
				return false;
			if (value.type === 'ReturnStatement') {
				returnValues.push(value.argument);
				return expressionHasJSX(value.argument);
			}
			if (value.type === 'VariableDeclaration' && value.kind === 'const')
				constants.push(...value.declarations);
			for (const key in value)
				if (!SKIP_KEYS.has(key) && !key.startsWith('_octane') && returned(value[key])) return true;
			return false;
		}
		let result = fn.body.type === 'BlockStatement' ? returned(fn.body) : expressionHasJSX(fn.body);
		// Resolve local const aliases only when a mapper contains a JSX-valued
		// initializer. Ordinary data maps pay no additional lexical analysis.
		if (!result && constants.some((declaration) => expressionHasJSX(declaration.init))) {
			const lexical = createLexicalAnalysis(fn);
			const values = new Map();
			for (const declaration of constants) {
				if (declaration.id.type !== 'Identifier') continue;
				const owner = lexical.resolveBinding(
					lexical.nodeScopes.get(declaration.id),
					declaration.id.name,
				)?.scope;
				if (!owner) continue;
				let bindings = values.get(owner);
				if (!bindings) values.set(owner, (bindings = new Map()));
				bindings.set(declaration.id.name, declaration.init);
			}
			const active = new Set();
			function aliasIsJSX(identifier) {
				const owner = lexical.resolveBinding(
					lexical.nodeScopes.get(identifier),
					identifier.name,
				)?.scope;
				const initializer = values.get(owner)?.get(identifier.name);
				if (!initializer || active.has(initializer)) return false;
				active.add(initializer);
				const found = expressionHasJSX(initializer, aliasIsJSX);
				active.delete(initializer);
				return found;
			}
			result = returnValues.some((value) => expressionHasJSX(value, aliasIsJSX));
		}
		jsxReturns.set(fn, result);
		return result;
	}
	function callbackReturnsJSX(callback) {
		if (callback?.kind === 'callback') return returnsJSX(callback.node);
		return callback?.kind === 'callback-choice' && callback.values.some(callbackReturnsJSX);
	}
	function isDirectLogicalJSX(node) {
		const value = unwrap(node);
		if (!value || FUNCTIONS.has(value.type)) return false;
		if (
			value.type === 'JSXElement' ||
			value.type === 'JSXFragment' ||
			value.type === 'JSXCodeBlock' ||
			value.type === 'JSXIfExpression' ||
			value.type === 'JSXForExpression' ||
			value.type === 'JSXSwitchExpression' ||
			value.type === 'JSXTryExpression'
		)
			return true;
		if (value.type === 'LogicalExpression' && value.operator === '&&')
			return isDirectLogicalJSX(value.right);
		if (value.type === 'ConditionalExpression')
			return isDirectLogicalJSX(value.consequent) || isDirectLogicalJSX(value.alternate);
		return false;
	}
	function isComponent(node) {
		const name = node.openingElement?.name;
		return name != null && (name.type !== 'JSXIdentifier' || !/^[a-z]/.test(name.name));
	}
	// Whether JSX behaves the same in an `@if` arm as after `&&`. After `&&` it is a
	// value, so a component in it gets its children as that value, a string or an
	// element, and a hook in it belongs to the enclosing component. In an arm, a
	// component gets a render block, and a hook's state ends when the arm hides.
	function movesToArm(node) {
		if (!node || typeof node !== 'object') return true;
		if (Array.isArray(node)) return node.every(movesToArm);
		if (node.type === 'JSXElement' && isComponent(node) && node.children.length !== 0) return false;
		if (node.type === 'CallExpression') {
			const callee = unwrap(node.callee);
			if (/^use(?:[A-Z]|$)/.test(callee?.property?.name ?? callee?.name)) return false;
		}
		for (const key in node)
			if (!SKIP_KEYS.has(key) && !key.startsWith('_octane') && !movesToArm(node[key])) return false;
		return true;
	}
	function checkLogicalJSXChildren(node) {
		if (!templateDialect) return;
		// A component can read its own children, which the rewrite turns from a
		// value into a block.
		const parentReadsChildren = node.type === 'JSXElement' && isComponent(node);
		for (const child of node.children ?? []) {
			if (child?.type !== 'JSXExpressionContainer') continue;
			const expression = unwrap(child.expression);
			if (
				expression?.type === 'LogicalExpression' &&
				expression.operator === '&&' &&
				isDirectLogicalJSX(expression.right)
			) {
				add(
					'OCTANE_STRONG_LOGICAL_JSX',
					expression,
					'Use `@if` instead of `&&` to conditionally render JSX in a template. `expr && <…>` renders falsy numbers such as `0` or `NaN` as text, while `@if` renders nothing when the condition is falsy.',
					[
						logicalJsxSuggestion(child, expression, source, {
							edits: !parentReadsChildren && movesToArm(expression.right),
						}),
					],
				);
			}
		}
	}
	function suppression(name, node) {
		if (SUPPRESSION_PROPS.has(name))
			add(
				'OCTANE_STRONG_SUPPRESSION_PROP',
				node,
				`Remove \`${name}\` in Strong mode. Fix the hydration mismatch or use native per-edit \`onInput\` handling instead of suppressing the diagnostic.`,
			);
	}
	function spreadSuppressions(expression, scope) {
		const value = unwrap(expression);
		if (value?.type === 'ObjectExpression') {
			for (const property of value.properties) {
				if (property.type === 'SpreadElement') spreadSuppressions(property.argument, scope);
				else
					suppression(
						property.computed
							? staticPrimitiveValue(property.key, scope)
							: (property.key.name ?? property.key.value),
						property.key,
					);
			}
		} else if (value?.type === 'ConditionalExpression') {
			spreadSuppressions(value.consequent, scope);
			spreadSuppressions(value.alternate, scope);
		}
	}
	function visit(node, scope) {
		if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
			const request = node.source?.value;
			const octane = request === 'octane' || request === 'octane/server';
			const elements = octane
				? ELEMENT_EXPORTS
				: JSX_RUNTIME.test(request)
					? JSX_RUNTIME_EXPORTS
					: null;
			for (const specifier of node.specifiers ?? []) {
				const name = specifier.imported?.name ?? specifier.imported?.value;
				if (specifier.importKind === 'type') continue;
				if (octane && COMPAT_EXPORTS.has(name))
					add(
						'OCTANE_STRONG_COMPAT_IMPORT',
						specifier,
						`\`${name}\` is a compatibility API. Strong mode uses Octane's normal scheduling and component semantics; remove this import.`,
					);
				else if (elements?.has(name)) elementApi(name, specifier);
			}
		} else if (node.type === 'VariableDeclaration') {
			for (const declaration of node.declarations) {
				const value = unwrap(declaration.init);
				if (node.kind === 'const' && declaration.id.type === 'Identifier' && singleItemArray(value))
					singleItemConstants.add(declaration.id);
				if (
					declaration.id.type !== 'ObjectPattern' ||
					value?.type !== 'Identifier' ||
					resolve(scope, value.name)?.kind !== 'namespace'
				)
					continue;
				for (const property of declaration.id.properties) {
					if (property.type !== 'Property') continue;
					const name = property.computed
						? staticPrimitiveValue(property.key, scope)
						: (property.key.name ?? property.key.value);
					namespaceAccess(name, property.key);
				}
			}
		} else if (node.type === 'MemberExpression') {
			const object = unwrap(node.object);
			const name = node.computed ? staticPrimitiveValue(node.property, scope) : node.property?.name;
			if (object?.type === 'Identifier' && resolve(scope, object.name)?.kind === 'namespace')
				namespaceAccess(name, node);
		} else if (node.type === 'CallExpression') {
			const callee = unwrap(node.callee);
			const name =
				callee?.type === 'MemberExpression'
					? callee.computed
						? staticPrimitiveValue(callee.property, scope)
						: callee.property?.name
					: null;
			if (
				templateDialect &&
				callee?.type === 'MemberExpression' &&
				name === 'map' &&
				callbackReturnsJSX(callableValue(node.arguments?.[0], scope))
			)
				add(
					'OCTANE_STRONG_MAP_JSX',
					node,
					'Use a keyed `@for` block to render a list instead of `.map()` returning JSX. Choose a stable item identity for its key.',
				);
		} else if (node.type === 'JSXForExpression') {
			const iterable = unwrap(node.right);
			if (singleItemArray(iterable)) singleItemFor(node.right);
			else {
				if (iterable?.type === 'Identifier') iteratedNames.add(iterable);
				collectRowElements(node.body, iterable);
			}
		} else if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
			checkLogicalJSXChildren(node);
		} else if (node.type === 'JSXOpeningElement') {
			let root = node.name;
			if (isJsxBindingReference(root, node, 'name')) recordComponent(resolve(scope, root.name));
			let member = null;
			while (root?.type === 'JSXMemberExpression') {
				member = root;
				root = root.object;
			}
			if (
				member &&
				root?.type === 'JSXIdentifier' &&
				resolve(scope, root.name)?.kind === 'namespace'
			)
				namespaceAccess(member.property.name, member);
			if (node.name?.type !== 'JSXIdentifier' || !/^[a-z]/.test(node.name.name) || !domAt(node))
				return;
			let id = null;
			for (const attribute of node.attributes ?? []) {
				if (attribute.type === 'JSXSpreadAttribute') {
					spreadSuppressions(attribute.argument, scope);
					// The spread can replace an `id` written before it.
					id = null;
				} else {
					suppression(attribute.name?.name, attribute.name);
					if (attribute.name?.name === 'id') id = attribute;
				}
			}
			if (id === null || !rowElements.has(node)) return;
			const value = staticPrimitiveValue(
				id.value?.type === 'JSXExpressionContainer' ? id.value.expression : id.value,
				scope,
				true,
			);
			if (typeof value === 'string' && value !== '')
				staticRowIds.push({ id, value, iterable: rowElements.get(node) });
		}
	}
	return {
		visit,
		checkRendererScope,
		recordComponent,
		enterKey: checkKey,
		exitKey() {},
		finish() {
			if (singleItemConstants.size !== 0 && iteratedNames.size !== 0) reportSingleItemAliases();
			for (const { id, value, iterable } of staticRowIds)
				if (!seen.get(iterable)?.has('OCTANE_STRONG_SINGLE_ITEM_FOR'))
					add(
						'OCTANE_STRONG_FOR_STATIC_ID',
						id,
						`Every row of this \`@for\` renders the ID \`${value}\`, so a label, ARIA attribute, or link that points at it finds only the first row. Call \`const id = useId();\` in the row, or derive the ID from the row's key, and use the same value in the attributes that refer to it.`,
					);
			for (const { code, node, message, suggestions } of pending)
				report(code, node, message, suggestions);
		},
	};
}
