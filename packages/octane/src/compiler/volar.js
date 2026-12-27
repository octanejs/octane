import { parseEditorModule } from './parser.browser.js';
/**
 * Volar (IDE language-service) mappings for octane .tsrx files.
 *
 * Editors load this entry point to get a TYPED virtual TSX file the
 * TypeScript language service can analyse — hover, autocomplete, go-to-def,
 * diagnostics — without ever running our template-clone codegen. The TSX
 * output is intentionally NOT the same shape as the runtime emit produced
 * by `compile()`: it's a parallel pipeline that runs `@tsrx/core`'s shared
 * `createJsxTransform` (the same machinery that powers tsrx-react / tsrx-
 * preact's Volar paths) in `typeOnly: true` mode.
 *
 * Caller contract:
 *   - Input: the original .tsrx source string + filename.
 *   - Output: a `VolarMappingsResult` (see @tsrx/core/types) containing
 *     `code` (generated TSX), `mappings` (per-token offsets the language
 *     server uses to translate position queries from .tsrx → virtual TSX
 *     and back), `cssMappings`, `errors`, and the source AST.
 *
 * Why a separate file: `compile.js` is the runtime-codegen path and ships
 * to every consumer (Vite plugin, build pipeline). The Volar path pulls in
 * extra @tsrx/core surface (`createJsxTransform`, `createVolarMappingsResult`,
 * `dedupeMappings`) that build-time consumers don't need; isolating it
 * keeps the runtime build small.
 */

import {
	analyzeTsrx,
	builders as b,
	clone_ast_node as cloneAstNode,
	contains_component_jsx as containsComponentJsx,
	createJsxTransform,
	createVolarMappingsResult,
	dedupeMappings,
	error as collectCompileError,
	extractIdentifiers,
	TSRX_ERRORS,
} from '@tsrx/core';
import { assertNoBareHoles } from './bare-holes.js';
import { mapArmExits } from './arm-exits.js';
import { collectDescriptorChildrenBindings, soleRenderPropChild } from './descriptor-lowering.js';
import { buildFatSegments, decodeSourceMappings } from './fat-segments.js';
import { analyzeNativeChangeDiagnostics } from './native-change-diagnostics.js';
import { PAGE_ONLY_GLOBALS } from './page-globals.js';
import { attributeMember } from './prop-slots.js';
import { isComponentTag } from './render-classification.js';
import { analyzeStrongMode, withStrongDocs } from './strong-mode.js';
import { analyzeNativeReadDiagnostics, nativeReadOptions } from './native-read-diagnostics.js';
import { jsxImportSourcePragmaModule } from './pragma.js';
import { inheritHookMemoOrigin } from './inline-hook-memo.js';
import { lowerNativeAttributeReads } from './native-attribute-reads.js';
import { projectValdiRuntimeImports } from './valdi-runtime-imports.js';
import {
	collectServerFunctionNodes,
	callContextIndex,
	callContextTypeImports,
} from './server-context.js';
import {
	DOM_RENDERER_MODULE,
	normalizeRendererConfig,
	resolveRendererForFile,
} from './renderers.js';

/**
 * Platform descriptor for `createJsxTransform`. Mirrors `tsrx-react`'s React
 * descriptor with the small set of differences for octane:
 *
 *   - `imports.dynamic` / `imports.errorBoundary` point at
 *     `octane/tsrx-boundary`, whose type-only components preserve dynamic-tag
 *     props and provide the `@catch` boundary surface.
 *   - `jsx.classAttrName: 'class'` because octane keeps authored
 *     `class` instead of rewriting to React's `className`.
 *   - `jsx.multiRefStrategy: 'array'` — the octane runtime accepts a
 *     plain array of refs natively (see the multi-ref attribute path in
 *     `src/runtime.ts`'s ref binding), so no `mergeRefs` helper is needed.
 *   - `validation.requireUseServerForAwait: false` — no server-component
 *     concept in octane (no top-level await validation gates).
 *   - `serverModule` — octane's `module server { … }`, `module worker { … }`
 *     and `module sharedWorker { … }` dialects plus their boundary
 *     `import { fn } from 'server'`, `from 'worker'` and `from 'sharedWorker'`
 *     (docs/ssr.md). The shared type-only transform lowers
 *     each to plain checkable TS (hoisted block imports + a namespace-valued
 *     binding); verbatim it can never
 *     typecheck (TS1147 in-block import, TS2307 boundary import). The
 *     runtime compiler (`compile.js`) owns the dialect's real semantics
 *     (isolation validation, SSR namespace, RPC stubs) and is unaffected.
 *   - `hooks.canHoistStaticNode` keeps component elements where they were
 *     written, as the Vue and Solid targets do. The shared transform moves a
 *     fully static element (literal attributes and children) to a
 *     module-level `const`. A component tag is the only binding such an
 *     element can name, and at module scope it is checked against the wrong
 *     binding: a named function expression's own name resolves to an outer
 *     binding or to nothing, and `@if` narrowing is lost. Host-only statics
 *     name no binding, so they still hoist.
 *
 * `imports.suspense` and `imports.fragment` aren't real components in
 * octane (we lower `@try`/`@pending` to `tryBlock` and fragments to
 * concrete templates), but the descriptor still needs a value because the
 * shared transform emits TSX-level `<Fragment>` / `<Suspense>` wrappers
 * when running in TSX mode. `@try`'s boundaries come from
 * `octane/tsrx-boundary`, whose type-only stand-ins are valid components under
 * every renderer's JSX; the fragment points at `octane` so editors at least
 * don't fail to resolve the import. Users won't actually see those names in
 * source. (Volar TSX is virtual — its imports never run.)
 */
const OCTANE_PLATFORM = {
	name: 'octane',
	imports: {
		fragment: 'octane',
		suspense: 'octane/tsrx-boundary',
		dynamic: 'octane/tsrx-boundary',
		errorBoundary: 'octane/tsrx-boundary',
		forOfIterableHelper: 'octane/tsrx-iterable',
		// Host-element spreads in the virtual TSX lower to
		// `__normalize_spread_props(...)`; the shared transform imports the
		// helpers from this module (preserving prop types — see octane/tsrx-spread).
		refProp: 'octane/tsrx-spread',
	},
	jsx: {
		rewriteClassAttr: false,
		classAttrName: 'class',
		multiRefStrategy: 'array',
	},
	validation: {
		requireUseServerForAwait: false,
	},
	serverModule: [
		{ blockName: 'server', importSpecifier: 'server' },
		{ blockName: 'worker', importSpecifier: 'worker' },
		{ blockName: 'sharedWorker', importSpecifier: 'sharedWorker' },
	],
	hooks: {
		canHoistStaticNode: (node) => !containsComponentJsx(node),
		transformElementAttributes(attributes, _context, element) {
			// Router's execution capability is compiler metadata, not a public DOM prop.
			if (
				element.openingElement?.name?.name !== 'script' ||
				!attributes.some((attribute) => attribute.name?.name === '__executeOnMount')
			)
				return attributes;
			return attributes.filter((attribute) => attribute.name?.name !== '__executeOnMount');
		},
	},
};

const octaneTransform = createJsxTransform(OCTANE_PLATFORM);

// Type-check only the reads that runtime compilation also admits. A StyleX
// function keeps its ordinary parameter types everywhere outside native `sx`.
function projectNativeDomReads(ast, contracts) {
	const attributes = new Set(
		contracts?.flatMap((contract) => (contract.jsxAttribute ? [contract.jsxAttribute] : [])),
	);
	const names = new Set();
	const walk = (node, replace) => {
		if (!node || typeof node !== 'object') return node;
		if (Array.isArray(node)) return node.map((child) => walk(child, replace));
		let result = node;
		for (const key of Object.keys(node)) {
			if (['metadata', 'loc', 'start', 'end', 'parent'].includes(key)) continue;
			const value = node[key];
			if (!value || typeof value !== 'object') continue;
			const next = walk(value, replace);
			if (next !== value) {
				if (result === node) result = { ...node };
				result[key] = next;
			}
		}
		return replace(result) ?? result;
	};
	walk(ast, (node) => {
		if (node.type === 'Identifier' || node.type === 'JSXIdentifier') names.add(node.name);
		return null;
	});
	let helper = '__octane_nativeAttributeValue';
	while (names.has(helper)) helper += '_';
	let used = false;
	const read = (value) => {
		used = true;
		return inheritHookMemoOrigin(b.call(b.id(helper), value), value);
	};
	// A text assertion selects the scalar child binding, which unwraps a direct
	// handle. Preserve the assertion so non-text payloads still get TS errors;
	// do not unwrap operands inside calls/operators or ordinary JS assertions.
	const projectText = (node) => {
		if (!node) return node;
		if (
			['TSAsExpression', 'TSTypeAssertion', 'TSSatisfiesExpression'].includes(node.type) &&
			node.typeAnnotation?.type === 'TSStringKeyword'
		) {
			used = true;
			const expression = projectText(node.expression);
			return {
				...node,
				expression: expression === node.expression ? b.call(b.id(helper), expression) : expression,
			};
		}
		if (
			[
				'TSAsExpression',
				'TSTypeAssertion',
				'TSNonNullExpression',
				'TSSatisfiesExpression',
				'TSInstantiationExpression',
				'ParenthesizedExpression',
			].includes(node.type)
		) {
			const expression = projectText(node.expression);
			return expression === node.expression ? node : { ...node, expression };
		}
		return node;
	};
	const projected = walk(ast, (node) => {
		if (['JSXElement', 'JSXFragment', 'Element', 'Fragment'].includes(node.type)) {
			node = {
				...node,
				children: node.children.map((child) => {
					if (child.type !== 'JSXExpressionContainer') return child;
					const expression = projectText(child.expression);
					return expression === child.expression ? child : { ...child, expression };
				}),
			};
		}
		if (node.type !== 'JSXOpeningElement' && node.type !== 'Element') return node;
		const name = node.type === 'Element' ? node.id : node.name;
		if (
			(name?.type !== 'JSXIdentifier' && name?.type !== 'Identifier') ||
			typeof name.name !== 'string' ||
			name.name[0] !== name.name[0].toLowerCase()
		)
			return node;
		return {
			...node,
			attributes: node.attributes.map((attribute) => {
				if (
					!attributes.has(attribute.name?.name ?? attribute.name) ||
					attribute.value?.type !== 'JSXExpressionContainer'
				)
					return attribute;
				const result = lowerNativeAttributeReads(attribute.value.expression, read);
				return { ...attribute, value: { ...attribute.value, expression: result.expression } };
			}),
		};
	});
	return used
		? {
				...projected,
				body: [
					b.imports([['readNativeDomValue', helper]], 'octane/internal/signal-read'),
					...projected.body,
				],
			}
		: ast;
}

/**
 * A DOM component rendered from a template receives its JSX children as a
 * children block, a render function, not as the children written (see
 * markChildrenBlock). Print them as `<C>{childrenBlock(<>…</>)}</C>` so
 * TypeScript checks a function against the `children` prop and rejects e.g.
 * `children: string`. A call keeps the template's narrowing, which a closure
 * would drop. Value-position JSX, a sole render-prop function child and
 * descriptor-children tags keep the authored children, as compile.js does.
 *
 * A child `<P.X m={v} />` of `<P a={x}>` may be a prop slot, whose attributes
 * are one prop of `P`. Only the type of `P.X` tells, since it is usually
 * imported, so print every such child so that a slot checks as that prop and an
 * ordinary component checks as before (see PropSlotProps and propSlotProps):
 *
 *   <P a={x} {...propSlotProps(P.X)}><P.X m={v} octane-slot-of={{ a: x }} /></P>
 *
 * A second `<P.X>` gets no `octane-slot-of`, which a slot reports as missing.
 */
function projectComponentChildren(ast, comments) {
	// Universal renderers pass children as values. The content mapper supplies
	// no renderer config, so their files are known by their own JSX pragma.
	const pragma = authoredLeadingPragma(ast, comments);
	const jsx = pragma ? jsxImportSourcePragmaModule(pragma.value) : DOM_RENDERER_MODULE;
	if (jsx !== DOM_RENDERER_MODULE && jsx !== 'octane/strong') return ast;
	const descriptorTags = collectDescriptorChildrenBindings(ast);
	// An import the bundler may prove marked: its type decides (see childrenBlock).
	const importedTags = collectDescriptorChildrenBindings(ast, () => true);
	const isBlockChildren = (node) =>
		isComponentTag(node) &&
		!descriptorTags.has(node.openingElement.name.name) &&
		node.children.some((child) => child.type !== 'JSXText' || /\S/.test(child.value)) &&
		soleRenderPropChild(node.children) === null;
	// Template JSX is a direct statement of a template body or directive arm, or
	// a child of other template JSX. Anything inside an expression is a value.
	const isTemplateKey = (node, key, template) =>
		node.type === 'JSXElement' || node.type === 'JSXFragment'
			? template && key === 'children'
			: (node.type === 'JSXCodeBlock' && (key === 'body' || key === 'render')) ||
				(node.type === 'BlockStatement' && key === 'body') ||
				(node.type === 'SwitchCase' && key === 'consequent');
	const helpers = new Map();
	const helperFor = (imported) => {
		let helper = helpers.get(imported);
		if (helper !== undefined) return helper;
		const names = new Set();
		const collect = (node) => {
			if (!node || typeof node !== 'object') return;
			if (node.type === 'Identifier' || node.type === 'JSXIdentifier') names.add(node.name);
			for (const key in node) if (key !== 'metadata' && key !== 'loc') collect(node[key]);
		};
		collect(ast);
		helper = `__octane_${imported}`;
		while (names.has(helper)) helper += '_';
		helpers.set(imported, helper);
		return helper;
	};
	const projectMemberChildren = (node) => {
		const { name: owner, attributes } = node.openingElement;
		if (owner.type !== 'JSXIdentifier') return node;
		const withAttribute = (element, attribute) => ({
			...element,
			openingElement: {
				...element.openingElement,
				attributes: [...element.openingElement.attributes, attribute],
			},
		});
		const members = new Set();
		const children = node.children.map((child) => {
			const tag = child.openingElement?.name;
			if (tag?.type !== 'JSXMemberExpression' || tag.object.name !== owner.name) return child;
			if (members.has(tag.property.name)) return child;
			members.add(tag.property.name);
			// Without origins the copy maps nowhere, so its errors are not reported
			// twice. JSX would lower twice and infers no type argument worth having.
			const inferred = attributes.filter(
				({ name, value, argument }) =>
					!/^(?:key|ref|children)$|-/.test(name?.name) && !containsJsx(value ?? argument),
			);
			const slotOf = b.object(inferred.map((item) => cloneAstNode(attributeMember(item), false)));
			return withAttribute(
				child,
				b.jsx_attribute(b.jsx_id('octane-slot-of'), b.jsx_expression_container(slotOf)),
			);
		});
		if (members.size === 0) return node;
		const tags = [...members].map((member) => b.member(b.id(owner.name), b.id(member)));
		return withAttribute(
			{ ...node, children },
			b.jsx_spread_attribute(b.call(helperFor('propSlotProps'), ...tags)),
		);
	};
	const walk = (node, template) => {
		if (!node || typeof node !== 'object') return node;
		if (Array.isArray(node)) {
			let result = node;
			node.forEach((child, index) => {
				const next = walk(child, template);
				if (next !== child) {
					if (result === node) result = [...node];
					result[index] = next;
				}
			});
			return result;
		}
		let result = node;
		for (const key of Object.keys(node)) {
			if (['metadata', 'loc', 'start', 'end', 'parent'].includes(key)) continue;
			const value = node[key];
			if (!value || typeof value !== 'object') continue;
			const next = walk(value, isTemplateKey(node, key, template));
			if (next !== value) {
				if (result === node) result = { ...node };
				result[key] = next;
			}
		}
		if (node.type !== 'JSXElement') return result;
		result = projectMemberChildren(result);
		if (!template || !isBlockChildren(result)) return result;
		const fragment = b.jsx_fragment(result.children);
		// Template children still lower their directives, as the parser marks them.
		fragment.metadata.native_tsrx = true;
		const name = result.openingElement.name;
		const args =
			name.type === 'JSXIdentifier' && importedTags.has(name.name)
				? [fragment, b.id(name.name)]
				: [fragment];
		return {
			...result,
			children: [b.jsx_expression_container(b.call(helperFor('childrenBlock'), ...args))],
		};
	};
	const projected = walk(ast, false);
	return helpers.size === 0
		? ast
		: {
				...projected,
				body: [b.imports([...helpers], 'octane/tsrx-boundary'), ...projected.body],
			};
}

function containsJsx(node) {
	if (!node || typeof node !== 'object') return false;
	if (typeof node.type === 'string' && /^JSX(?!ExpressionContainer)/.test(node.type)) return true;
	return Object.keys(node).some(
		(key) => key !== 'metadata' && key !== 'loc' && containsJsx(node[key]),
	);
}

// The type each block kind's boundary imports take, from the kind's own entry.
const BOUNDARY_CALLERS = {
	server: { typeName: 'ServerFunction', source: 'octane/server' },
	worker: { typeName: 'WorkerFunction', source: 'octane/worker' },
	sharedWorker: { typeName: 'WorkerFunction', source: 'octane/worker' },
};

/**
 * Types `module server`, `module worker` and `module sharedWorker` boundary
 * imports as the page calls them, before the shared type-only print; the namespace and other aliases
 * retain their authored types. A server function keeps its signature unless it
 * takes a trusted final context, which belongs to the implementation, not its
 * RPC caller. Every worker function is async on the page, and a context there
 * takes the caller's options. Recognition is shared with runtime registration
 * so editor and wire arity agree.
 *
 * The same caller-side signatures are exported as the type `_$_server_$_`,
 * `_$_worker_$_` or `_$_sharedWorker_$_`, through which the generated
 * declarations type another module's `x.tsrx?server`, `x.tsrx?octane-worker`
 * or `x.tsrx?octane-shared-worker` import (`compiler/server-imports.js`).
 */
function projectModuleBoundaries(ast, filename) {
	for (const kind of ['server', 'worker', 'sharedWorker'])
		ast = projectModuleBoundary(ast, filename, kind);
	return ast;
}

// The file's `module <kind> { … }` block, if it has one with a body.
function moduleBlock(ast, kind) {
	const declaration = ast.body.find(
		(node) =>
			node.type === 'TSModuleDeclaration' &&
			node.kind === 'module' &&
			!node.declare &&
			(node.id?.name ?? node.id?.value) === kind,
	);
	return Array.isArray(declaration?.body?.body) ? declaration : undefined;
}

/** @param {'server' | 'worker' | 'sharedWorker'} kind */
function projectModuleBoundary(ast, filename, kind) {
	const declaration = moduleBlock(ast, kind);
	if (declaration === undefined) return ast;
	const statements = declaration.body.body;
	const functions = collectServerFunctionNodes(statements);
	const imports = callContextTypeImports(statements, kind);
	const contextExports = new Set();
	const streamExports = new Set();
	const callerExports = new Set();
	const exportedNames = new Set();
	const add = (exported, local) => {
		exportedNames.add(exported);
		const fn = functions.get(local);
		if (fn === undefined) return;
		if (kind !== 'server') callerExports.add(exported);
		if (kind !== 'server' && fn.generator) streamExports.add(exported);
		try {
			if (callContextIndex(fn, imports, filename) !== -1) {
				contextExports.add(exported);
				callerExports.add(exported);
			}
		} catch {
			// Invalid/incomplete declarations stay checkable as authored. Runtime
			// compilation owns the final-context placement diagnostic.
		}
	};
	for (const statement of statements) {
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
		const node = statement.declaration;
		if (node?.type === 'FunctionDeclaration') add(node.id?.name, node.id?.name);
		if (node?.type === 'VariableDeclaration') {
			for (const item of node.declarations) add(item.id?.name, item.id?.name);
		}
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.exportKind !== 'type') {
				add(specifier.exported.name ?? specifier.exported.value, specifier.local.name);
			}
		}
	}
	if (exportedNames.size === 0) return ast;
	let helper = null;
	if (callerExports.size > 0) {
		const names = new Set();
		collectIdentifiers(ast, names);
		helper = `__octane_${BOUNDARY_CALLERS[kind].typeName}`;
		while (names.has(helper)) helper += '_';
	}
	// A worker generator's call returns a stream, as the runtime decides from
	// the same declaration.
	const callerType = (name, type) => {
		const params = [type];
		if (kind !== 'server' && (contextExports.has(name) || streamExports.has(name))) {
			params.push(b.ts_literal_type(b.literal(contextExports.has(name))));
		}
		if (streamExports.has(name)) params.push(b.ts_literal_type(b.literal(true)));
		return b.ts_type_reference(b.id(helper), b.ts_type_parameter_instantiation(params));
	};
	const body = [];
	for (const statement of ast.body) {
		if (
			helper === null ||
			statement.type !== 'ImportDeclaration' ||
			statement.source.value !== kind ||
			statement.importKind === 'type'
		) {
			body.push(statement);
			continue;
		}
		const retained = [];
		for (const specifier of statement.specifiers) {
			const name = specifier.imported?.name ?? specifier.imported?.value;
			if (
				specifier.type !== 'ImportSpecifier' ||
				specifier.importKind === 'type' ||
				!callerExports.has(name)
			) {
				retained.push(specifier);
				continue;
			}
			const reference = () =>
				b.member(b.id(kind), { ...specifier.imported }, specifier.imported.type !== 'Identifier');
			body.push(
				inheritHookMemoOrigin(
					b.const(
						{ ...specifier.local },
						b.ts_as(
							b.ts_as(reference(), b.ts_keyword_type('unknown')),
							callerType(name, b.ts_type_query(reference())),
						),
					),
					specifier,
				),
			);
		}
		if (retained.length > 0) body.push({ ...statement, specifiers: retained });
	}
	// `?server`, `?octane-worker` and `?octane-shared-worker` imports take only
	// identifier names (the runtime rejects others).
	const members = [];
	for (const name of exportedNames) {
		if (typeof name !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
		const type = b.ts_type_query(b.member(b.id(kind), b.id(name)));
		members.push(
			b.ts_property_signature(
				b.id(name),
				b.ts_type_annotation(callerExports.has(name) ? callerType(name, type) : type),
			),
		);
	}
	body.push(b.export(b.ts_type_alias(b.id(`_$_${kind}_$_`), b.ts_type_literal(members))));
	if (helper !== null) {
		const { typeName, source } = BOUNDARY_CALLERS[kind];
		body.unshift(b.imports([[typeName, helper]], source, [], 'type'));
	}
	return { ...ast, body };
}

// The globals a worker block's scope types apart from the page's: those of
// `WorkerGlobal` in `octane/worker` that the DOM lib lacks or types for the
// page, and its constructors, which are types too (WORKER_TYPES).
const WORKER_GLOBALS = new Set([
	'self',
	'name',
	'location',
	'navigator',
	'fonts',
	'close',
	'onconnect',
	'postMessage',
	'onmessage',
	'onmessageerror',
	'onerror',
	'onlanguagechange',
	'onoffline',
	'ononline',
	'onrejectionhandled',
	'onunhandledrejection',
	'addEventListener',
	'removeEventListener',
	'importScripts',
	'requestAnimationFrame',
	'cancelAnimationFrame',
	'WorkerGlobalScope',
	'DedicatedWorkerGlobalScope',
	'SharedWorkerGlobalScope',
]);
const WORKER_TYPES = {
	worker: new Set(['WorkerGlobalScope', 'DedicatedWorkerGlobalScope']),
	sharedWorker: new Set(['WorkerGlobalScope', 'SharedWorkerGlobalScope']),
};

/**
 * Types a `module worker` or `module sharedWorker` block's body against its
 * worker's global scope rather than the page's DOM lib. One program cannot
 * load lib.webworker beside lib.dom, so the block's namespace shadows each
 * global it reads whose type differs: `self` is the block's scope, and a page
 * global such as `document` gets a type that every use rejects. A name the
 * block binds at its top level is its own and stays as authored.
 */
function projectWorkerScopes(ast) {
	let helper = null;
	for (const kind of ['worker', 'sharedWorker']) {
		const declaration = moduleBlock(ast, kind);
		if (declaration === undefined) continue;
		// The values the block declares or imports, and the names it declares or
		// imports only as types, which leave the global's value in scope.
		const bound = new Set();
		const boundTypes = new Set();
		for (const statement of declaration.body.body) {
			const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (node?.type === 'ImportDeclaration') {
				for (const specifier of node.specifiers) {
					const typeOnly = node.importKind === 'type' || specifier.importKind === 'type';
					(typeOnly ? boundTypes : bound).add(specifier.local.name);
				}
			} else if (
				node?.type === 'TSInterfaceDeclaration' ||
				node?.type === 'TSTypeAliasDeclaration'
			) {
				boundTypes.add(node.id.name);
			} else if (node?.id?.type === 'Identifier') {
				bound.add(node.id.name);
			} else {
				collectScopeBindings(node, bound, false);
			}
		}
		const read = new Set();
		const typed = new Set();
		collectIdentifiers(declaration.body.body, read, typed);
		const shadows = [];
		const global = (name) =>
			b.ts_type_reference(
				b.id(helper),
				b.ts_type_parameter_instantiation([
					b.ts_literal_type(b.literal(kind)),
					b.ts_literal_type(b.literal(name)),
				]),
			);
		for (const name of read) {
			if (bound.has(name) || !(WORKER_GLOBALS.has(name) || PAGE_ONLY_GLOBALS.has(name))) continue;
			if (helper === null) {
				const names = new Set();
				collectIdentifiers(ast, names);
				helper = '__octane_WorkerGlobal';
				while (names.has(helper)) helper += '_';
			}
			// `var`, as lib.webworker declares globals, so `onmessage = …` assigns.
			shadows.push({
				...b.declaration('var', [
					b.declarator({ ...b.id(name), typeAnnotation: b.ts_type_annotation(global(name)) }),
				]),
				declare: true,
			});
			// A constructor named as a type is its instances' type.
			if (typed.has(name) && !boundTypes.has(name) && WORKER_TYPES[kind].has(name)) {
				shadows.push(
					b.ts_type_alias(
						b.id(name),
						b.ts_type_reference(
							b.id('InstanceType'),
							b.ts_type_parameter_instantiation([global(name)]),
						),
					),
				);
			}
		}
		if (shadows.length === 0) continue;
		const block = {
			...declaration,
			body: { ...declaration.body, body: [...shadows, ...declaration.body.body] },
		};
		ast = { ...ast, body: ast.body.map((node) => (node === declaration ? block : node)) };
	}
	if (helper === null) return ast;
	return {
		...ast,
		body: [b.imports([['WorkerGlobal', helper]], 'octane/worker', [], 'type'), ...ast.body],
	};
}

// Adds the names statement `node` binds in its scope to `names`: its own
// variables, and each `var` in a block nested in it, which hoists out. A
// function, class or namespace has a scope of its own.
function collectScopeBindings(node, names, nested) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) collectScopeBindings(child, names, nested);
		return;
	}
	if (node.type === 'VariableDeclaration' && (!nested || node.kind === 'var')) {
		for (const item of node.declarations) {
			for (const id of extractIdentifiers(item.id)) names.add(id.name);
		}
	}
	if (/Function|Class|TSModuleDeclaration/.test(node.type)) return;
	for (const key in node) {
		if (key !== 'metadata' && key !== 'loc' && key !== 'parent')
			collectScopeBindings(node[key], names, true);
	}
}

// Adds every identifier name under `node` to `names`, and to `types` each one a
// type reference or heritage clause names.
function collectIdentifiers(node, names, types) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) collectIdentifiers(child, names, types);
		return;
	}
	if (node.type === 'Identifier') names.add(node.name);
	const type =
		node.type === 'TSTypeReference'
			? node.typeName
			: node.type === 'TSExpressionWithTypeArguments'
				? node.expression
				: null;
	if (types && type?.type === 'Identifier') types.add(type.name);
	for (const key in node) {
		if (key !== 'metadata' && key !== 'loc' && key !== 'parent')
			collectIdentifiers(node[key], names, types);
	}
}

// What the shared transform reports for a return in a directive arm: an `@for`,
// `@if` or `@switch` one, or an `@try`, `@pending`, `@catch` or `@empty` one.
const ARM_EXIT_REPORTS = new Set([
	TSRX_ERRORS.FOR_RETURN_STATEMENT.code,
	TSRX_ERRORS.IF_RETURN_STATEMENT.code,
	TSRX_ERRORS.SWITCH_CASE_RETURN_STATEMENT.code,
	TSRX_ERRORS.TEMPLATE_RETURN_STATEMENT.code,
]);

/**
 * A directive arm ends early with `return;`, `return null;`, or a `continue;`
 * that no inner loop owns (see arm-exits.js). The shared transform prints each
 * arm as a function body, such as the `map_iterable` callback of an `@for`
 * row, so a return there is the same exit, and TypeScript narrows the rest of
 * the arm after it. Every exit prints as `return;`: a `continue` cannot leave
 * that function, and in a template in expression position, such as a
 * component's children, the transform reads `return null;` as that template's
 * own value. The transform checks arms against TSRX's own rules, which have no
 * exits, so `exits` collects their starts for the caller to drop the
 * ARM_EXIT_REPORTS the transform makes there. A value return, or a `break` that
 * leaves the directive, is still reported: compiling rejects both. So is what
 * the parser reports from the authored source, such as a `return` right in an
 * `@try` body, which compiling rejects too.
 */
function projectArmExits(ast, exits) {
	return mapArmExits(ast, (node) => {
		exits?.add(node.start);
		return node.type === 'ReturnStatement' && node.argument === null ? node : b.return(null, node);
	});
}

/** @param {string | undefined} dynamicTypeLocal */
function selectOctaneTransform(dynamicTypeLocal) {
	if (dynamicTypeLocal === undefined) return octaneTransform;
	return createJsxTransform({
		...OCTANE_PLATFORM,
		imports: { ...OCTANE_PLATFORM.imports, dynamicTypeLocal },
	});
}

/**
 * Does the parsed file carry an authored `@jsxImportSource` pragma in its
 * LEADING comments (the position TS reads pragmas from)? Decided on the parse
 * artifacts — the collected comment nodes and the first statement's offset —
 * not by re-scanning text. `@tsrx/core` ≥0.1.43 re-emits preserved leading
 * comments into the virtual TSX, so the authored pragma is already
 * in the generated code. Keep one effective pragma rather than introducing
 * competing renderer and authored settings.
 */
function authoredLeadingPragma(ast, comments) {
	const firstStatementStart = ast.body?.[0]?.start;
	return comments.find(
		(comment) =>
			(firstStatementStart == null || comment.end <= firstStatementStart) &&
			jsxImportSourcePragmaModule(comment.value) !== null,
	);
}

function createRendererTypePragma(
	renderer,
	ast,
	strong = false,
	typeIntrinsics = undefined,
	defaultIntrinsics = undefined,
) {
	// A `.tsrx` file's JSX is octane's dialect BY DEFINITION, so the built-in
	// DOM renderer pins the virtual TSX to octane's jsx-runtime types even when
	// the registry entry declares no `intrinsics`. Without the pragma the host
	// tsconfig's `jsxImportSource` leaks in — in an octane project that is
	// already `octane` (no observable change), but in a mixed-host program (a
	// React shell hosting islands through `octane/react`, tsrx-tsc over a
	// `react-jsx` tsconfig) every island would be typed against REACT's JSX and
	// reject octane's real contract (`class`, native event payloads, …).
	// An authored leading pragma wins unless tooling explicitly selects a
	// separate type-only surface (checked by the caller). The project's JSX
	// source fills in only where neither the renderer nor Strong chose one.
	const intrinsics =
		typeIntrinsics ??
		renderer.intrinsics ??
		(renderer.module === DOM_RENDERER_MODULE &&
		renderer.target === 'dom' &&
		(strong || defaultIntrinsics === undefined)
			? DOM_RENDERER_MODULE
			: defaultIntrinsics);
	if (intrinsics === undefined) return null;
	const start = ast.loc?.start ?? { line: 1, column: 0 };
	return {
		type: 'Block',
		// Printed verbatim as the canonical `/** @jsxImportSource … */` spelling.
		value: `* @jsxImportSource ${typeIntrinsics === undefined && strong && intrinsics === DOM_RENDERER_MODULE ? 'octane/strong' : intrinsics} `,
		start: ast.start ?? 0,
		end: ast.start ?? 0,
		loc: { start: { ...start }, end: { ...start } },
		context: null,
	};
}

/**
 * Under the Strong JSX types, read `octane` through `octane/strong`, whose
 * React-shaped host prop types describe Strong hosts: `ComponentProps<'span'>`
 * spread onto `<span>` must not accept the untrusted HTML that `<span>`
 * rejects. Runs after every pass that recognizes imports by their `octane`
 * source; the specifier keeps its authored location.
 */
function importStrongTypes(ast) {
	let changed = false;
	const body = ast.body.map((statement) => {
		if (statement.type !== 'ImportDeclaration' || statement.source.value !== DOM_RENDERER_MODULE)
			return statement;
		changed = true;
		return {
			...statement,
			source: { ...statement.source, value: 'octane/strong', raw: undefined },
		};
	});
	return changed ? { ...ast, body } : ast;
}

function prepareDynamicJsxTypes(ast, comments) {
	const pragma = authoredLeadingPragma(ast, comments);
	const jsxImportSource = pragma ? jsxImportSourcePragmaModule(pragma.value) : null;
	if (!jsxImportSource) return { ast, componentAlias: undefined };
	const identifiers = new Set();
	let hasDynamicElement = false;
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (node.type === 'Identifier' || node.type === 'JSXIdentifier') identifiers.add(node.name);
		if (
			node.type === 'JSXElement' &&
			node.openingElement?.name?.type === 'JSXExpressionContainer' &&
			node.openingElement.name.isDynamic === true
		)
			hasDynamicElement = true;
		for (const key of Object.keys(node)) {
			if (['metadata', 'loc', 'start', 'end', 'parent'].includes(key)) continue;
			visit(node[key]);
		}
	};
	visit(ast);
	if (!hasDynamicElement) return { ast, componentAlias: undefined };

	const uniqueIdentifier = (name) => {
		let candidate = name;
		while (identifiers.has(candidate)) candidate += '_';
		identifiers.add(candidate);
		return candidate;
	};
	const namespace = uniqueIdentifier('__octane_DynamicJSX');
	const componentAlias = uniqueIdentifier('__octane_Dynamic');
	const dynamicForName = uniqueIdentifier('__octane_DynamicFor');
	const jsxIntrinsics = b.ts_type_reference(
		b.ts_qualified_name(b.id(namespace), b.id('IntrinsicElements')),
	);
	const imports = [
		b.imports([['JSX', namespace]], `${jsxImportSource}/jsx-runtime`, [], 'type'),
		b.imports([['DynamicFor', dynamicForName]], 'octane/tsrx-boundary', [], 'type'),
	];
	const aliasDeclaration = b.const(
		componentAlias,
		b.ts_as(
			b.ts_as(b.id('TsrxDynamic'), b.ts_keyword_type('unknown')),
			b.ts_type_reference(b.id(dynamicForName), b.ts_type_parameter_instantiation([jsxIntrinsics])),
		),
	);
	return {
		ast: { ...ast, body: [...imports, aliasDeclaration, ...ast.body] },
		componentAlias,
	};
}

/**
 * Published consumer contract of this entry point: functions whose body is a
 * native `@{ … }` template are identifiable on `sourceAst` via
 * `metadata.native_tsrx_body === true`, with the body node's `start`/`end`
 * spanning `@{` through `}`. TanStack's octane route-generator plugin
 * (`@octanejs/tanstack-router/generator-plugin`) masks route files by that
 * marker before babel-based route transforms parse them. `@tsrx/core` used to
 * stamp it during parsing and now marks only the transformed clone (reachable
 * solely through `metadata.path` back-references), so re-stamp the parse tree
 * here: a `JSXCodeBlock` body IS a native template body.
 *
 * @param {unknown} root
 */
function markNativeTemplateBodies(root) {
	const seen = new WeakSet();
	/** @param {unknown} value */
	const visit = (value) => {
		if (!value || typeof value !== 'object' || seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		const node = /** @type {Record<string, any>} */ (value);
		if (node.body && !Array.isArray(node.body) && node.body.type === 'JSXCodeBlock') {
			(node.metadata ??= {}).native_tsrx_body = true;
		}
		for (const key in node) {
			if (key !== 'metadata' && key !== 'loc') visit(node[key]);
		}
	};
	visit(root);
}

/**
 * Compile a .tsrx source string to a Volar `VolarMappingsResult`.
 *
 * Parse → JSX transform (typeOnly) → wrap as Volar payload. We always run
 * with `collect: true` so the parser records errors instead of throwing
 * mid-pipeline; that way a syntactically-broken file still produces a
 * partial virtual TSX the language server can show diagnostics against.
 *
 * @param {string} source
 * @param {string} [filename]
 * Renderer selection deliberately uses the same canonical filename resolver as
 * build-time compilation. A renderer may expose a JSX import-source module via
 * `intrinsics`; when present, the virtual TSX gets a file-local pragma so host
 * element types cannot leak into files owned by another renderer.
 *
 * The optional `intrinsics` selects the virtual TSX's JSX type namespace
 * independently of the runtime renderer and any authored pragma.
 * `defaultIntrinsics` supplies the project JSX source for files without an authored pragma.
 * @param {{ loose?: boolean, renderers?: unknown, intrinsics?: string, defaultIntrinsics?: string, strong?: boolean, builtinHookImports?: readonly import('./index.js').BuiltinHookImport[], knownAttributeSpreads?: readonly import('./index.js').KnownAttributeSpread[], importedCall?: import('./index.js').ImportedCallCheck }} [options]
 * @returns {import('./index.js').VolarCompileResult}
 */
export function compileToVolarMappings(source, filename, options) {
	/** @type {import('@tsrx/core/types').CompileError[]} */
	const errors = [];
	/** @type {import('@tsrx/core/types').AST.CommentWithLocation[]} */
	const comments = [];
	const ast = parseEditorModule(source, filename, {
		collect: true,
		loose: !!options?.loose,
		preserveParens: true,
		keywordTokens: true,
		errors,
		comments,
	});
	analyzeTsrx(ast, filename, {
		collect: true,
		loose: !!options?.loose,
		to_ts: true,
		errors,
		comments,
	});
	assertNoBareHoles(ast, source, filename, errors);
	const rendererConfig = normalizeRendererConfig(options?.renderers);
	const renderer = resolveRendererForFile(rendererConfig, filename ?? 'untitled.tsrx');
	const strongAnalysis =
		options?.strong === true || source.includes('use strong')
			? analyzeStrongMode(ast, source, filename, {
					...options,
					renderer,
					rendererBoundaries: rendererConfig.boundaries,
					rendererRegistry: rendererConfig.registry,
				})
			: null;
	const strongDiagnostics = strongAnalysis?.diagnostics ?? null;
	const diagnostics = strongAnalysis?.enabled
		? [...strongDiagnostics]
		: analyzeNativeChangeDiagnostics(ast, source, filename, {
				dom: renderer.target === 'dom',
				renderer,
				rendererBoundaries: rendererConfig.boundaries,
				rendererRegistry: rendererConfig.registry,
			}).diagnostics;
	if (!strongAnalysis?.enabled && strongDiagnostics !== null)
		diagnostics.push(...strongDiagnostics);
	const nativeReadDiagnostics = analyzeNativeReadDiagnostics(
		ast,
		source,
		filename,
		nativeReadOptions(ast, {
			...options,
			renderer,
			rendererBoundaries: rendererConfig.boundaries,
			rendererRegistry: rendererConfig.registry,
		}),
	);
	diagnostics.push(...nativeReadDiagnostics);
	// The renderer pragma belongs to the semantic comment set consumed by
	// @tsrx/core's type-only Program print. This keeps code and mappings in one
	// coordinate system instead of prepending text and shifting every mapping.
	const authoredPragma = authoredLeadingPragma(ast, comments);
	const strongDOM = strongAnalysis?.enabled === true && renderer.target === 'dom';
	const rendererPragma = authoredPragma
		? null
		: createRendererTypePragma(
				renderer,
				ast,
				strongDOM,
				options?.intrinsics,
				options?.defaultIntrinsics,
			);
	const replacePragma =
		authoredPragma &&
		(options?.intrinsics !== undefined ||
			(strongDOM && jsxImportSourcePragmaModule(authoredPragma.value) === DOM_RENDERER_MODULE));
	// A type-only override needs a block pragma: TypeScript does not recognize
	// @jsxImportSource in line comments. Preserve existing strong-mode behavior
	// when tooling has not opted in.
	const typePragma = replacePragma
		? {
				...authoredPragma,
				type: options?.intrinsics !== undefined ? 'Block' : authoredPragma.type,
				value:
					options?.intrinsics !== undefined
						? `* @jsxImportSource ${options.intrinsics} `
						: authoredPragma.type === 'Line'
							? ' @jsxImportSource octane/strong'
							: '* @jsxImportSource octane/strong ',
			}
		: null;
	const printComments = typePragma
		? comments.map((comment) => (comment === authoredPragma ? typePragma : comment))
		: rendererPragma === null
			? comments
			: [rendererPragma, ...comments];
	// Semantic comments are also attached to the first statement. Replace the
	// attached copy on a cloned statement so the printer cannot retain a second,
	// compatibility pragma. The parsed source tree and source positions stay intact.
	let transformAst = ast;
	if (typePragma && ast.body.length > 0) {
		const first = cloneAstNode(ast.body[0]);
		first.leadingComments = first.leadingComments?.map((comment) =>
			comment.start === authoredPragma.start && comment.end === authoredPragma.end
				? typePragma
				: comment,
		);
		transformAst = { ...ast, body: [first, ...ast.body.slice(1)] };
	}
	const dynamicJsxTypes = prepareDynamicJsxTypes(transformAst, printComments);
	const armExits = new Set();
	transformAst =
		renderer.target === 'valdi'
			? dynamicJsxTypes.ast
			: projectArmExits(dynamicJsxTypes.ast, armExits);

	// The `module server { … }` dialect is lowered to plain checkable TS by
	// the shared transform itself (via the platform's `serverModule` option)
	// before the typeOnly print. The lowering is copy-on-write inside
	// @tsrx/core: `ast` (passed below as `ast_from_source`) stays the
	// original parse, and replacement nodes keep authored locations so
	// mappings/hover still work.
	const transform = selectOctaneTransform(dynamicJsxTypes?.componentAlias);
	const projected = projectWorkerScopes(
		projectModuleBoundaries(
			renderer.target === 'dom'
				? projectComponentChildren(
						projectNativeDomReads(transformAst, options?.knownAttributeSpreads),
						comments,
					)
				: transformAst,
			filename,
		),
	);
	const typePragmaModule = jsxImportSourcePragmaModule(
		(typePragma ?? rendererPragma ?? authoredPragma)?.value ?? '',
	);
	const authoredErrors = errors.length;
	const transformed = transform(
		typePragmaModule === 'octane/strong'
			? importStrongTypes(projected)
			: projectValdiRuntimeImports(projected, renderer, true),
		source,
		filename,
		{
			collect: true,
			loose: !!options?.loose,
			// @tsrx/core routes `typeOnly: true` to its TSX esrap language with
			// `boundaryTokens: true`. Structural delimiters then carry their own
			// one-character mappings without changing the virtual TSX bytes.
			typeOnly: true,
			errors,
			comments: printComments,
		},
	);
	if (strongDiagnostics !== null || nativeReadDiagnostics.length > 0) {
		for (const diagnostic of [...(strongDiagnostics ?? []), ...nativeReadDiagnostics]) {
			if (diagnostic.severity !== 'error') continue;
			collectCompileError(
				withStrongDocs(diagnostic.code, diagnostic.message),
				diagnostic.filename ?? null,
				{
					start: diagnostic.start.offset,
					end: diagnostic.end.offset,
					loc: {
						start: { line: diagnostic.start.line, column: diagnostic.start.column },
						end: { line: diagnostic.end.line, column: diagnostic.end.column },
					},
				},
				errors,
				undefined,
				diagnostic.code,
			);
		}
	}
	// After the transform: the copy-on-write lowering must not observe the
	// marker mid-flight, and `ast` is what ships below as `sourceAst`.
	markNativeTemplateBodies(ast);
	const result = createVolarMappingsResult({
		ast: transformed.ast,
		ast_from_source: ast,
		source,
		generated_code: transformed.code,
		source_map: transformed.map,
		errors: errors.filter(
			(error, i) =>
				!(i >= authoredErrors && armExits.has(error.pos) && ARM_EXIT_REPORTS.has(error.code)),
		),
	});
	const mappings = dedupeMappings(result.mappings);
	return {
		...result,
		mappings,
		diagnostics,
		generatedAst: transformed.ast,
	};
}

// ── Type-only INSPECTION ────────────────────────────────────────────────────
//
/** @type {typeof import('./bundler.js') | undefined} */
let bundler;

/**
 * `compileToVolarMappings` with the project's own `compiler.strongImports`
 * checks. TSRX's editor plugin, content mapper, and `tsrx-tsc` call a compiler
 * by this name first, with only the file. Build tools call the other one, and
 * pass the options themselves.
 *
 * @param {string} source
 * @param {string} filename
 * @param {{ loose?: boolean, knownAttributeSpreads?: readonly import('./index.js').KnownAttributeSpread[] }} [options]
 * @returns {import('./index.js').VolarCompileResult}
 */
export function compile_to_volar_mappings(source, filename, options) {
	// Loaded when called: this module also runs in browsers, which have no Node
	// and no project to read.
	bundler ??= globalThis.process?.getBuiltinModule?.('node:module').createRequire(import.meta.url)(
		'./bundler.js',
	);
	const project = bundler?.editorCompileOptions(source, filename);
	return compileToVolarMappings(source, filename, { ...project, ...options });
}

// `compileToVolarMappings` above is the EDITOR's pipeline: its mappings carry
// Volar capability data, are shaped for the language server's position
// queries, and any change to them changes hover, go-to-definition, diagnostics
// and completion. Navigation tooling wants something different — exact authored
// ranges, including the END a Volar mapping cannot express — and must not be
// able to perturb the editor to get it.
//
// So this is a parallel entry over the SAME parse and the SAME transform, with
// `inspect: true` (which anchors each lowered directive on its authored
// keyword) and without `createVolarMappingsResult`. Nothing here feeds the
// language server, and with the flag clear the transform is byte-identical, so
// the editor is unaffected by construction.

/** `@`-prefixed keyword each template directive opens with. */
const DIRECTIVE_KEYWORDS = {
	JSXIfExpression: '@if',
	JSXForExpression: '@for',
	JSXTryExpression: '@try',
	JSXSwitchExpression: '@switch',
};

/**
 * The generated text each directive resolves to.
 *
 * Two kinds. A directive the transform REWRITES (`@for` → a `map_iterable`
 * call, or `map_iterable_async` when its body awaits) has no keyword left in
 * the output, so the transform anchors the helper on it — see
 * `stamp_directive_origin` in @tsrx/core. A directive it PRESERVES
 * as JavaScript (`@switch`) still emits its keyword; the map already reaches
 * it, and only the authored END needs claiming.
 */
const DIRECTIVE_GENERATED_NAMES = {
	JSXForExpression: ['__map_iterable', '__map_iterable_async'],
	JSXSwitchExpression: ['switch'],
	// `@if` becomes a ternary whose arms are hoisted statics with generated
	// names, so there is no stable text to match — but the transform anchors
	// exactly one token on the keyword, so the offset alone identifies it.
	JSXIfExpression: null,
	// `@try` names the OUTERMOST boundary it produced: the `<Suspense>` when a
	// `@pending` clause is present, the error boundary otherwise. Only one of
	// the two is ever stamped, so listing both is not ambiguous.
	JSXTryExpression: ['__Suspense', '__TsrxErrorBoundary'],
};

/** The same, for clause keywords the parser records a span for. */
const CLAUSE_GENERATED_NAMES = {
	case: ['case'],
	default: ['default'],
};

/**
 * Claim each directive's KEYWORD span for the code it lowered to.
 *
 * `buildFatSegments` resolves a segment's source end as "the smallest parsed
 * node starting at this offset". A directive's keyword is not a node — the
 * smallest node starting at `@for` is the whole `@for … @empty …` block — so
 * without this the anchor would report a 69-character range for a 4-character
 * keyword and swamp everything inside it. The generated text disambiguates the
 * anchored token from the rest of the lowering.
 *
 * @param {any} ast @param {string} source
 * @returns {Map<number, { end: number, texts: Set<string> }>}
 */
function collectDirectiveOrigins(ast, source) {
	/** @type {Map<number, { end: number, texts: Set<string> }>} */
	const origins = new Map();
	const seen = new WeakSet();
	/** @param {any} node */
	const visit = (node) => {
		if (!node || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		const keyword = DIRECTIVE_KEYWORDS[node.type];
		const names = DIRECTIVE_GENERATED_NAMES[node.type];
		if (
			keyword !== undefined &&
			names !== undefined && // `null` is a valid entry: match by offset alone
			typeof node.start === 'number' &&
			source.startsWith(keyword, node.start)
		) {
			origins.set(node.start, {
				end: node.start + keyword.length,
				texts: names === null ? null : new Set(names),
			});
		}
		// `@else`: the clause block starts at its `{`, so the transform anchors
		// the alternate arm on the keyword span the parser recorded.
		if (
			node.type === 'JSXIfExpression' &&
			node.alternateKeyword &&
			typeof node.alternateKeyword.start === 'number' &&
			source.startsWith('@else', node.alternateKeyword.start)
		) {
			origins.set(node.alternateKeyword.start, {
				end: node.alternateKeyword.start + '@else'.length,
				texts: null,
			});
		}
		// `@empty`: the clause block starts at its `{`, so the transform anchors
		// the arm it became on the keyword span the parser recorded. No node
		// starts at that offset, so the offset alone identifies the segment.
		if (
			node.type === 'JSXForExpression' &&
			node.emptyKeyword &&
			typeof node.emptyKeyword.start === 'number' &&
			source.startsWith('@empty', node.emptyKeyword.start)
		) {
			origins.set(node.emptyKeyword.start, {
				end: node.emptyKeyword.start + '@empty'.length,
				texts: null,
			});
		}
		// `@pending` / `@catch`: each clause becomes the `fallback` prop of the
		// boundary it produced, and the clause block starts at its `{`, so the
		// parser's keyword span is the only authored range that names it.
		if (node.type === 'JSXTryExpression') {
			for (const [keyword, span] of [
				['@pending', node.pendingKeyword],
				['@catch', node.handlerKeyword],
			]) {
				if (span && typeof span.start === 'number' && source.startsWith(keyword, span.start)) {
					origins.set(span.start, {
						end: span.start + keyword.length,
						texts: new Set(['fallback']),
					});
				}
			}
		}
		// `@case` / `@default`: the arm node starts before its keyword, so the
		// parser records the keyword's own span (see #lastClauseKeywordSpan).
		if (node.type === 'SwitchCase' && node.keyword) {
			const clause = node.test == null ? 'default' : 'case';
			if (
				typeof node.keyword.start === 'number' &&
				source.startsWith('@' + clause, node.keyword.start)
			) {
				origins.set(node.keyword.start, {
					end: node.keyword.start + clause.length + 1,
					texts: new Set(CLAUSE_GENERATED_NAMES[clause]),
				});
			}
		}
		for (const key in node) {
			if (key === 'metadata' || key === 'loc') continue;
			visit(node[key]);
		}
	};
	visit(ast);
	return origins;
}

/**
 * Compile a .tsrx source string to the typed virtual TSX plus the position
 * artifacts navigation tooling needs: the authored and generated Programs, and
 * fat segments (the print's map widened with the authored source END).
 *
 * @param {string} source
 * @param {string} [filename]
 * @param {{ renderers?: unknown }} [options]
 * @returns {{
 *   code: string,
 *   sourceAst: import('./index.js').CompilerProgram,
 *   generatedAst: import('./index.js').CompilerProgram,
 *   segments: (import('./index.js').CompileInspection['segments'][number] & { exact?: true })[],
 * }}
 */
export function compileTypesInspection(source, filename, options) {
	/** @type {import('@tsrx/core/types').CompileError[]} */
	const errors = [];
	/** @type {import('@tsrx/core/types').AST.CommentWithLocation[]} */
	const comments = [];
	const ast = parseEditorModule(source, filename, {
		collect: true,
		loose: true,
		preserveParens: true,
		keywordTokens: true,
		errors,
		comments,
	});
	analyzeTsrx(ast, filename, { collect: true, loose: true, to_ts: true, errors, comments });
	const rendererConfig = normalizeRendererConfig(options?.renderers);
	const renderer = resolveRendererForFile(rendererConfig, filename ?? 'untitled.tsrx');
	const rendererPragma = authoredLeadingPragma(ast, comments)
		? null
		: createRendererTypePragma(renderer, ast);
	const typeOnlyComments = rendererPragma === null ? comments : [rendererPragma, ...comments];
	const dynamicJsxTypes = prepareDynamicJsxTypes(ast, typeOnlyComments);
	const transformAst =
		renderer.target === 'valdi' ? dynamicJsxTypes.ast : projectArmExits(dynamicJsxTypes.ast);
	const transform = selectOctaneTransform(dynamicJsxTypes?.componentAlias);
	const transformed = transform(
		projectWorkerScopes(
			projectModuleBoundaries(
				renderer.target === 'dom'
					? projectComponentChildren(projectNativeDomReads(transformAst), comments)
					: projectValdiRuntimeImports(transformAst, renderer, true),
				filename,
			),
		),
		source,
		filename,
		{
			collect: true,
			loose: true,
			typeOnly: true,
			inspect: true,
			errors,
			comments: typeOnlyComments,
		},
	);
	markNativeTemplateBodies(ast);
	return {
		code: transformed.code,
		sourceAst: ast,
		generatedAst: transformed.ast,
		segments: buildFatSegments(
			decodeSourceMappings(transformed.map?.mappings ?? ''),
			source,
			ast,
			transformed.code,
			collectDirectiveOrigins(ast, source),
		),
	};
}
