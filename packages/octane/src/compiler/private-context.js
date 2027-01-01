import {
	createLexicalAnalysis,
	forEachRuntimeAstChild,
	isIdentifierReference,
} from './compile-universal.js';
import {
	collectDescriptorChildrenBindings,
	findReturnedJsxTemplateBodies,
	hasOwnValueReturn,
} from './descriptor-lowering.js';
import { DESCRIPTOR_HOST_TAGS, isComponentTag } from './render-classification.js';

// Directive arms render template output exactly as their parent position does.
// Only the arms: tests, iterables and keys stay ordinary expressions. An
// `@else if` is an IfStatement in its directive's `alternate`. An arm block's
// rendered nodes are template; its setup statements, including a plain `if`,
// `switch`, `try` or nested block, are not.
const DIRECTIVE_ARMS = {
	JSXIfExpression: ['consequent', 'alternate'],
	IfStatement: ['consequent', 'alternate'],
	JSXForExpression: ['body', 'empty'],
	JSXSwitchExpression: ['cases'],
	SwitchCase: ['consequent'],
	JSXTryExpression: ['block', 'pending', 'handler'],
	CatchClause: ['body'],
};
const isDirectiveArm = (node, parent, key) =>
	DIRECTIVE_ARMS[node.type]?.includes(key) === true &&
	(node.type !== 'IfStatement' ||
		parent?.type === 'JSXIfExpression' ||
		parent?.type === 'IfStatement');
// The block holding an arm's statements. A case's statements usually sit on
// `consequent` directly (the compiler's parser flattens case braces), so a
// block there is the arm only when it is the case's sole statement.
const isArmBlock = (owner, parent, key) =>
	isDirectiveArm(owner, parent, key) &&
	(owner.type !== 'SwitchCase' || owner.consequent.length === 1);

/**
 * Only private contexts whose complete authored lifetime stays in template
 * bodies. `isDescriptorChildrenImport` is the bundler's proof that an imported
 * component keeps descriptor children, as the compile option of that name.
 * `authored` is the module before `<Hydrate>` parts were split off, whose code may
 * call a function that `ast` only declares.
 */
export function findPrivateCompiledContexts(ast, isDescriptorChildrenImport, authored) {
	return new Map(
		[...findPrivateCompiledContextProofs(ast, isDescriptorChildrenImport, authored)].map(
			([name, context]) => [name, context.callee],
		),
	);
}

/** Definition and exact provider tags accepted by the same closed-module proof. */
export function findPrivateCompiledContextProofs(ast, isDescriptorChildrenImport, authored = ast) {
	const imports = new Map();
	for (const statement of ast.body ?? []) {
		if (
			statement.type !== 'ImportDeclaration' ||
			statement.source?.value !== 'octane' ||
			statement.importKind === 'type'
		)
			continue;
		for (const specifier of statement.specifiers ?? []) {
			const name = specifier.imported?.name ?? specifier.imported?.value;
			if (
				specifier.type === 'ImportSpecifier' &&
				specifier.importKind !== 'type' &&
				['createContext', 'use', 'useContext', 'Fragment'].includes(name)
			)
				imports.set(specifier.local.name, name);
		}
	}
	if (![...imports.values()].includes('createContext')) return new Map();
	if (
		!(ast.body ?? []).some(
			(statement) =>
				statement.type === 'VariableDeclaration' &&
				statement.kind === 'const' &&
				statement.declarations.some(
					(entry) => imports.get(entry.init?.callee?.name) === 'createContext',
				),
		)
	)
		return new Map();
	const lexical = createLexicalAnalysis(ast);
	const moduleBinding = (node) =>
		node != null &&
		lexical.resolveBinding(lexical.nodeScopes.get(node), node.name)?.scope === lexical.rootScope;
	const contexts = new Map();
	for (const statement of ast.body ?? []) {
		if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
		for (const entry of statement.declarations ?? []) {
			const call = entry.init;
			if (
				entry.id?.type === 'Identifier' &&
				call?.type === 'CallExpression' &&
				call.optional !== true &&
				call.callee?.type === 'Identifier' &&
				imports.get(call.callee.name) === 'createContext' &&
				moduleBinding(call.callee) &&
				call.arguments.length === 1 &&
				call.arguments[0].type !== 'SpreadElement'
			)
				contexts.set(entry.id.name, {
					id: entry.id,
					callee: call.callee,
					providerTags: new Set(),
					valid: true,
				});
		}
	}
	if (contexts.size === 0) return new Map();
	// A provider is proven only where its tag lowers to a compiled component
	// call whose children are a compiled body. Children of a descriptorChildren
	// component, everything in an element that is itself built as a descriptor,
	// the returned-JSX form of a directly called `@{ … }` function, and the
	// template of one that can return early lower to element descriptors instead,
	// which only the public provider renders. The compiler does keep some
	// templates compiled after an early return; declining those is only larger.
	const descriptorChildren = collectDescriptorChildrenBindings(ast, isDescriptorChildrenImport);
	const returnedJsx = new Set(
		[...findReturnedJsxTemplateBodies(authored)].map((body) => body.start),
	);
	const keepsDescriptorChildren = (element) => {
		const name = element.openingElement?.name;
		return (
			name?.type === 'JSXIdentifier' &&
			descriptorChildren.has(name.name) &&
			(lexical.nodeScopes.get(name) === undefined || moduleBinding(name))
		);
	};
	// The same rule as the compiler's isDescriptorBuiltElement.
	const buildsDescriptor = (element) => {
		const { name, attributes } = element.openingElement;
		const tag = name.property?.name ?? name.name;
		const keyed = attributes.some((attribute) => attribute.name?.name === 'key');
		if (isComponentTag(element))
			return keyed && (tag === 'Fragment' || imports.get(tag) === 'Fragment');
		return keyed || element._octaneImperativeHost === true || DESCRIPTOR_HOST_TAGS.has(tag);
	};
	// A function's `@{ … }` body renders a template unless the function also
	// has a returned-JSX form or can return early. A child block with setup is
	// its own render body; a render-only child block is transparent grouping in
	// its position.
	const rendersTemplate = (block, parent, key, direct) =>
		key === 'body' &&
		['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(parent?.type)
			? !returnedJsx.has(block.start) && !hasOwnValueReturn(parent)
			: direct || (block.body?.length ?? 0) > 0;
	let opaque = false;
	const providerChildren = (element) =>
		!(element.openingElement.attributes ?? []).some(
			(attribute) =>
				attribute.type === 'JSXSpreadAttribute' ||
				attribute.name?.type !== 'JSXIdentifier' ||
				attribute.name.name === 'children' ||
				attribute.name.name.startsWith('__'),
		) &&
		!(element.children ?? []).some((child) => {
			let expression = child.type === 'JSXExpressionContainer' ? child.expression : null;
			while (
				[
					'TSAsExpression',
					'TSTypeAssertion',
					'TSSatisfiesExpression',
					'TSNonNullExpression',
					'TSInstantiationExpression',
					'ParenthesizedExpression',
				].includes(expression?.type)
			)
				expression = expression.expression;
			return ['ArrowFunctionExpression', 'FunctionExpression'].includes(expression?.type);
		});
	const inspect = (node, parent, key, grandparent, direct = false) => {
		if (node === null || typeof node !== 'object') return;
		const identifier = node.type === 'Identifier';
		const reference = identifier && isIdentifierReference(node, parent, key, lexical);
		if (
			node.type === 'WithStatement' ||
			(reference && node.name === 'eval') ||
			((node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
				['MemberExpression', 'OptionalMemberExpression'].includes(node.callee?.type) &&
				(node.callee.property?.name ?? node.callee.property?.value) === 'eval')
		)
			opaque = true;
		const context = contexts.get(node.name);
		if (context !== undefined) {
			// A module-wide name is used at emitted component calls. Any shadow
			// declines that name rather than guessing a generated body's scope.
			if (lexical.bindingNodes.has(node) && node !== context.id) context.valid = false;
			const tag =
				node.type === 'JSXIdentifier' &&
				(((parent?.type === 'JSXOpeningElement' || parent?.type === 'JSXClosingElement') &&
					key === 'name') ||
					(parent?.type === 'JSXMemberExpression' && key === 'object'));
			const exported = parent?.type === 'ExportSpecifier' && key === 'local';
			if (reference || tag || exported) {
				if (lexical.nodeScopes.get(node) === undefined) context.valid = false;
				else if (moduleBinding(node)) {
					const read =
						reference &&
						parent?.type === 'CallExpression' &&
						parent.optional !== true &&
						parent.arguments[0] === node &&
						parent.arguments.length === 1 &&
						parent.callee?.type === 'Identifier' &&
						['use', 'useContext'].includes(imports.get(parent.callee.name)) &&
						moduleBinding(parent.callee);
					const provider =
						tag &&
						direct &&
						(parent?.type === 'JSXOpeningElement' || parent?.type === 'JSXClosingElement') &&
						grandparent?.type === 'JSXElement' &&
						providerChildren(grandparent);
					if (!read && !provider) context.valid = false;
					if (provider) context.providerTags.add(node);
				}
			}
		}
		forEachRuntimeAstChild(node, (child, childKey) => {
			const childDirect =
				node.type === 'JSXCodeBlock'
					? childKey === 'render' && rendersTemplate(node, parent, key, direct)
					: direct &&
						((node.type === 'JSXElement' &&
							(childKey === 'openingElement' ||
								childKey === 'closingElement' ||
								(childKey === 'children' &&
									!keepsDescriptorChildren(node) &&
									!buildsDescriptor(node)))) ||
							(node.type === 'JSXFragment' && childKey === 'children') ||
							((node.type === 'JSXOpeningElement' || node.type === 'JSXClosingElement') &&
								childKey === 'name') ||
							isDirectiveArm(node, parent, childKey) ||
							(node.type === 'BlockStatement' &&
								childKey === 'body' &&
								isArmBlock(parent, grandparent, key)));
			inspect(child, node, childKey, parent, childDirect);
		});
	};
	inspect(ast);
	if (opaque) return new Map();
	return new Map([...contexts].filter(([, context]) => context.valid));
}
