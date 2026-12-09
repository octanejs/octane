import { svgDataAttribute, svgLiteralRootOverride } from './path-svg.js';
import {
	contains,
	forwardedProps,
	hasEval,
	hasPrototypeAccess,
	literalJsxAttribute,
	nativeOutputOwner,
	returnedTextReceiver,
	renderUses,
	rootHandleEscapes,
	svgLocalReads,
} from './forwarded-props.js';
import { reactRenderer, staticReactProps, unreadServerStream } from './react-renderer.js';
import { linkedRenderState } from './linked-state.js';
import { nativeSetupHook } from './local-react-hook.js';
import {
	componentTagOrExport,
	inTypeNode,
	localSymbol,
	localUses,
	scalar,
	unchangedContextProviderUse,
	walkLocalValues,
} from './local-uses.js';
import {
	isPrimitiveLiteral,
	isWrapper,
	literalCondition,
	skipWrappers,
} from './expression-wrappers.js';
import ts from 'typescript';
import {
	atInitializedModuleHandle,
	effectHelpers,
	effectReceivers,
	fixedBinding,
	initializedBefore,
	stableExportedProp,
} from './effect-receivers.js';
import { isBareSvgTag, storeHookUses } from './store-hook-uses.js';
import { intlImports } from './react-intl.js';
import {
	DEPENDENCY_HOOKS,
	RADIX_TYPES,
	REACT_MODULES,
	TEXT_FIELD_COMPONENTS,
	TEXT_INPUT_TYPES,
	UNSUPPORTED_VALUES,
	hasOctaneValue,
	isComputedReactHookOrRef,
	mapPackageExport,
	mapQualifiedType,
	mapReactImport,
	missingExport,
	radixNamespace,
} from './mappings.js';

import type { Note, TransformOptions, TransformResult, Unported } from './types.js';

type Context = { template: boolean; descriptor?: boolean };
type Import = {
	context?: boolean | 'review-alias';
	module: string;
	local: string;
	imported: string;
	namespace: boolean;
	typeOnly: boolean;
	port: Unported | null;
};
const RADIX_SLOT_MEMBERS = new Map([
	['Root', 'Slot'],
	['Slot', 'Slot'],
	['Slottable', 'Slottable'],
]);

function quotedPropWithReference(node: ts.JsxAttributeLike) {
	return (
		ts.isJsxAttribute(node) &&
		!!node.initializer &&
		ts.isStringLiteral(node.initializer) &&
		node.initializer.text.includes('&')
	);
}

function singleCallbackExpression(body: ts.ConciseBody) {
	if (!ts.isBlock(body)) return body;
	const statement = body.statements[0];
	if (body.statements.length === 1 && ts.isReturnStatement(statement)) return statement.expression;
}

function directMember(receiver: ts.Node) {
	const parent = receiver.parent;
	if (
		ts.isPropertyAccessExpression(parent) &&
		parent.expression === receiver &&
		!parent.questionDotToken
	)
		return parent.name;
	if (ts.isQualifiedName(parent) && parent.left === receiver) return parent.right;
	return null;
}

function literalDisplayNameAssignment(ref: ts.Identifier, declaration: ts.FunctionDeclaration) {
	const member = ref.parent;
	if (
		!ts.isPropertyAccessExpression(member) ||
		member.expression !== ref ||
		member.questionDotToken ||
		member.name.text !== 'displayName'
	)
		return false;
	const assignment = member.parent;
	return (
		ts.isBinaryExpression(assignment) &&
		assignment.left === member &&
		assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		ts.isExpressionStatement(assignment.parent) &&
		assignment.parent.parent === declaration.parent &&
		assignment.getStart() >= declaration.end &&
		ts.isStringLiteralLike(skipWrappers(assignment.right))
	);
}

// React Router applications can augment this loader type on the original module.
function routerLoadContext(module: string, name: string) {
	return name === 'AppLoadContext' && (module === 'react-router' || module === 'react-router-dom');
}

function firstQualifiedName(name: ts.EntityName): ts.Identifier {
	while (ts.isQualifiedName(name)) name = name.left;
	return name;
}

function isValueTypeQuery(name: ts.EntityName) {
	while (ts.isQualifiedName(name.parent) && name.parent.left === name) name = name.parent;
	return ts.isTypeQueryNode(name.parent) && name.parent.exprName === name;
}

/** The lexical root of an interface base or class implements type. */
function typeHeritageRoot(node: ts.ExpressionWithTypeArguments) {
	if (!ts.isPartOfTypeNode(node)) return;
	let root = node.expression;
	while (ts.isPropertyAccessExpression(root) && !root.questionDotToken) root = root.expression;
	if (ts.isIdentifier(root) && root !== node.expression) return root;
}

function needsTouchValueOrNamespace(ref: ts.Identifier) {
	if (isValueTypeQuery(ref) || (ts.isQualifiedName(ref.parent) && ref.parent.left === ref))
		return true;
	let access: ts.Node = ref;
	while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access)
		access = access.parent;
	return ts.isExpressionWithTypeArguments(access.parent) && typeHeritageRoot(access.parent) === ref;
}

type Severity = Note['severity'];
type ModuleExports = TransformResult['exports'];

/** Marks emitted text whose whole line should go. */
const DROP = '\u0000DROP\u0000';
/**
 * Stands in for a newline inside a string or template literal while arms are
 * re-indented, so moving a literal never changes its value.
 */
const LITERAL_NEWLINE = '\u0000NL\u0000';

const TEMPLATE = { template: true };
const PLAIN = { template: false };
const DESCRIPTOR = { template: false, descriptor: true };
/** The local component that wraps an element no island can host and throws its `error`. */
const NO_PORT = 'NoOctanePort';
const INTL_FORMATTER = /^Formatted[A-Z]/;
const syntheticEventMembers = {
	nativeEvent: 'unknown',
	persist: '() => void',
	isDefaultPrevented: '() => boolean',
	isPropagationStopped: '() => boolean',
};

export const MAP_PARAMETER_TDZ = 'map-parameter-tdz';
export const MAP_PARAMETER_WRITE = 'map-parameter-write';
export const MAP_CALLBACK_SCOPE = 'map-callback-scope';
export const CONTEXT_ALIAS = 'context-path-alias';
export const CONTEXT_PROVIDER_GETTER = 'context-provider-getter';
export const ELEMENT_CHILD_ALIAS = 'element-child-path-alias';
export const INTL_PROVIDER_DEFAULTS = 'intl-provider-defaults';
export const REACT_TYPE_PROJECTION = 'react-type-projection';
export const MOTION_PRESENCE_OWNER = 'motion-presence-owner';
export const RETAINED_WORKSPACE_HOOK = 'retained-workspace-hook';
export const BUFFERED_SSR_OPTIONS = 'buffered-ssr-options';
export const BUFFERED_SSR_REACT_COMPONENT = 'buffered-ssr-react-component';
export const RETAINED_REGISTRY_BOUNDARY = 'retained-registry-boundary';

/** Rule names, as reported. */
const RULE = {
	binding: 'bindings',
	classComponent: 'class-component',
	consumer: 'context-consumer',
	defaultProps: 'default-props',
	descriptorChildren: 'descriptor-children',
	elementChildren: 'element-children',
	elementChildProp: 'element-child-prop',
	deps: 'hook-dependencies',
	eventObject: 'event-object',
	forwardRef: 'forward-ref',
	import: 'imports',
	legacyRoot: 'legacy-root',
	rootRender: 'root-render',
	serverRender: 'server-render',
	flushSync: 'flush-sync',
	renderProp: 'render-prop-children',
	documentShell: 'document-shell',
	nativeChange: 'native-text-change',
	nativeSignal: 'native-signal-read',
	nativeRefState: 'native-ref-state',
	className: 'class-attribute',
	provider: 'context-provider',
	strictMode: 'strict-mode',
	component: 'template-component',
	if: 'template-if',
	for: 'template-for',
	text: 'template-text',
	try: 'template-try',
	unsupported: 'unsupported-api',
	strong: 'strong',
	bindings: 'bindings',
	reactCompat: 'react-compat',
	baseUiRender: 'base-ui-render',
};

/** Base UI's packages: the upstream one and Octane's binding. */
const BASE_UI_MODULE = /^@(?:base-ui\/react|octanejs\/base-ui)(?:\/|$)/;

/** Whether an import is a value from Base UI. */
function isBaseUi(entry: Import | null): entry is Import {
	return !!entry && !entry.typeOnly && BASE_UI_MODULE.test(entry.module);
}

/**
 * Whether an element passed as Base UI's `render` sets a prop that
 * `mergeProps` combines with Base UI's own: a handler, `className`, or
 * `style`, or a spread that can hold one.
 */
function mergesProps(element: ts.JsxOpeningLikeElement) {
	return element.attributes.properties.some(
		(a) =>
			ts.isJsxSpreadAttribute(a) ||
			(ts.isIdentifier(a.name) && /^(?:on[A-Z].*|className|style)$/.test(a.name.text)),
	);
}

/** Whether a JSX attribute can be spelled as an object property: `a: '1'` for `a="1"`. */
function hasPropEntry(node: ts.JsxAttribute) {
	const value = node.initializer;
	if (!value) return true;
	if (ts.isStringLiteral(value)) return !quotedPropWithReference(node);
	return ts.isJsxExpression(value) && !!value.expression;
}

/**
 * Rewrite one React module as Octane.
 */
export function transformModule(
	source: string,
	filename: string,
	options: TransformOptions = {},
): TransformResult {
	return new ModuleTransform(source, filename, options).run();
}

export function projectTypeAt(node: ts.Node, types: TransformOptions['types']) {
	if (types?.sourceFile.text !== node.getSourceFile().text) return null;
	const peer = nodeSpanning(types.sourceFile, node.getStart(), node.end);
	// A shorthand and its identifier occupy the same span. Use the declared
	// prop contract when the binding stays stable and local code cannot supply it.
	if (
		peer &&
		ts.isShorthandPropertyAssignment(peer) &&
		ts.isIdentifier(node) &&
		ts.isShorthandPropertyAssignment(node.parent) &&
		node.parent.name === node
	) {
		const { sourceFile, checker } = types;
		const symbol = checker.getShorthandAssignmentValueSymbol(peer);
		const type = checker.getTypeAtLocation(peer.name);
		if (
			!scalar(type) ||
			!stableExportedProp(symbol, checker) ||
			((sourceFile.text.includes('eval') || sourceFile.text.includes('\\u')) && hasEval(sourceFile))
		)
			return null;
		return { type, checker };
	}
	if (peer?.kind !== node.kind) return null;
	return { type: types.checker.getTypeAtLocation(peer), checker: types.checker };
}

/**
 * Parse and bind one module on its own, with only the ES5 library and no
 * module resolution. Binding is enough to map every name to the declaration it
 * refers to, so a shadowed `useState` or event parameter is never mistaken for
 * another; the library gives the module's own types their array and string
 * members.
 */
export function bind(filename: string, source: string) {
	// The program asks its host for slash-delimited paths even on Windows.
	filename = filename.replaceAll('\\', '/');
	const lib = esLib();
	const sf = ts.createSourceFile(
		filename,
		source,
		ts.ScriptTarget.Latest,
		true,
		scriptKind(filename),
	);
	const host: ts.CompilerHost = {
		getSourceFile: (name) => (name === filename ? sf : name === lib.fileName ? lib : undefined),
		getDefaultLibFileName: () => lib.fileName,
		writeFile: () => {},
		getCurrentDirectory: () => '',
		getCanonicalFileName: (name) => name,
		useCaseSensitiveFileNames: () => true,
		getNewLine: () => '\n',
		fileExists: (name) => name === filename || name === lib.fileName,
		readFile: () => undefined,
	};
	const program = ts.createProgram({
		rootNames: [filename, lib.fileName],
		options: {
			noLib: true,
			noResolve: true,
			allowJs: true,
			jsx: ts.JsxEmit.Preserve,
			types: [],
			// As the compiler's typed-text proof requires: a `string` excludes
			// null, and an indexed read may be missing.
			strictNullChecks: true,
			noUncheckedIndexedAccess: true,
		},
		host,
	});
	return { sf, checker: program.getTypeChecker() };
}

const ES5_LIB_PATH = ts.getDefaultLibFilePath({}).replace(/[^/\\]+$/, 'lib.es5.d.ts');
let es5: ts.SourceFile | undefined;

/**
 * The ES5 library, parsed once and shared by every module's program, so
 * array and string members have types.
 */
function esLib() {
	es5 ??= ts.createSourceFile(
		'lib.es5.d.ts',
		ts.sys.readFile(ES5_LIB_PATH) as string,
		ts.ScriptTarget.Latest,
		true,
	);
	return es5;
}

let domTagNames: Set<string> | undefined;

/** The DOM library distinguishes built-in elements from project-specific JSX intrinsics. */
function isDOMTag(tag: string) {
	if (!domTagNames) {
		const file = ts.getDefaultLibFilePath({}).replace(/[^/\\]+$/, 'lib.dom.d.ts');
		const dom = ts.createSourceFile(file, ts.sys.readFile(file) ?? '', ts.ScriptTarget.Latest);
		domTagNames = new Set();
		for (const declaration of dom.statements) {
			if (!ts.isInterfaceDeclaration(declaration) || !declaration.name.text.endsWith('TagNameMap'))
				continue;
			for (const member of declaration.members) {
				if (member.name && ts.isStringLiteral(member.name)) domTagNames.add(member.name.text);
			}
		}
	}
	return domTagNames.has(tag);
}

/** Follow direct JSX children only through ordinary HTML hosts with no content override. */
function rendersOrdinaryHtmlChildren(opening: ts.JsxOpeningElement) {
	return (
		ts.isIdentifier(opening.tagName) &&
		/^(?:article|aside|div|footer|header|main|nav|section)$/.test(opening.tagName.text) &&
		opening.attributes.properties.every(
			(attr) =>
				ts.isJsxAttribute(attr) &&
				ts.isIdentifier(attr.name) &&
				!/^(?:children|dangerouslySetInnerHTML|is)$/i.test(attr.name.text),
		)
	);
}

function scriptKind(filename: string) {
	if (filename.endsWith('.tsx')) return ts.ScriptKind.TSX;
	if (filename.endsWith('.jsx')) return ts.ScriptKind.JSX;
	if (/\.[cm]?ts$/.test(filename)) return ts.ScriptKind.TS;
	// Plain .js files often hold JSX in React projects.
	return ts.ScriptKind.JSX;
}

export function nativeReactCompat(module: string, name: string) {
	return (
		(name === 'ReactCompat' || name === 'ReactCompatInline') &&
		(module === 'octane/react' || module === 'octane/react/server')
	);
}

export function skipParens(node: ts.Expression): ts.Expression {
	while (ts.isParenthesizedExpression(node)) node = node.expression;
	return node;
}

/**
 * The declaration as a rest binding, `rest` in `{ a, ...rest }`, or null.
 */
function asRest(declaration: ts.Declaration | null) {
	return declaration &&
		ts.isBindingElement(declaration) &&
		declaration.dotDotDotToken &&
		ts.isObjectBindingPattern(declaration.parent)
		? declaration
		: null;
}

function isJsx(node: ts.Node) {
	return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
}

function containsDirectJsx(expression: ts.Expression): boolean {
	const node = skipWrappers(expression);
	if (isJsx(node)) return true;
	if (ts.isConditionalExpression(node)) {
		return containsDirectJsx(node.whenTrue) || containsDirectJsx(node.whenFalse);
	}
	if (ts.isBinaryExpression(node)) {
		const op = node.operatorToken.kind;
		if (
			op === ts.SyntaxKind.AmpersandAmpersandToken ||
			op === ts.SyntaxKind.BarBarToken ||
			op === ts.SyntaxKind.QuestionQuestionToken
		) {
			return containsDirectJsx(node.left) || containsDirectJsx(node.right);
		}
		if (op === ts.SyntaxKind.CommaToken) {
			return containsDirectJsx(node.right);
		}
	}
	return false;
}

function numericConstantValue(node: ts.Expression): number | undefined {
	node = skipWrappers(node);
	if (ts.isNumericLiteral(node)) return Number(node.text);
	if (
		!ts.isPrefixUnaryExpression(node) ||
		(node.operator !== ts.SyntaxKind.MinusToken && node.operator !== ts.SyntaxKind.PlusToken)
	)
		return undefined;
	const operand = skipWrappers(node.operand);
	if (!ts.isNumericLiteral(operand)) return undefined;
	const value = Number(operand.text);
	return node.operator === ts.SyntaxKind.MinusToken ? -value : value;
}

function isNumericConstant(node: ts.Expression) {
	return numericConstantValue(node) !== undefined;
}

const TRUTHY = 1;
const FALSY = 2;
const NULLISH = 4;

function logicalRightCases(operator: ts.SyntaxKind) {
	switch (operator) {
		case ts.SyntaxKind.AmpersandAmpersandToken:
			return TRUTHY;
		case ts.SyntaxKind.BarBarToken:
			return FALSY | NULLISH;
		case ts.SyntaxKind.QuestionQuestionToken:
			return NULLISH;
		default:
			return 0;
	}
}

/** A deferred clsx call may test a binding only if its truth value stays fixed. */
function svgClassToken(
	expr: ts.Expression,
	fixedToken: (name: ts.Identifier, truthTest: boolean) => boolean,
	truthTest = false,
): boolean {
	expr = skipWrappers(expr);
	if (ts.isStringLiteralLike(expr)) return true;
	if (ts.isIdentifier(expr)) return fixedToken(expr, truthTest);
	if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken)
		return svgClassToken(expr.operand, fixedToken, true);
	if (ts.isConditionalExpression(expr))
		return (
			svgClassToken(expr.condition, fixedToken, true) &&
			svgClassToken(expr.whenTrue, fixedToken, truthTest) &&
			svgClassToken(expr.whenFalse, fixedToken, truthTest)
		);
	if (ts.isBinaryExpression(expr)) {
		const op = expr.operatorToken.kind;
		if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken)
			return (
				svgClassToken(
					expr.left,
					fixedToken,
					truthTest || op === ts.SyntaxKind.AmpersandAmpersandToken,
				) && svgClassToken(expr.right, fixedToken, truthTest)
			);
	}
	return false;
}

// A renderer can evaluate a child prop later than React. Keep the class map private
// to reads of individual tokens, including through another import of the same sheet.
function readsCssToken(ref: ts.Identifier) {
	const member = ref.parent;
	if (
		!ts.isPropertyAccessExpression(member) ||
		member.expression !== ref ||
		!ts.isIdentifier(member.name) ||
		Object.hasOwn(Object.prototype, member.name.text)
	)
		return false;
	let value: ts.Expression = member;
	while (isWrapper(value.parent) && value.parent.expression === value) value = value.parent;
	const use = value.parent;
	return (
		ts.isJsxExpression(use) ||
		(ts.isCallExpression(use) && use.arguments.includes(value)) ||
		(ts.isVariableDeclaration(use) && use.initializer === value) ||
		ts.isConditionalExpression(use) ||
		(ts.isPrefixUnaryExpression(use) && use.operator === ts.SyntaxKind.ExclamationToken) ||
		(ts.isBinaryExpression(use) &&
			(use.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
				use.operatorToken.kind === ts.SyntaxKind.BarBarToken))
	);
}

/**
 * Describe a package import that the codemod keeps on React.
 */
function portComment({ name, islands, blocked }: Unported) {
	const retained = `Retained React import of \`${name}\``;
	if (blocked > 0) return `${retained}. Review the uses that need a React renderer.`;
	return islands > 0
		? `${retained}. Its components render in React through ReactCompat.`
		: `${retained}. Keep React as a dependency.`;
}

/**
 * Whether a hole is already spelled as text, or as a literal the cast would
 * only clutter.
 */
function isTextSpelling(node: ts.Expression) {
	node = skipParens(node);
	return (
		ts.isNumericLiteral(node) ||
		ts.isBigIntLiteral(node) ||
		ts.isAsExpression(node) ||
		isStringSpelling(node)
	);
}

/**
 * Whether the compiler proves `node` a string by its spelling: a string
 * literal, a `String()` call, or a concatenation with one.
 */
function isStringSpelling(node: ts.Expression): boolean {
	node = skipParens(node);
	if (ts.isStringLiteral(node) || ts.isTemplateLiteral(node)) return true;
	if (ts.isCallExpression(node)) {
		return ts.isIdentifier(node.expression) && node.expression.text === 'String';
	}
	return (
		ts.isBinaryExpression(node) &&
		node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
		(isStringSpelling(node.left) || isStringSpelling(node.right))
	);
}

/**
 * What a type renders as: 1 when every member is a string, 2 when every
 * member is a string, number, or bigint and one is not a string, else 0. The
 * compiler's typed-text proof applies the same test.
 */
export function textKind(type: ts.Type): 0 | 1 | 2 {
	const { TypeFlags } = ts;
	const opaque =
		TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never | TypeFlags.VoidLike | TypeFlags.Null;
	if (type.flags & opaque) return 0;
	if (type.flags & TypeFlags.StringLike) return 1;
	if (type.flags & (TypeFlags.NumberLike | TypeFlags.BigIntLike)) return 2;
	if (!type.isUnion()) return 0;
	let kind: 0 | 1 | 2 = 1;
	for (const member of type.types) {
		const each = textKind(member);
		if (each === 0) return 0;
		if (each === 2) kind = 2;
	}
	return kind;
}

/** Every possible falsy value is one React skips, so a JSX guard can be an `@if`. */
function isBooleanGuardType(type: ts.Type): boolean {
	if (type.isUnion()) return type.types.every(isBooleanGuardType);
	return (
		(type.flags & (ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0
	);
}

/**
 * The outermost node of `sf` spanning exactly `[start, end)`.
 */
function nodeSpanning(sf: ts.SourceFile, start: number, end: number): ts.Node | null {
	let node: ts.Node = sf;
	for (;;) {
		const child = ts.forEachChild(node, (c) => (c.pos <= start && c.end >= end ? c : undefined));
		if (!child) return null;
		if (child.getStart(sf) === start && child.end === end) return child;
		node = child;
	}
}

/**
 * The attribute an element sets by `name`.
 */
function attributeOf(element: ts.JsxOpeningLikeElement, name: string) {
	return element.attributes.properties.find(
		(a): a is ts.JsxAttribute =>
			ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === name,
	);
}

/** Find a key on a row or one of its conditional arms. */
function rowKey(node: ts.Expression): ts.JsxAttribute | undefined {
	node = skipParens(node);
	if (ts.isConditionalExpression(node)) return rowKey(node.whenTrue) ?? rowKey(node.whenFalse);
	if (ts.isJsxElement(node)) return attributeOf(node.openingElement, 'key');
	if (ts.isJsxSelfClosingElement(node)) return attributeOf(node, 'key');
}

/**
 * The element an `if (c) return <A />;` guard returns, or null for any other
 * statement.
 */
function guardReturn(statement: ts.Statement): ts.Expression | null {
	if (!ts.isIfStatement(statement) || statement.elseStatement) return null;
	let then = statement.thenStatement;
	if (ts.isBlock(then)) {
		if (then.statements.length !== 1) return null;
		then = then.statements[0];
	}
	if (!ts.isReturnStatement(then) || !then.expression) return null;
	return isJsx(skipParens(then.expression)) ? then.expression : null;
}

function hasJsx(node: ts.Node): boolean {
	return isJsx(node) || (ts.forEachChild(node, hasJsx) ?? false);
}

/**
 * Whether any `return` in `statements`, outside nested functions, returns
 * JSX.
 */
function returnsJsx(statements: readonly ts.Statement[]) {
	const visit: (node: ts.Node) => boolean = (node) => {
		if (isFunctionLike(node)) return false;
		if (ts.isReturnStatement(node) && node.expression && hasJsx(node.expression)) return true;
		return ts.forEachChild(node, visit) ?? false;
	};
	return statements.some(visit);
}

/** Follow a clause's straight-line statements and plain lexical blocks to an exit. */
function clauseReturnsJsx(statements: readonly ts.Statement[]): boolean | undefined {
	for (const statement of statements) {
		if (ts.isReturnStatement(statement))
			return !!statement.expression && isJsx(skipWrappers(statement.expression));
		if (ts.isBreakStatement(statement) || ts.isThrowStatement(statement)) return false;
		if (ts.isBlock(statement)) {
			const returns = clauseReturnsJsx(statement.statements);
			if (returns !== undefined) return returns;
		}
	}
}

/** Document tags a router shell renders through `@octanejs/tanstack-router`. */
const DOCUMENT_TAGS: Record<string, string> = {
	html: 'Html',
	head: 'Head',
	body: 'Body',
};

function isNullish(node: ts.Node) {
	return (
		node.kind === ts.SyntaxKind.NullKeyword ||
		node.kind === ts.SyntaxKind.FalseKeyword ||
		(ts.isIdentifier(node) && node.text === 'undefined')
	);
}

function isFunctionLike(node: ts.Node) {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessor(node) ||
		ts.isSetAccessor(node) ||
		ts.isConstructorDeclaration(node)
	);
}

/**
 * Modules whose exports the codemod knows by name: React's, and Octane's own
 * for code already partly migrated.
 */
function isApiModule(module: string) {
	return module in REACT_MODULES || module === 'octane';
}

/**
 * Whether an identifier names a property rather than a binding.
 */
function isPropertyName(node: ts.Identifier) {
	const parent = node.parent;
	if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
	if (ts.isQualifiedName(parent)) return parent.right === node;
	return (
		'name' in parent &&
		parent.name === node &&
		(ts.isPropertyAssignment(parent) ||
			ts.isPropertySignature(parent) ||
			ts.isPropertyDeclaration(parent) ||
			ts.isMethodDeclaration(parent) ||
			ts.isMethodSignature(parent) ||
			ts.isJsxAttribute(parent))
	);
}

/**
 * Whether an identifier is the name a declaration introduces.
 */
function declaresName(node: ts.Identifier) {
	const parent = node.parent;
	if (!('name' in parent) || parent.name !== node) return false;
	return (
		ts.isVariableDeclaration(parent) ||
		ts.isFunctionDeclaration(parent) ||
		ts.isFunctionExpression(parent) ||
		ts.isClassDeclaration(parent) ||
		ts.isClassExpression(parent) ||
		ts.isParameter(parent) ||
		ts.isBindingElement(parent) ||
		ts.isImportSpecifier(parent) ||
		ts.isImportClause(parent) ||
		ts.isNamespaceImport(parent) ||
		ts.isTypeAliasDeclaration(parent) ||
		ts.isInterfaceDeclaration(parent) ||
		ts.isEnumDeclaration(parent) ||
		ts.isTypeParameterDeclaration(parent)
	);
}

/**
 * The names a binding pattern introduces.
 */
function bindingNames(name: ts.BindingName): string[] {
	if (ts.isIdentifier(name)) return [name.text];
	return name.elements.flatMap((element) =>
		ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
	);
}

/**
 * Whether `node` reads a name `test` accepts.
 */
function reads(node: ts.Node, test: (name: ts.Identifier) => boolean): boolean {
	if (ts.isIdentifier(node)) return test(node);
	return ts.forEachChild(node, (child) => reads(child, test) || undefined) === true;
}

/**
 * Whether moved code reads function context, including through a nested arrow.
 */
function readsFunctionContext(node: ts.Node, checker: ts.TypeChecker): boolean {
	if (
		node.kind === ts.SyntaxKind.ThisKeyword ||
		(ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.NewKeyword)
	)
		return true;
	if (ts.isIdentifier(node) && node.text === 'arguments') {
		const symbol = localSymbol(checker, node);
		return !!symbol && checker.isArgumentsSymbol(symbol);
	}
	if (isFunctionLike(node) && !ts.isArrowFunction(node)) {
		const name = node.name;
		// A computed method name runs before entering the method's own scope.
		return (
			!!name && ts.isComputedPropertyName(name) && readsFunctionContext(name.expression, checker)
		);
	}
	if (ts.isTypeNode(node) && ts.isPartOfTypeNode(node)) return false;
	return (
		ts.forEachChild(node, (child) => readsFunctionContext(child, checker) || undefined) === true
	);
}

/**
 * The children of an element that are more than layout whitespace.
 */
function contentOf(node: ts.JsxElement | ts.JsxFragment) {
	return node.children.filter(
		(child) => !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces),
	);
}

/** JSX emitters agree on empty ASCII indentation; spaces on a single line are children. */
export function withoutJsxIndentation(children: readonly ts.JsxChild[]) {
	return children.filter(
		(child) => !(ts.isJsxText(child) && /^[\t ]*[\r\n][\t\r\n ]*$/.test(child.text)),
	);
}

/**
 * A comment's text without its delimiters, to wrap as a JSX comment.
 */
function commentText(comment: string) {
	const body = comment.startsWith('//') ? comment.slice(2) : comment.slice(2, -2);
	return body.trim().replaceAll('*/', '* /');
}

const SIGNAL_MODULES = new Set([
	'octane/signals',
	'octane/signals/client',
	'octane/signals/server',
]);

function isLogicalOperator(op: ts.SyntaxKind) {
	return (
		op === ts.SyntaxKind.AmpersandAmpersandToken ||
		op === ts.SyntaxKind.BarBarToken ||
		op === ts.SyntaxKind.QuestionQuestionToken
	);
}

function isComponentName(name: string) {
	return /^[A-Z]/.test(name);
}

class ModuleTransform {
	readonly source: string;
	readonly filename: string;
	private reactEventParameters?: Set<ts.ParameterDeclaration>;
	readonly options: TransformOptions;
	readonly target: 'tsrx' | 'tsx';
	readonly strong: boolean;
	readonly effectAliases?: Map<ts.Expression, string>;
	readonly effectSnapshots?: Map<ts.ExpressionStatement, string[]>;
	private effectEdits?: Map<ts.Node, string>;
	private snapshotCaptures?: Map<ts.ArrowFunction, string[]>;
	private effectHelperCaptures?: Map<ts.ArrowFunction, ts.VariableStatement[]>;
	private linkedStateEdits?: Map<ts.Statement, string>;
	private nativeRefStoreFactory?: string;
	private linkedStateNames?: [string, string, string, string];
	/** React imports read as values, not only as types. */
	readonly valueUses = new Set<string>();
	hasSignalRuntime?: boolean;
	routerShell = false;
	readonly strictTypes: boolean;
	readonly sf: ts.SourceFile;
	readonly checker: ts.TypeChecker;
	readonly notes: Note[] = [];
	readonly rules: Record<string, number> = {};
	template = false;
	readonly indentUnit: string;
	/** Every import, keyed by its declaration. */
	readonly imports = new Map<ts.Node, Import>();
	radixSlotMembers?: Map<ts.MemberName, { replacement?: string; name: string }>;
	radixSlotImports?: Map<ts.Identifier, 'original' | 'native'>;
	nativeIntl = new Set<ts.ImportSpecifier>();
	hasReactBridge = false;
	readonly pathSvgImports = new Map<ts.ImportDeclaration, string>();
	readonly nativeStoreHooks = new Map<ts.ImportSpecifier, { from: string; name: string }>();
	/** React and Octane imports, by local name. */
	readonly apiLocals = new Map<string, Import>();
	/** React-module locals that are still referenced after the rewrite. */
	readonly used = new Set<string>();
	/** Imports the rewrite needs from Octane: module -> name -> { local, typeOnly } */
	readonly added = new Map<string, Map<string, { local: string; typeOnly: boolean }>>();
	/** Every name the module declares, to keep added imports from colliding. */
	readonly declared = new Set<string>();
	/** Attributes a parent rule has already consumed, such as a row key. */
	readonly removed = new Set<ts.JsxAttributeLike>();
	/** `<Fragment key>` rows whose key moved to the `@for` header. */
	readonly bare = new Set<ts.Node>();
	/** Map calls in output with a proven native renderer. */
	nativeOutputMaps?: WeakSet<ts.CallExpression>;
	private logicalResults?: WeakMap<ts.BinaryExpression, number>;
	/** Functions whose parameter list a rule replaced. */
	readonly parameters = new Map<ts.Node, string>();
	/** Rest props that give up `onChange` to a text field. */
	readonly restChange = new Set<ts.BindingElement>();
	/** Spreads of those rest props, which pass it as `onInput`. */
	readonly changeSpreads = new Set<ts.JsxSpreadAttribute>();
	/** Elements passed as Base UI's `render`, by the parameter their function names its props. */
	readonly renderElements = new Map<ts.JsxOpeningLikeElement, string>();
	/** The `render` element being emitted as its function's body. */
	private renderBody?: ts.Node;
	/** Proven element slots on converted top-level declarations, for the project caller pass. */
	readonly elementChildren: NonNullable<ModuleExports['elementChildren']> = [];
	private ordinaryElementMetadata: boolean | undefined;
	/** Components to mark `descriptorChildren`. */
	readonly descriptorComponents = new Set<ts.VariableDeclaration | ts.FunctionDeclaration>();
	/** Whether a `declare module` now augments `octane/jsx-runtime`. */
	augments = false;
	/** Each import specifier's unported package. */
	readonly ports = new Map<string, Unported | null>();
	/** Unported packages, by name. */
	readonly unported = new Map<string, Unported>();
	/** Elements to host in a `ReactCompat` island. */
	readonly islands = new Map<
		ts.JsxElement | ts.JsxSelfClosingElement,
		'ReactCompat' | 'ReactCompatInline'
	>();
	readonly inlineIntlMessages = new Set<ts.JsxSelfClosingElement>();
	readonly reactRendererBodies = new Map<ts.Node, string>();
	readonly originalStoreTags = new Map<ts.ImportSpecifier, string>();
	storeSourceNames?: Set<string>;
	/** Elements no island can host, with the error each throws where it renders. */
	readonly unrenderable = new Map<ts.Node, string>();
	/** Placeholder index -> import declaration. */
	readonly importSlots: ts.ImportDeclaration[] = [];
	private readonly retainedTypeNamespaces = new Set<ts.ImportClause>();
	intrinsicPropsHelper: string | null = null;
	hasJsx = false;
	/** Whether the module imports React, rather than already being Octane. */
	fromReact = false;
	/** Each specifier's new spelling, or null to keep it. */
	readonly resolved = new Map<string, string | null>();
	quote = "'";

	constructor(source: string, filename: string, options: TransformOptions) {
		this.source = source;
		this.filename = filename;
		this.options = options;
		if (options.captureEffectReceivers || options.snapshotEffectProperties)
			this.effectAliases = new Map();
		if (options.snapshotEffectProperties) this.effectSnapshots = new Map();
		this.target = options.target ?? 'tsrx';
		this.strong = options.strong === true;
		this.strictTypes = options.strictNullChecks === true && /\.[cm]?tsx?$/.test(filename);
		const { sf, checker } = bind(filename, source);
		this.sf = sf;
		this.checker = checker;
		this.indentUnit = /^\t/m.test(source) ? '\t' : '  ';
	}

	private get emitsTsrx() {
		return (
			this.template || (this.target === 'tsrx' && (this.hasJsx || /\.[jt]sx$/.test(this.filename)))
		);
	}

	run(): TransformResult {
		this.analyze();
		let code = this.emit(this.sf, PLAIN, 0);
		code = this.finishImports(code);
		code = code.replace(/^[ \t]*\u0000DROP\u0000[ \t]*\r?\n/gm, '').replaceAll(DROP, '');
		code = code.replaceAll(LITERAL_NEWLINE, '\n');
		if (this.unrenderable.size > 0) {
			const [props, result] = this.isTypeScript()
				? [': { error: string; children?: unknown }', ': never']
				: ['', ''];
			code = `${code.trimEnd()}\n\nfunction ${NO_PORT}({ error }${props})${result} {\n${this.indentUnit}throw new Error(error);\n}\n`;
		}
		if (this.nativeRefStoreFactory) {
			code = `${code.trimEnd()}

function ${this.nativeRefStoreFactory}<T>(initial: T) {
	let current = initial;
	let notify: (() => void) | null = null;
	return {
		get: () => current,
		subscribe(listener: () => void) {
			notify = listener;
			return () => { if (notify === listener) notify = null; };
		},
		attach(next: T) {
			if (current === next) return;
			current = next;
			notify?.();
		},
	};
}
`;
		}
		const tsrx = this.emitsTsrx;
		if (tsrx) code = code.replace(/^\/\*\*\s*@jsxImportSource\s+\S+\s*\*\/[ \t]*\r?\n/m, '');
		// A JavaScript module was never type-checked; as TSRX it stays unchecked.
		if (tsrx && /\.[cm]?jsx?$/.test(this.filename)) {
			code = code.replace(/^(#![^\n]*\n)?/, '$1// @ts-nocheck\n');
		}
		if (this.strong && tsrx) code = this.addStrongDirective(code);
		if (!tsrx && this.fromReact && this.hasJsx && /\.(?:[jt]sx|js)$/.test(this.filename)) {
			code = this.addJsxPragma(code);
		}
		return {
			code,
			changed: code !== this.source,
			template: tsrx,
			notes: this.notes.sort((a, b) => a.line - b.line),
			rules: this.rules,
			exports: this.exportsOf(),
			unported: [...this.unported.values()],
		};
	}

	exportsOf(): ModuleExports {
		const contexts: Set<string> = new Set();
		const exported: Set<string> = new Set();
		const reexports: ModuleExports['reexports'] = [];
		const isExported = (statement: ts.Statement) =>
			ts.canHaveModifiers(statement) &&
			ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		const elementChildren = [...this.elementChildren];
		let safeElementAliases: boolean | undefined;
		const descriptorChildren = [...this.descriptorComponents].flatMap((d) => {
			const statement = ts.isVariableDeclaration(d) ? d.parent.parent : d;
			return d.name && isExported(statement) ? [d.name.getText(this.sf)] : [];
		});
		for (const statement of this.sf.statements) {
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					if (!ts.isIdentifier(declaration.name) || !this.isContext(declaration.name)) continue;
					contexts.add(declaration.name.text);
					if (isExported(statement)) exported.add(declaration.name.text);
				}
			} else if (
				ts.isExportDeclaration(statement) &&
				statement.exportClause &&
				ts.isNamedExports(statement.exportClause)
			) {
				if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
					const pairs = statement.exportClause.elements.map<[string, string]>((element) => [
						(element.propertyName ?? element.name).text,
						element.name.text,
					]);
					reexports.push({ specifier: statement.moduleSpecifier.text, names: pairs });
				} else {
					for (const element of statement.exportClause.elements) {
						if (contexts.has((element.propertyName ?? element.name).text))
							exported.add(element.name.text);
						if (
							(!this.descriptorComponents.size && !this.elementChildren.length) ||
							statement.isTypeOnly ||
							element.isTypeOnly
						)
							continue;
						const local =
							this.checker.getExportSpecifierLocalTargetSymbol(element)?.valueDeclaration;
						if (
							local &&
							(ts.isFunctionDeclaration(local) || ts.isVariableDeclaration(local)) &&
							this.descriptorComponents.has(local)
						) {
							descriptorChildren.push(element.name.text);
						}
						if (local && ts.isFunctionDeclaration(local) && local.name) {
							const start = local.getStart(this.sf);
							if (
								this.elementChildren.some((slot) => slot.start === start) &&
								this.localUses(local.name).every(
									(ref) =>
										inTypeNode(ref) ||
										componentTagOrExport(ref) ||
										this.isOrdinaryElementMetadata(ref, local),
								) &&
								(safeElementAliases ??=
									this.options.mutableExports?.() !== true &&
									!contains(
										this.sf,
										(node) =>
											node.kind === ts.SyntaxKind.ThisKeyword ||
											(ts.isIdentifier(node) &&
												/^(?:eval|module|exports|require|arguments)$/.test(node.text) &&
												!isPropertyName(node) &&
												!declaresName(node) &&
												!inTypeNode(node)),
									))
							)
								elementChildren.push({ start, exported: element.name.text });
						}
					}
				}
			} else if (
				ts.isExportDeclaration(statement) &&
				statement.moduleSpecifier &&
				ts.isStringLiteral(statement.moduleSpecifier)
			) {
				reexports.push({ specifier: statement.moduleSpecifier.text, names: null });
			} else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
				if (contexts.has(statement.expression.text)) exported.add('default');
			}
		}

		// Each component's first native setup store hook, for diagnostics at standalone roots.
		const storeHookComponents = new Map<string, string>();
		for (const item of this.nativeStoreHooks.keys()) {
			for (const ref of this.localUses(item.name)) {
				const call = ref.parent;
				if (!ts.isCallExpression(call) || call.arguments.length || ts.isOptionalChain(call))
					continue;
				if (nativeSetupHook(ref, this.localUses, this.checker, undefined, true) !== 'first')
					continue;
				const component = ts.findAncestor(ref, ts.isFunctionLike);
				let name: string | undefined;
				if (component && ts.isFunctionDeclaration(component)) {
					if (component.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
						name = 'default';
					else name = component.name?.text;
				} else if (component && ts.isVariableDeclaration(component.parent)) {
					const binding = component.parent.name;
					if (ts.isIdentifier(binding)) name = binding.text;
				}
				if (name && !storeHookComponents.has(name)) storeHookComponents.set(name, item.name.text);
			}
		}

		return {
			contexts: [...exported],
			reexports,
			...(descriptorChildren.length ? { descriptorChildren } : {}),
			...(storeHookComponents.size ? { storeHookComponents: [...storeHookComponents] } : {}),
			...(elementChildren.length ? { elementChildren } : {}),
		};
	}

	// ---------------------------------------------------------------- analysis

	analyze() {
		// Added imports quote their module as the module's own imports do.
		const first = this.sf.statements.find(ts.isImportDeclaration);
		this.quote = first ? first.moduleSpecifier.getText(this.sf)[0] : "'";
		/** Locals whose package imports stay on React. */
		const portLocals = new Set<string>();
		const reactSvgImports = new Set<Import>();
		for (const statement of this.sf.statements) {
			if (
				ts.isExportDeclaration(statement) &&
				!statement.isTypeOnly &&
				statement.moduleSpecifier &&
				ts.isStringLiteral(statement.moduleSpecifier)
			) {
				const port = this.portOf(statement.moduleSpecifier.text);
				if (port) {
					this.note(
						RULE.bindings,
						'warning',
						statement,
						`\`${port.name}\` stays on React. Import its components directly where they render so they can render in a \`ReactCompat\` island.`,
					);
				}
			}
			if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
			const module = (statement.moduleSpecifier as ts.StringLiteral).text;
			if (module in REACT_MODULES) this.fromReact = true;
			if (/^@tanstack\/react-(?:router|start)(?:\/|$)/.test(module)) this.routerShell = true;
			const clause = statement.importClause;
			const record = (
				declaration: ts.Node,
				name: ts.Identifier,
				imported: string,
				typeOnly: boolean,
			) => {
				const entry = {
					module,
					local: name.text,
					imported,
					namespace: imported === '*',
					typeOnly,
					port: null,
				};
				this.imports.set(declaration, entry);
				if (
					module === 'radix-ui' &&
					(imported === 'Slot' || entry.namespace) &&
					this.resolve(module) === '@octanejs/radix'
				)
					this.planRadixSlots(name, entry.namespace);
				if (module === 'octane/react' || module === 'octane/react/server')
					this.hasReactBridge = true;
				if (
					this.target === 'tsrx' &&
					!typeOnly &&
					((imported === 'default' && module.endsWith('.svg?react')) ||
						(imported === 'ReactComponent' && module.endsWith('.svg')))
				)
					reactSvgImports.add(entry);
				if (isApiModule(module)) this.apiLocals.set(name.text, entry);
			};
			// A default import of React is the namespace in practice; any other
			// module's default import is its `default` export.
			if (clause.name) {
				record(clause, clause.name, isApiModule(module) ? '*' : 'default', clause.isTypeOnly);
			}
			const bindings = clause.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) {
				record(bindings, bindings.name, '*', clause.isTypeOnly);
			}
			if (bindings && ts.isNamedImports(bindings)) {
				for (const element of bindings.elements) {
					const imported = (element.propertyName ?? element.name).text;
					record(element, element.name, imported, clause.isTypeOnly || element.isTypeOnly);
				}
			}
		}
		// Resolve component wrappers through their imports before claiming native Intl hooks.
		if (this.options.reactIntlAdapter && this.source.includes('react-intl')) {
			this.nativeIntl = intlImports(
				this.sf,
				this.options.forwardedText,
				this.checker,
				(expr) => this.typeOf(expr),
				(fn) => this.isComponent(fn),
				(element) => !!this.authoredIsland(element),
				(element) => this.hostsInReact(element),
				(tag) =>
					!!returnedTextReceiver(
						tag,
						{
							typeOf: (n) => this.typeOf(n),
							text: (n) => textKind(this.typeOf(n)) !== 0,
						},
						this.localUses,
					),
				() => this.options.reactStoreComponent?.('react-intl') === true,
				(callee) => {
					const hook = this.directImportedValue(skipWrappers(callee))?.entry;
					return hook?.module === 'react' && this.options.originalReact === true
						? hook.imported
						: null;
				},
				(call, method) => {
					if (method === 'formatMessage' || this.options.automaticReactJsx)
						this.note(
							RULE.bindings,
							'error',
							call,
							`A React Intl formatter can schedule React DOM resources on the original request. Verify this ${method} call runs without renderer-owned effects, or keep it in the original React render.`,
						);
				},
			);
		}
		let safeStoreUses: ReturnType<typeof storeHookUses> | undefined;
		const descriptors = new Map<ts.Node, { item: ts.ImportSpecifier; props: string }>();
		for (const [declaration, entry] of this.imports) {
			if (entry.typeOnly || (ts.isImportSpecifier(declaration) && this.nativeIntl.has(declaration)))
				continue;
			if (
				this.target === 'tsrx' &&
				this.options.resolveStoreHook &&
				ts.isImportSpecifier(declaration) &&
				/^use[A-Z0-9]/.test(entry.imported) &&
				// The compiler only assigns custom hook slots to these local names.
				/^use[A-Z]/.test(entry.local) &&
				entry.local !== 'useContext'
			) {
				const statement = declaration.parent.parent.parent;
				if (!statement.attributes && !/\/\*|\/\//.test(statement.getText(this.sf))) {
					const pending: typeof descriptors = new Map();
					const from = this.options.resolveStoreHook(
						entry.module,
						entry.imported,
						(sharedInput, unchangedHelper, retainedArgument) => {
							safeStoreUses ??= storeHookUses(
								this.sf,
								this.checker,
								(fn) => this.isComponent(fn),
								(expr) => this.typeOf(expr),
							);
							pending.clear();
							return safeStoreUses(
								declaration,
								sharedInput,
								(elements) => {
									const args = elements.map((element) => this.storeReactDescriptor(element));
									if (!args.every((arg) => arg !== null)) return false;
									for (const [index, arg] of args.entries()) pending.set(elements[index], arg);
									return true;
								},
								unchangedHelper,
								retainedArgument,
							);
						},
					);
					if (from) {
						for (const [element, args] of pending) descriptors.set(element, args);
						this.nativeStoreHooks.set(declaration, from);
						continue;
					}
				}
			}
			if (nativeReactCompat(entry.module, entry.imported)) continue;
			entry.port = this.portOf(entry.module);
			if (entry.port) portLocals.add(entry.local);
		}
		for (const [element, { item, props }] of descriptors) {
			if (this.nativeIntl.has(item) && !this.originalStoreTags.has(item)) {
				if (this.localUses(item.name).every((ref) => descriptors.has(ref.parent)))
					this.nativeIntl.delete(item);
				else this.originalStoreTags.set(item, 'OriginalReact' + item.name.text);
			}
			const tag = this.originalStoreTags.get(item) ?? item.name.text;
			this.reactRendererBodies.set(element, tag + ', ' + props);
		}
		if (this.target === 'tsrx') {
			for (const item of this.nativeIntl) {
				const name = (item.propertyName ?? item.name).text;
				if (name !== 'FormattedMessage' && name !== 'IntlProvider') continue;
				for (const ref of this.localUses(item.name)) {
					const element = ref.parent;
					if (
						(!ts.isJsxOpeningElement(element) && !ts.isJsxSelfClosingElement(element)) ||
						element.tagName !== ref ||
						this.reactRendererBodies.has(element)
					)
						continue;
					if (name === 'IntlProvider') this.checkIntlProviderResources(element);
					else if (ts.isJsxSelfClosingElement(element)) {
						this.reportIntlFormatterOwner(element, 'generated native adapter');
						if (this.inParagraph(element) && this.options.reactCompatInline)
							this.inlineIntlMessages.add(element);
					}
				}
			}
		}
		let hasEval = false;
		const snapshots: ts.VariableDeclaration[] = [];
		const helperCalls: ts.CallExpression[] | undefined =
			this.effectAliases && this.options.captureEffectHelpers ? [] : undefined;
		if (
			this.source.includes('SubmitEvent') ||
			this.source.includes('ReactEventHandler') ||
			this.source.includes('\\u')
		)
			this.reactEventParameters = this.indexReactEventParameters();
		const fields: ts.JsxOpeningLikeElement[] = [];
		/** Values read as an element: cloned, inspected, or a `render` prop. */
		const elements: ts.Expression[] = [];
		/** Local names that may hold a component's own `children`. */
		const childrenNames = new Set(['children']);
		const visit = (node: ts.Node) => {
			if (ts.isParameter(node) && this.reactEventParameters?.has(node))
				this.checkReactEventParameter(node);
			if (ts.isIdentifier(node) && declaresName(node)) this.declared.add(node.text);
			if (
				this.options.captureEffectSnapshots &&
				ts.isVariableDeclaration(node) &&
				ts.isArrayBindingPattern(node.name) &&
				node.name.elements.length === 1
			)
				snapshots.push(node);
			if (
				(helperCalls ||
					this.options.pathSvgAdapter ||
					this.options.captureEffectSnapshots ||
					this.options.linkRenderState) &&
				ts.isIdentifier(node) &&
				node.text === 'eval'
			)
				hasEval = true;
			if (
				helperCalls &&
				ts.isCallExpression(node) &&
				node.arguments.length === 2 &&
				ts.isArrowFunction(node.arguments[0]!)
			)
				helperCalls.push(node);
			if (ts.isIdentifier(node) && portLocals.has(node.text)) this.planUnported(node);
			if (isJsx(node)) this.hasJsx = true;
			if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) fields.push(node);
			if (
				ts.isJsxAttribute(node) &&
				node.name.getText(this.sf) === 'render' &&
				node.initializer &&
				ts.isJsxExpression(node.initializer) &&
				node.initializer.expression
			) {
				elements.push(node.initializer.expression);
				if (isBaseUi(this.tagImport(node.parent.parent)))
					this.planRender(node.initializer.expression);
			}
			const option = ts.isCallExpression(node) && this.useRenderOption(node);
			if (option) this.planRender(option);
			if (ts.isCallExpression(node) && node.arguments[0] && this.readsElement(node.expression)) {
				elements.push(node.arguments[0]);
			}
			// `{ children: title }` renames the prop; `childrenOwner` checks the binding.
			if (
				ts.isBindingElement(node) &&
				node.propertyName?.getText(this.sf) === 'children' &&
				ts.isIdentifier(node.name)
			)
				childrenNames.add(node.name.text);
			if (
				((ts.isIdentifier(node) && childrenNames.has(node.text)) ||
					(ts.isPropertyAccessExpression(node) && node.name.text === 'children')) &&
				this.readsChildrenValue(node)
			) {
				const owner = this.childrenOwner(node);
				if (
					owner &&
					(ts.isFunctionDeclaration(owner) ||
						ts.isFunctionExpression(owner) ||
						ts.isArrowFunction(owner)) &&
					this.isComponent(owner)
				)
					elements.push(node);
			}
			ts.forEachChild(node, visit);
		};
		visit(this.sf);
		for (const call of helperCalls ?? []) {
			const plan = effectHelpers(
				call,
				this.checker,
				(name) => this.reactHook(name),
				this.localUses,
				!hasEval,
			);
			if (!plan) continue;
			const captures = (this.effectHelperCaptures ??= new Map());
			captures.set(
				plan.callback,
				plan.declarations.map(({ statement }) => statement),
			);
			for (const { statement, move } of plan.declarations) {
				if (move) (this.effectEdits ??= new Map()).set(statement, DROP);
			}
		}
		if (!hasEval) for (const decl of snapshots) this.planEffectSnapshot(decl);
		if (!hasEval && this.options.linkRenderState && this.strong && this.target === 'tsrx') {
			for (const statement of this.sf.statements) {
				if (ts.isFunctionDeclaration(statement) && this.isComponent(statement))
					this.planLinkedState(statement);
			}
		}
		if (this.hasReactBridge) {
			// A namespace used only for the native bridge needs no missing-port report.
			for (const module of ['octane/react', 'octane/react/server']) {
				const port = this.ports.get(module);
				if (port?.name === module && !port.islands && !port.blocked) {
					this.ports.delete(module);
					this.unported.delete(module);
				}
			}
		}
		const pathSvgTags = new Set<ts.Node>();
		const unknownSvgSlots = new Map<ts.Node, string>();
		if (
			this.target === 'tsrx' &&
			this.options.pathSvgAdapter &&
			!hasEval &&
			!/@jsx(?:ImportSource|Runtime|Frag)?\b/i.test(this.source)
		) {
			for (const [declaration, binding] of this.imports) {
				if (
					!ts.isImportClause(declaration) ||
					!ts.isImportDeclaration(declaration.parent) ||
					!declaration.name ||
					declaration.namedBindings ||
					declaration.parent.attributes ||
					binding.typeOnly ||
					!/\.svg$/i.test(binding.module)
				)
					continue;
				const refs = this.localUses(declaration.name);
				const fixed =
					refs.length === 1 && this.options.fixedColorSvgAdapter
						? this.fixedSvgColor(refs[0])
						: undefined;
				const eligible = refs.map((ref) =>
					this.nativePathSvgUse(
						ref,
						this.localUses,
						(tag, prop) =>
							unknownSvgSlots.set(
								ref,
								` Cannot prove where <${tag.text}> renders its ${prop === 'children' ? 'children' : prop + ' prop'}.`,
							),
						fixed?.attribute,
					),
				);
				if (!eligible.length || eligible.includes(false)) continue;
				const native = fixed
					? this.options.fixedColorSvgAdapter?.(binding.module, fixed.color)
					: this.options.pathSvgAdapter(binding.module);
				if (!native) continue;
				if (fixed) this.removed.add(fixed.attribute);
				this.pathSvgImports.set(declaration.parent, native);
				for (const ref of refs) pathSvgTags.add(ref);
			}
		}
		const bareSvgImports = new Set<ts.Node>();
		if (this.target === 'tsrx' && /\.(?:jsx?|tsx)$/.test(this.filename)) {
			// An explicit loader, query, or fragment doesn't use the bare SVG convention.
			const bare = /^#?[^!?#]*\.svg$/i;
			for (const [declaration, entry] of this.imports) {
				if (
					entry.typeOnly ||
					(entry.imported !== 'default' && !entry.namespace) ||
					!bare.test(entry.module)
				)
					continue;
				const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
				if (!statement?.attributes && bare.test(this.resolve(entry.module) ?? entry.module))
					bareSvgImports.add(declaration);
			}
		}
		for (const field of fields) {
			if (pathSvgTags.has(field.tagName)) this.count('svg-paths');
			else if (
				bareSvgImports.size &&
				isBareSvgTag(field.tagName, this.checker, bareSvgImports, this.localUses)
			) {
				this.note(
					'svg-issuer',
					'error',
					field.tagName,
					'This JSX tag can resolve to a bare SVG import. Loading the SVG from .tsrx can produce an asset URL. Import and render the SVG in a React-owned .tsx component hosted by ReactCompat, or configure a native SVG loader for .tsrx.' +
						(unknownSvgSlots.get(field.tagName) ?? '') +
						(this.options.pathSvgAdapter
							? ' For an asset with supported static geometry, run --svg-paths on the SVG file and verify the receiving renderer before using the native component.'
							: ''),
				);
			}
			if (this.takesChange(field)) this.planRestChange(field);
			if (!reactSvgImports.size) continue;
			const asset = this.importOf(field.tagName);
			if (!asset || !reactSvgImports.has(asset)) continue;
			if (
				ts.findAncestor(
					field,
					(node) =>
						(ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) &&
						((ts.isJsxElement(node.parent) &&
							this.reactCompatTag(node.parent.openingElement.tagName)) ||
							this.islands.has(node)),
				)
			)
				continue;
			reactSvgImports.delete(asset);
			this.note(
				RULE.bindings,
				'warning',
				field.tagName,
				`\`<${asset.local}>\` uses a React SVG import convention from \`${asset.module}\`. If your loader returns a React component, render it in a ReactCompat island or provide an Octane component.`,
			);
		}
		// Follow a local helper's inspected parameter back to its call arguments.
		// Each parameter is expanded once, including when helpers call one another.
		let calls: Map<string, ts.CallExpression[]> | undefined;
		const seen = new Set<ts.ParameterDeclaration>();
		for (const element of elements) {
			this.planDescriptorChildren(element);
			const value = skipWrappers(element);
			const param = ts.isIdentifier(value) && this.declarationOf(value);
			if (!param || !ts.isParameter(param) || param.dotDotDotToken || seen.has(param)) continue;
			seen.add(param);
			const fn = param.parent;
			let binding: ts.FunctionDeclaration | ts.VariableDeclaration;
			if (ts.isFunctionDeclaration(fn)) binding = fn;
			else if (
				ts.isVariableDeclaration(fn.parent) &&
				fn.parent.initializer === fn &&
				ts.getCombinedNodeFlags(fn.parent) & ts.NodeFlags.Const
			)
				binding = fn.parent;
			else continue;
			if (!binding.name || !ts.isIdentifier(binding.name)) continue;
			const index = fn.parameters
				.filter((p) => !ts.isIdentifier(p.name) || p.name.text !== 'this')
				.indexOf(param);
			calls ??= this.namedCalls();
			for (const call of calls.get(binding.name.text) ?? []) {
				if (!ts.isIdentifier(call.expression) || this.declarationOf(call.expression) !== binding)
					continue;
				if (call.arguments[index] && !call.arguments.slice(0, index + 1).some(ts.isSpreadElement)) {
					elements.push(call.arguments[index]);
				}
			}
		}
	}

	/** Indexed only for modules that inspect a local helper parameter. Resolve names at the use site. */
	namedCalls() {
		const calls = new Map<string, ts.CallExpression[]>();
		const visit = (node: ts.Node) => {
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length) {
				const name = node.expression.text;
				const sites = calls.get(name);
				if (sites) sites.push(node);
				else calls.set(name, [node]);
			}
			ts.forEachChild(node, visit);
		};
		visit(this.sf);
		return calls;
	}

	/** Only one authored element can move into an explicit children prop. */
	singleElementChild(node: ts.JsxElement) {
		const { openingElement, closingElement, children } = node;
		if (
			!openingElement.attributes.properties.every(
				(attr) => ts.isJsxAttribute(attr) && attr.name.getText(this.sf) !== 'children',
			) ||
			closingElement.getText(this.sf) !== `</${openingElement.tagName.getText(this.sf)}>`
		)
			return null;
		const content = withoutJsxIndentation(children);
		const [child] = content;
		return content.length === 1 && (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child))
			? child
			: null;
	}

	/** The consolidated React package exports Slot as a namespace, unlike the binding. */
	planRadixSlots(binding: ts.Identifier, namespace: boolean) {
		const members = new Map<ts.MemberName, string>();
		for (const ref of this.localUses(binding)) {
			const first = directMember(ref);
			if (namespace && first && first.text !== 'Slot') continue;
			const member = namespace && first ? directMember(first.parent) : first;
			const name = member && RADIX_SLOT_MEMBERS.get(member.text);
			const access = member?.parent;
			const use = access?.parent;
			let reason: string | undefined;
			if (
				!use ||
				!(ts.isJsxOpeningElement(use) ||
				ts.isJsxSelfClosingElement(use) ||
				ts.isJsxClosingElement(use)
					? use.tagName === access
					: ts.isTypeQueryNode(use) && use.exprName === access)
			) {
				reason =
					'Use Radix Slot.Root, Slot.Slot, or Slot.Slottable as a direct JSX tag or type query to migrate it.';
			} else if (ts.isJsxOpeningElement(use) || ts.isJsxSelfClosingElement(use)) {
				if (!this.radixSlotChildren(use))
					reason = 'The codemod can only migrate Radix Slot with a single intrinsic element child.';
			}
			if (!member || !name || reason) {
				(this.radixSlotImports ??= new Map()).set(binding, 'original');
				this.note(
					RULE.binding,
					'error',
					ref,
					reason ?? 'The Octane binding has no equivalent Radix Slot member.',
				);
				return;
			}
			members.set(member, name);
		}
		for (const [member, name] of members) {
			const replacement = namespace
				? `${binding.text}.${name}`
				: name === 'Slot'
					? binding.text
					: undefined;
			if (!namespace && replacement) (this.radixSlotImports ??= new Map()).set(binding, 'native');
			(this.radixSlotMembers ??= new Map()).set(member, { replacement, name });
		}
	}

	/** An intrinsic child cannot be a Slottable marker or an alias of one. */
	radixSlotChildren(tag: ts.JsxOpeningLikeElement) {
		const intrinsic = (child: ts.Node | null) => {
			if (!child || (!ts.isJsxElement(child) && !ts.isJsxSelfClosingElement(child))) return false;
			const name = ts.isJsxElement(child) ? child.openingElement.tagName : child.tagName;
			return ts.isIdentifier(name) && /^[a-z]/.test(name.text);
		};
		if (ts.isJsxOpeningElement(tag)) return intrinsic(this.singleElementChild(tag.parent));
		return tag.attributes.properties.every((attr) => {
			if (!ts.isJsxAttribute(attr)) return false;
			if (attr.name.getText(this.sf) !== 'children') return true;
			const value = attr.initializer;
			return (
				!!value &&
				ts.isJsxExpression(value) &&
				!!value.expression &&
				intrinsic(skipWrappers(value.expression))
			);
		});
	}

	/**
	 * The package that the codemod keeps on React for this specifier, or null.
	 */
	portOf(module: string) {
		let port = this.ports.get(module);
		if (port === undefined) {
			const name = isApiModule(module) ? null : (this.options.unported?.(module) ?? null);
			port = name === null ? null : (this.unported.get(name) ?? { name, islands: 0, blocked: 0 });
			if (port) this.unported.set(port.name, port);
			this.ports.set(module, port);
		}
		return port;
	}

	/** Find the paragraph receiving an island through transparent child syntax. */
	private inParagraph(value: ts.Node) {
		for (;;) {
			const parent = value.parent;
			if (ts.isJsxElement(parent)) {
				const tag = parent.openingElement.tagName;
				if (this.calleeName(tag) !== 'Fragment') {
					if (!ts.isIdentifier(tag)) return false;
					// The emitter removes an earlier run's fallback around the original element.
					if (tag.text !== NO_PORT) return tag.text === 'p';
				}
			} else if (!(
				ts.isJsxFragment(parent) ||
				(ts.isJsxExpression(parent) && !parent.dotDotDotToken) ||
				isWrapper(parent) ||
				(ts.isConditionalExpression(parent) && parent.condition !== value) ||
				(ts.isBinaryExpression(parent) &&
					(parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
						parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
						(parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
							parent.right === value)))
			)) {
				return false;
			}
			value = parent;
		}
	}

	/**
	 * A component from a retained React import renders in React, inside
	 * a `ReactCompat` island, when its element hands React nothing Octane
	 * renders. Its hooks and contexts cannot run in an Octane component, so
	 * they are reported.
	 */
	planUnported(node: ts.Identifier) {
		if (this.reactRendererBodies.has(node.parent)) return;
		const binding = this.inImport(node) ? null : this.importOf(node);
		const port = binding?.port;
		if (!port) return;
		// `Toast.Bar`, through a namespace or default import, is the member.
		const member =
			ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
				? node.parent
				: node;
		const name = ts.isPropertyAccessExpression(member)
			? member.name.text
			: binding.imported === 'default' || binding.namespace
				? node.text
				: binding.imported;
		if (nativeReactCompat(binding.module, name)) return;
		const text = member.getText(this.sf);
		const parent = member.parent;
		const block = (message: string) => {
			port.blocked++;
			const error = `${message} \`${port.name}\` stays on React.`;
			this.note(RULE.bindings, 'error', member, error);
			return error;
		};
		if (
			(ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
			parent.tagName === member
		) {
			const element = ts.isJsxOpeningElement(parent) ? parent.parent : parent;
			const authored = this.authoredIsland(element);
			if (authored) {
				if (!this.islandRoot(authored, element)) {
					block(
						`Keep \`<${text}>\` in React. The codemod can transport one component child or a conditional selecting the same imported component on every branch. Move other selections and nested JSX into a React component.`,
					);
				} else if (!this.hostsInReact(element)) {
					block(
						`The props or children of \`<${text}>\` contain JSX that cannot cross into an authored ReactCompat boundary.`,
					);
				}
				return;
			}
			const paragraph = this.inParagraph(element);
			let reason = !this.hostsInReact(element)
				? `\`<${text}>\` takes children or props that Octane renders, which cannot cross into a React island.`
				: this.options.reactCompat
					? null
					: `\`<${text}>\` can render in a \`ReactCompat\` island only with React and React DOM 19.2 or newer in the React 19 series.`;
			if (reason === null && paragraph && !this.options.reactCompatInline)
				reason = `<${text}> needs ReactCompatInline to stay inside this paragraph. Install an Octane release that exports it or keep the paragraph in React.`;
			if (reason === null) {
				port.islands++;
				const importedName = ts.isPropertyAccessExpression(member)
					? member.name.text
					: binding.imported;
				if (
					binding.module === 'react-intl' &&
					(name === 'FormattedMessage' ||
						(this.options.reactIntlAdapter && INTL_FORMATTER.test(importedName)))
				)
					this.reportIntlFormatterOwner(element, 'generated island');
				this.checkIslandLayoutRef(parent);
				this.islands.set(element, paragraph ? 'ReactCompatInline' : 'ReactCompat');
			} else {
				// Octane fails on a React component deep in its renderer, naming
				// neither it nor its package, so it throws this error there instead.
				this.unrenderable.set(element, block(reason));
			}
		} else if (ts.isCallExpression(parent) && parent.expression === member) {
			if (/^use[A-Z0-9]/.test(name))
				block(`\`${text}\` is a React hook. Keep this hook call under a React renderer.`);
		} else if (
			ts.isCallExpression(parent) &&
			/^(?:use|useContext)$/.test(this.calleeName(parent.expression) ?? '')
		) {
			block(`\`${text}\` is a React context. Keep this context read under a React renderer.`);
		}
	}

	/** A layout setup can depend on the child ref from the original shared commit. */
	private checkIslandLayoutRef(tag: ts.JsxOpeningLikeElement) {
		const attr = tag.attributes.properties.findLast(
			(p) => ts.isJsxSpreadAttribute(p) || (ts.isIdentifier(p.name) && p.name.text === 'ref'),
		);
		const value = attr && ts.isJsxAttribute(attr) && attr.initializer;
		if (!attr || !value || !ts.isJsxExpression(value) || !value.expression) return;
		const element = ts.isJsxOpeningElement(tag) ? tag.parent : tag;
		const owner = ts.findAncestor(element, isFunctionLike);
		if (!owner) return;
		const layoutRead = (ref: ts.Identifier) => {
			if (directMember(ref)?.text !== 'current') return false;
			const setup = ts.findAncestor(ref, ts.isFunctionLike);
			if (!setup || !ts.isArrowFunction(setup) || setup.modifiers?.length) return false;
			const call = setup.parent;
			if (
				!ts.isCallExpression(call) ||
				call.arguments[0] !== setup ||
				call.questionDotToken ||
				this.reactHook(call.expression) !== 'useLayoutEffect' ||
				!ts.isExpressionStatement(call.parent) ||
				call.parent.parent !== owner.body
			)
				return false;
			let value: ts.Node = ref.parent;
			while (
				isWrapper(value.parent) ||
				ts.isPropertyAccessExpression(value.parent) ||
				ts.isTemplateSpan(value.parent) ||
				ts.isTemplateExpression(value.parent) ||
				(ts.isPrefixUnaryExpression(value.parent) &&
					value.parent.operator === ts.SyntaxKind.ExclamationToken) ||
				(ts.isCallExpression(value.parent) &&
					(value.parent.expression === value || !ts.isOptionalChain(value.parent)))
			)
				value = value.parent;
			const step = value.parent;
			return (
				value === setup.body ||
				(ts.isExpressionStatement(step) &&
					step.parent === setup.body &&
					ts.isBlock(setup.body) &&
					setup.body.statements[0] === step)
			);
		};
		const readsInLayout = (name: ts.Identifier) => {
			const init = this.constValue(name);
			if (
				!init ||
				!ts.isCallExpression(init) ||
				init.questionDotToken ||
				init.arguments.length !== 1 ||
				init.arguments[0].kind !== ts.SyntaxKind.NullKeyword ||
				this.reactHook(init.expression) !== 'useRef' ||
				!fixedBinding(this.checker, name, element) ||
				!initializedBefore(this.checker, name, element)
			)
				return false;
			return this.localUses(name).some(layoutRead);
		};
		const ref = skipWrappers(value.expression);
		let late = ts.isIdentifier(ref) && readsInLayout(ref);
		if (
			ts.isArrowFunction(ref) &&
			!ref.modifiers?.length &&
			ref.parameters.length === 1 &&
			!ref.parameters[0].initializer &&
			!ref.parameters[0].dotDotDotToken
		) {
			const body = ref.body;
			const assign = (value: ts.Expression) => {
				const write = skipWrappers(value);
				if (!ts.isBinaryExpression(write) || write.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
					return false;
				const left = skipWrappers(write.left);
				const right = skipWrappers(write.right);
				if (
					ts.isPropertyAccessExpression(left) &&
					left.name.text === 'current' &&
					ts.isIdentifier(left.expression) &&
					ts.isIdentifier(right) &&
					this.declarationOf(right) === ref.parameters[0] &&
					fixedBinding(this.checker, right, write)
				)
					return readsInLayout(left.expression);
				return false;
			};
			if (ts.isBlock(body)) {
				for (const step of body.statements) {
					if (!ts.isExpressionStatement(step)) break;
					if ((late = assign(step.expression))) break;
				}
			} else late = assign(body);
		}

		if (late)
			this.note(
				'react-island-layout-ref',
				'error',
				attr,
				'This layout effect can run before the generated ReactCompat island sets its child ref. Keep both in React or move the layout work to the ref callback.',
			);
	}

	private reportIntlFormatterOwner(
		node: ts.Node,
		boundary: 'generated island' | 'generated native adapter',
	) {
		this.note(
			RULE.bindings,
			'error',
			node,
			`A React Intl formatter can depend on ancestor contexts or schedule React DOM resources outside this ${boundary}. Verify the provider and its formatters, or keep the formatter under its original React ancestors.`,
		);
	}

	private fixedSvgColor(ref: ts.Identifier) {
		const tag = ref.parent;
		if (!ts.isJsxSelfClosingElement(tag) || tag.tagName !== ref) return;
		const attribute = tag.attributes.properties.find(
			(attr): attr is ts.JsxAttribute =>
				ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && attr.name.text === 'style',
		);
		const value = attribute?.initializer;
		if (!attribute || !value || !ts.isJsxExpression(value) || /\/[/*]/.test(attribute.getText()))
			return;
		const object = value.expression;
		if (!object || !ts.isObjectLiteralExpression(object) || object.properties.length !== 1) return;
		const property = object.properties[0];
		if (
			!ts.isPropertyAssignment(property) ||
			!ts.isIdentifier(property.name) ||
			property.name.text !== 'color' ||
			!ts.isStringLiteral(property.initializer)
		)
			return;
		const match = /^var\((--[a-z][a-z0-9-]*)\)$/.exec(property.initializer.text);
		if (!match) return;
		// Keep the styled element in a direct return through intrinsic children.
		let output: ts.Node = tag;
		while (
			ts.isJsxElement(output.parent) &&
			ts.isIdentifier(output.parent.openingElement.tagName) &&
			/^[a-z]/.test(output.parent.openingElement.tagName.text)
		)
			output = output.parent;
		while (ts.isParenthesizedExpression(output.parent)) output = output.parent;
		const ret = output.parent;
		if (
			ts.isReturnStatement(ret) &&
			ts.isBlock(ret.parent) &&
			ts.isFunctionDeclaration(ret.parent.parent) &&
			ret.parent.statements.length === 1
		)
			return { attribute, color: match[1] };
	}

	nativePathSvgUse(
		ref: ts.Identifier,
		uses: ReturnType<typeof localUses>,
		unproven: (tag: ts.Identifier, prop: string) => void,
		fixedStyle?: ts.JsxAttribute,
	) {
		const tag = ref.parent;
		if (!ts.isJsxSelfClosingElement(tag) || tag.tagName !== ref || tag.typeArguments) return false;
		const supported = tag.attributes.properties.every((attr) => {
			if (attr === fixedStyle) return true;
			if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) return false;
			const value = attr.initializer;
			if (attr.name.text === 'style')
				return attributeOf(tag, 'style') === attr && this.svgInlineTransform(value);
			if (attr.name.text === 'className')
				return (
					!!value &&
					(ts.isStringLiteral(value) ||
						(ts.isJsxExpression(value) &&
							!!value.expression &&
							this.svgClassName(value.expression)))
				);
			if (
				value &&
				ts.isStringLiteral(value) &&
				(svgDataAttribute(attr.name.text) || svgLiteralRootOverride(attr.name.text, value.text))
			)
				return true;
			return attr.name.text === 'aria-hidden' && literalJsxAttribute(attr);
		});
		if (!supported) return false;
		this.svgRead ??= svgLocalReads(
			this.checker,
			uses,
			(node) => this.typeOf(node),
			(type) => ts.isTypeReferenceNode(type) && this.reactTypeName(type.typeName) === 'ReactNode',
		);
		return this.nativeOutput(this.svgRead(tag) ?? tag, uses, unproven);
	}

	private planLinkedState(owner: ts.FunctionDeclaration) {
		const plan = linkedRenderState(
			owner,
			this.checker,
			(name) => this.localUses(name),
			(expr) => {
				const hook = this.callee(expr);
				return hook?.module === 'react' && hook.name === 'useState';
			},
			(expr) => this.strictTypes && isBooleanGuardType(this.typeOf(expr)),
		);
		if (!plan) return;
		const fresh = (base: string) => {
			let name = base;
			while (this.declared.has(name) || this.readsGlobal(name)) name += '_';
			this.declared.add(name);
			return name;
		};
		const hook = this.require('octane', 'useLinkedState', false);
		// These locals live in separate component scopes. Reserve names against the source once.
		const [active, previous, seen, initialName] = (this.linkedStateNames ??= [
			fresh('active'),
			fresh('previous'),
			fresh('seen'),
			fresh('initial'),
		]);
		const initial = plan.eager ? initialName : active;
		const indent = this.indentOf(plan.state),
			line = '\n' + indent,
			inner = line + this.indentUnit;
		const flag = plan.flag.getText(this.sf);
		const eager = plan.eager ? `const ${initial} = ${plan.eager.getText(this.sf)};${line}` : '';
		const input = plan.eager ? `!!(${flag})` : flag;
		const replay = plan.replay.map((read) => `void (${read.getText(this.sf)});`).join(' ');
		// Re-read the original prelude before publication: a retrying getter can suspend.
		const replacement =
			eager +
			`const [${plan.name}] = ${hook}(${input}, (${active}, ${previous}): boolean => {${inner}` +
			`const ${seen} = (${previous}?.value ?? ${initial}) === true;${inner}` +
			`if (${active} && !${seen}) { ${replay} }${inner}return ${seen} || ${active};${line}});`;
		const edits = (this.linkedStateEdits ??= new Map());
		edits.set(plan.state, replacement);
		edits.set(plan.guard, DROP);
	}

	/** In a candidate module, locally constructed elements can leave only as this component's output. */
	private elementsOnlyInReturn(owner: ts.FunctionDeclaration) {
		const hooks = new Set(['useState', 'useEffect', 'useRef']);
		const escapes = (node: ts.Node): boolean => {
			if (isJsx(node)) {
				if (!ts.isJsxSelfClosingElement(node)) return true;
				let output: ts.Node = node;
				while (
					ts.isParenthesizedExpression(output.parent) ||
					(ts.isConditionalExpression(output.parent) && output !== output.parent.condition)
				)
					output = output.parent;
				if (
					!ts.isReturnStatement(output.parent) ||
					ts.findAncestor(output.parent, ts.isFunctionLike) !== owner
				)
					return true;
			}
			if (
				ts.isCallExpression(node) &&
				(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
					(ts.isIdentifier(node.expression) && node.expression.text === 'require'))
			)
				return true;
			if (
				ts.isIdentifier(node) &&
				this.apiLocals.has(node.text) &&
				!this.inImport(node) &&
				!inTypeNode(node)
			) {
				const api = this.importOf(node);
				if (api && !api.typeOnly) {
					const name =
						api.namespace &&
						ts.isPropertyAccessExpression(node.parent) &&
						node.parent.expression === node
							? node.parent.name.text
							: api.imported;
					if (api.module !== 'react' || !hooks.has(name)) return true;
				}
			}
			return ts.forEachChild(node, (child) => escapes(child) || undefined) === true;
		};
		return !escapes(this.sf);
	}

	/** Standard library scalar observations can be captured at the same instant. */
	private platformScalar(expr: ts.Expression): boolean {
		const types = this.options.types;
		const peer =
			types?.sourceFile.text === this.source
				? nodeSpanning(types.sourceFile, expr.getStart(), expr.end)
				: expr;
		if (!peer || peer.kind !== expr.kind) return false;
		const check = peer === expr ? this.checker : types!.checker;
		const member = ts.isCallExpression(peer) && !peer.arguments.length ? peer.expression : peer;
		return (
			ts.isPropertyAccessExpression(member) &&
			ts.isIdentifier(member.expression) &&
			[member.expression, member.name].every(
				(id) => check.getSymbolAtLocation(id)?.valueDeclaration?.getSourceFile().hasNoDefaultLib,
			) &&
			scalar(check.getTypeAtLocation(peer))
		);
	}

	/** Keep an immutable mount value in a ref when only sibling React effects observe it. */
	private planEffectSnapshot(decl: ts.VariableDeclaration) {
		const call = decl.initializer;
		const element = ts.isArrayBindingPattern(decl.name) ? decl.name.elements[0] : undefined;
		if (
			!ts.isVariableDeclarationList(decl.parent) ||
			!(decl.parent.flags & ts.NodeFlags.Const) ||
			decl.type ||
			!element ||
			!ts.isBindingElement(element) ||
			!ts.isIdentifier(element.name) ||
			element.initializer ||
			element.dotDotDotToken ||
			!call ||
			!ts.isCallExpression(call) ||
			call.questionDotToken ||
			call.arguments.length !== 1 ||
			!ts.isArrowFunction(call.arguments[0]) ||
			call.arguments[0].modifiers?.length
		)
			return;
		const state = this.callee(call.expression);
		if (
			state?.module !== 'react' ||
			state.name !== 'useState' ||
			/\/[*/]/.test(decl.name.getText(this.sf)) ||
			/\/[*/]/.test(call.expression.getText(this.sf))
		)
			return;

		const name = element.name;
		const owner = ts.findAncestor(decl, ts.isFunctionLike);
		if (
			!owner ||
			!ts.isFunctionDeclaration(owner) ||
			!owner.name ||
			!ts.isSourceFile(owner.parent) ||
			this.localUses(owner.name).some((ref) => !inTypeNode(ref))
		)
			return;
		// Forward unchanged arguments, literals, and platform scalars in ordinary records.
		// A callable or a local component result could have renderer-specific identity.
		const data = (input: ts.Expression): boolean => {
			const expr = skipWrappers(input);
			if (ts.isObjectLiteralExpression(expr))
				return expr.properties.every(
					(field) =>
						(ts.isPropertyAssignment(field) &&
							(ts.isIdentifier(field.name) ||
								ts.isStringLiteralLike(field.name) ||
								ts.isNumericLiteral(field.name)) &&
							field.name.text !== '__proto__' &&
							data(field.initializer)) ||
						(ts.isShorthandPropertyAssignment(field) &&
							!field.objectAssignmentInitializer &&
							data(field.name)),
				);
			if (ts.isIdentifier(expr)) {
				const symbol = ts.isShorthandPropertyAssignment(expr.parent)
					? this.checker.getShorthandAssignmentValueSymbol(expr.parent)
					: this.checker.getSymbolAtLocation(expr);
				const binding = symbol?.valueDeclaration;
				if (
					!binding ||
					!(ts.isParameter(binding) || ts.isBindingElement(binding)) ||
					!ts.isIdentifier(binding.name)
				)
					return false;
				let param: ts.Node = binding;
				while (ts.isBindingElement(param) && !param.initializer) param = param.parent.parent;
				return (
					ts.isParameter(param) &&
					param.parent === owner &&
					!param.initializer &&
					fixedBinding(this.checker, binding.name, call)
				);
			}
			if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)
				return data(expr.left) && data(expr.right);
			return (
				ts.isStringLiteralLike(expr) ||
				ts.isNumericLiteral(expr) ||
				expr.kind === ts.SyntaxKind.NullKeyword ||
				expr.kind === ts.SyntaxKind.TrueKeyword ||
				expr.kind === ts.SyntaxKind.FalseKeyword ||
				this.platformScalar(expr)
			);
		};
		const body = call.arguments[0].body;
		if (ts.isBlock(body) || !ts.isObjectLiteralExpression(skipWrappers(body)) || !data(body))
			return;
		const effectCallback = (call: ts.Node) => {
			if (
				!ts.isCallExpression(call) ||
				call.questionDotToken ||
				call.arguments.length !== 2 ||
				!ts.isArrayLiteralExpression(call.arguments[1])
			)
				return;
			const [callback] = call.arguments;
			const hook = this.callee(call.expression);
			if (
				hook?.module !== 'react' ||
				hook.name !== 'useEffect' ||
				!ts.isArrowFunction(callback) ||
				!ts.isBlock(callback.body) ||
				callback.parameters.length ||
				callback.modifiers?.length ||
				ts.findAncestor(call, ts.isFunctionLike) !== owner
			)
				return;
			// A capture must not displace a directive prologue.
			const first = callback.body.statements[0];
			if (first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression)) return;
			return callback;
		};
		const callbacks = new Set<ts.ArrowFunction>();
		const deps: ts.Identifier[] = [];
		for (const ref of this.localUses(name)) {
			const list = ref.parent;
			if (
				ts.isArrayLiteralExpression(list) &&
				ts.isCallExpression(list.parent) &&
				list.parent.arguments[1] === list &&
				effectCallback(list.parent)
			) {
				deps.push(ref);
				continue;
			}
			const arrow = ts.findAncestor(
				ref,
				(n): n is ts.ArrowFunction =>
					ts.isArrowFunction(n) && ref.pos >= n.body.pos && effectCallback(n.parent) === n,
			);
			if (!arrow) return;
			callbacks.add(arrow);
		}
		if (!callbacks.size || !this.elementsOnlyInReturn(owner)) return;
		let cell = name.text + 'Ref';
		while (this.declared.has(cell) || this.readsGlobal(cell)) cell += '_';
		this.declared.add(cell);
		const edits = (this.effectEdits ??= new Map());
		const joined = decl.name.getStart(this.sf) === decl.parent.getStart(this.sf) + 'const'.length;
		edits.set(decl.name, joined ? ' ' + cell : cell);
		edits.set(call, this.require('octane', 'useLazyRef', false));
		for (const dep of deps) edits.set(dep, cell);
		for (const cb of callbacks) {
			const captures = (this.snapshotCaptures ??= new Map());
			const prev = captures.get(cb) ?? [];
			prev.push(`const ${name.text} = ${cell}.current;`);
			captures.set(cb, prev);
		}
	}

	private references?: ReturnType<typeof localUses>;
	private get localUses() {
		return (this.references ??= localUses(this.sf, this.checker));
	}

	private cssClassBindings?: Set<ts.Node>;
	private findCssClassBindings() {
		const files = new Map<ts.Node, string>();
		const mutable = new Set<string>();
		for (const [decl, binding] of this.imports) {
			if (binding.typeOnly) continue;
			const file = this.options.cssModuleFile?.(binding.module);
			if (!file) continue;
			files.set(decl, file);
			if (
				binding.imported !== 'default' ||
				!(ts.isImportClause(decl) || ts.isImportSpecifier(decl)) ||
				!decl.name ||
				ts.findAncestor(decl, ts.isImportDeclaration)?.attributes ||
				(this.resolve(binding.module) ?? binding.module) !== binding.module ||
				!renderUses(this.localUses(decl.name)).every(readsCssToken)
			)
				mutable.add(file);
		}
		const safe = new Set<ts.Node>();
		for (const [decl, file] of files) if (!mutable.has(file)) safe.add(decl);
		return safe;
	}

	private svgCssClass(expr: ts.PropertyAccessExpression) {
		if (expr.questionDotToken || !ts.isIdentifier(expr.expression)) return false;
		const decl = this.declarationOf(expr.expression);
		if (!decl || !this.imports.get(decl)?.module.endsWith('.module.css')) return false;
		this.cssClassBindings ??= this.findCssClassBindings();
		return this.cssClassBindings.has(decl);
	}

	private fixedSvgParameters?: Map<ts.Symbol, boolean>;
	private svgClassString(name: ts.Identifier) {
		const declaration = this.declarationOf(name);
		if (declaration && ts.isVariableDeclaration(declaration))
			return (
				!!declaration.initializer && ts.isStringLiteralLike(skipWrappers(declaration.initializer))
			);
		if (
			!declaration ||
			!(ts.isParameter(declaration) || ts.isBindingElement(declaration)) ||
			declaration.initializer
		)
			return false;
		const parameter = ts.isParameter(declaration) ? declaration : declaration.parent.parent;
		return (
			ts.isParameter(parameter) &&
			!!parameter.type &&
			!parameter.initializer &&
			textKind(this.typeOf(declaration.name)) === 1
		);
	}

	private svgClassName(expr: ts.Expression) {
		if (ts.isIdentifier(expr)) return true;
		if (ts.isPropertyAccessExpression(expr)) return this.svgCssClass(expr);
		if (ts.isConditionalExpression(expr))
			return (
				ts.isStringLiteralLike(skipWrappers(expr.whenTrue)) &&
				ts.isStringLiteralLike(skipWrappers(expr.whenFalse)) &&
				svgClassToken(
					expr,
					(name) =>
						fixedBinding(this.checker, name, expr, (this.fixedSvgParameters ??= new Map())) &&
						initializedBefore(this.checker, name, expr),
				)
			);
		if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) return false;
		const declaration = this.declarationOf(expr.expression);
		const binding = declaration && this.imports.get(declaration);
		return (
			binding?.module === 'clsx' &&
			!binding.typeOnly &&
			(binding.imported === 'default' || binding.imported === 'clsx') &&
			!ts.findAncestor(declaration!, ts.isImportDeclaration)?.attributes &&
			(this.resolve('clsx') ?? 'clsx') === 'clsx' &&
			this.options.installedClsx === true &&
			(expr.arguments.every((arg) =>
				svgClassToken(
					arg,
					(name, truthTest) =>
						(truthTest || this.svgClassString(name)) &&
						fixedBinding(this.checker, name, expr, (this.fixedSvgParameters ??= new Map())) &&
						initializedBefore(this.checker, name, expr),
				),
			) ||
				expr.arguments.every((arg) => {
					const token = skipWrappers(arg);
					return (
						ts.isStringLiteralLike(token) ||
						(ts.isPropertyAccessExpression(token) && this.svgCssClass(token))
					);
				}))
		);
	}

	private svgInlineTransform(value: ts.JsxAttributeValue | undefined) {
		if (!value || !ts.isJsxExpression(value) || value.dotDotDotToken || !value.expression)
			return false;
		const object = skipWrappers(value.expression);
		if (!ts.isObjectLiteralExpression(object) || object.properties.length !== 1) return false;
		const [field] = object.properties;
		if (
			!ts.isPropertyAssignment(field) ||
			!ts.isIdentifier(field.name) ||
			field.name.text !== 'transform'
		)
			return false;
		const text = skipWrappers(field.initializer);
		// Keep exactly one declaration, with no renderer-specific priority handling.
		if (ts.isStringLiteralLike(text)) return text.text.trim() !== '' && !/[!;]/.test(text.text);
		if (!ts.isTemplateExpression(text) || /[!;]/.test(text.head.text)) return false;
		return text.templateSpans.every(({ expression, literal }) => {
			if (/[!;]/.test(literal.text)) return false;
			const part = skipWrappers(expression);
			if (isNumericConstant(part)) return true;
			if (!ts.isConditionalExpression(part)) return false;
			const test = skipWrappers(part.condition);
			return (
				ts.isIdentifier(test) &&
				fixedBinding(this.checker, test, part, (this.fixedSvgParameters ??= new Map())) &&
				initializedBefore(this.checker, test, part) &&
				isNumericConstant(part.whenTrue) &&
				isNumericConstant(part.whenFalse)
			);
		});
	}

	private svgRead?: ReturnType<typeof svgLocalReads>;
	private nativeSvgProps?: ReturnType<typeof forwardedProps>;
	private provenSvgOwners?: Set<ts.Node>;
	private provenOutputOwners?: Set<ts.Node>;
	/** A direct component-value entry into one of the installed native server renderers. */
	private nativeSvgServerEntry(ref: ts.Identifier) {
		let argument: ts.Expression = ref;
		while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
		const call = argument.parent;
		if (
			!ts.isCallExpression(call) ||
			call.arguments[0] !== argument ||
			call.arguments.length > 3 ||
			ts.isOptionalChain(call) ||
			call.arguments.some(ts.isSpreadElement)
		)
			return false;
		const entry = this.directImportedValue(skipParens(call.expression))?.entry;
		return (
			entry?.module === 'octane/server' &&
			(entry.imported === 'renderToString' || entry.imported === 'renderToStaticMarkup') &&
			this.options.originalSvgServer === true
		);
	}

	private nativeOutput(
		value: ts.Node,
		uses: ReturnType<typeof localUses>,
		unproven?: (tag: ts.Identifier, prop: string) => void,
	): boolean {
		const typeOf = (node: ts.Node) => this.typeOf(node);
		const destination = {
			typeOf,
			text: (node: ts.Node) => textKind(typeOf(node)) !== 0,
			imported: this.options.forwardedRender,
		};
		this.nativeSvgProps ??= forwardedProps(this.sf, this.checker, destination, uses);
		const slot = (tag: ts.Identifier, prop: string) => {
			const known = this.nativeSvgProps!(this.checker.getSymbolAtLocation(tag), prop);
			if (!known) unproven?.(tag, prop);
			return known;
		};
		const first = nativeOutputOwner(value, slot, destination);
		if (!first) return false;
		const pending = [first];
		const proven = unproven
			? (this.provenSvgOwners ??= new Set())
			: (this.provenOutputOwners ??= new Set());
		const seen = new Set<ts.Node>();
		let reachesRenderer = false;
		// A local function can hand its return value to another renderer. Follow every
		// use of its binding, including uses of a component that also has an export.
		while (pending.length) {
			const fn = pending.pop()!;
			if (
				!this.isComponent(fn) ||
				fn.asteriskToken ||
				fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
				(ts.isFunctionExpression(fn) && fn.name)
			)
				return false;
			if (proven.has(fn)) {
				reachesRenderer = true;
				continue;
			}
			if (seen.has(fn)) continue;
			seen.add(fn);
			const parent = fn.parent;
			if (ts.isExportAssignment(parent) && parent.parent === this.sf) {
				reachesRenderer = true;
				continue;
			}
			const variable =
				ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent : null;
			const statement = variable ? variable.parent.parent : fn;
			if (
				statement.parent !== this.sf ||
				!(ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement))
			)
				return false;
			const name = variable ? variable.name : fn.name;
			const refs = name && ts.isIdentifier(name) ? renderUses(uses(name)) : [];
			const directExport = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
			if (!refs.length && !directExport) return false;
			if (directExport) reachesRenderer = true;
			for (const ref of refs) {
				const tag = ref.parent;
				if (ts.isExportSpecifier(tag) || ts.isExportAssignment(tag)) {
					reachesRenderer = true;
					continue;
				}
				if (
					!(
						ts.isJsxSelfClosingElement(tag) ||
						ts.isJsxOpeningElement(tag) ||
						ts.isJsxClosingElement(tag)
					) ||
					tag.tagName !== ref
				) {
					if (!unproven || !this.nativeSvgServerEntry(ref)) return false;
					reachesRenderer = true;
					continue;
				}
				const owner = nativeOutputOwner(
					ts.isJsxSelfClosingElement(tag) ? tag : tag.parent,
					slot,
					destination,
				);
				if (!owner) return false;
				pending.push(owner);
			}
		}
		if (reachesRenderer) proven.add(first);
		return reachesRenderer;
	}

	/** Keep the imported React component as the type of the element the service receives. */
	storeReactDescriptor(element: ts.JsxSelfClosingElement) {
		const tag = element.tagName;
		if (
			!ts.isIdentifier(tag) ||
			!/^[A-Z]/.test(tag.text) ||
			/@jsx(?:ImportSource|Runtime|Frag)?\b/i.test(this.source)
		)
			return null;
		const item = this.checker.getSymbolAtLocation(tag)?.declarations?.[0];
		const binding = this.importOf(tag);
		if (
			!item ||
			!ts.isImportSpecifier(item) ||
			!binding ||
			binding.typeOnly ||
			binding.imported === 'default' ||
			item.parent.parent.parent.attributes ||
			!this.options.reactStoreComponent?.(binding.module) ||
			this.resolve(binding.module) !== null
		)
			return null;
		// The inserted names must be free both at module scope and at each call site.
		if (!this.storeSourceNames) {
			const names = new Set<string>();
			const visit = (node: ts.Node) => {
				if (ts.isIdentifier(node)) names.add(node.text);
				ts.forEachChild(node, visit);
			};
			visit(this.sf);
			this.storeSourceNames = names;
		}
		if (
			this.storeSourceNames.has('jsx') ||
			(this.nativeIntl.has(item) && this.storeSourceNames.has('OriginalReact' + tag.text))
		)
			return null;
		const props = staticReactProps(element);
		return props === null ? null : { item, props };
	}

	/**
	 * Whether a React component's element can be the root of a `ReactCompat`
	 * island: its children are text or a single primitive literal, and no prop
	 * holds an element here, through a local value, or by its type.
	 */
	hostsInReact(element: ts.JsxElement | ts.JsxSelfClosingElement) {
		// By type: a cast to `any` or `ReactNode` proves nothing.
		const text = (child: ts.JsxChild) =>
			ts.isJsxText(child) ||
			(ts.isJsxExpression(child) &&
				(!child.expression || textKind(this.typeOf(child.expression)) !== 0));
		if (ts.isJsxElement(element) && !element.children.every(text)) {
			// Mixed text and expression children can be normalized differently by JSX emitters.
			const [child, extra] = withoutJsxIndentation(element.children).filter(
				(node) => !ts.isJsxExpression(node) || node.expression,
			);
			if (
				extra ||
				!child ||
				!ts.isJsxExpression(child) ||
				!child.expression ||
				child.dotDotDotToken
			)
				return false;
			const kind = skipWrappers(child.expression).kind;
			if (
				kind !== ts.SyntaxKind.TrueKeyword &&
				kind !== ts.SyntaxKind.FalseKeyword &&
				kind !== ts.SyntaxKind.NullKeyword
			)
				return false;
		}
		const attributes = ts.isJsxElement(element)
			? element.openingElement.attributes
			: element.attributes;
		const renderers = new Map<ts.Node, string>();
		const blocked = walkLocalValues(attributes, this.checker, (node, visit) => {
			if (
				this.options.reactCompat &&
				ts.isJsxAttribute(node) &&
				node.parent === attributes &&
				node.initializer &&
				ts.isJsxExpression(node.initializer) &&
				node.initializer.expression &&
				ts.isObjectLiteralExpression(node.initializer.expression)
			) {
				const fields = node.initializer.expression.properties;
				const wrappers = fields.map(reactRenderer);
				if (wrappers.some(Boolean)) {
					if (this.readsGlobal('jsx') || this.readsGlobal('OctaneJsx')) return true;
					const hasValue = wrappers.some((wrapper) => wrapper?.value);
					// An island can defer the whole props expression, including
					// reads next to the React value.
					if (hasValue) {
						if (
							!this.options.reactIntlAdapter ||
							!ts.isJsxSelfClosingElement(element) ||
							!ts.isIdentifier(element.tagName) ||
							this.authoredIsland(element) ||
							/@jsx(?:ImportSource|Runtime|Frag)?\b/i.test(this.source) ||
							attributes.properties.some((attr) => attr !== node && !literalJsxAttribute(attr))
						)
							return true;
						const declaration = this.declarationOf(element.tagName);
						const binding = declaration && this.imports.get(declaration);
						if (
							!declaration ||
							!ts.isImportSpecifier(declaration) ||
							declaration.parent.parent.parent.attributes ||
							binding?.module !== 'react-intl' ||
							binding.imported !== 'FormattedMessage' ||
							!this.options.reactStoreComponent?.(binding.module)
						)
							return true;
					}
					return fields.some((field, index) => {
						const wrapper = wrappers[index];
						if (!wrapper) {
							const value =
								ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name)
									? field.initializer
									: ts.isShorthandPropertyAssignment(field)
										? field.name
										: undefined;
							if (!value) return true;
							const literal = skipParens(value);
							const primitive =
								literal.kind === ts.SyntaxKind.TrueKeyword ||
								literal.kind === ts.SyntaxKind.FalseKeyword ||
								literal.kind === ts.SyntaxKind.NullKeyword ||
								(ts.isIdentifier(literal) &&
									literal.text === 'undefined' &&
									!this.declarationOf(literal)) ||
								(hasValue
									? ts.isStringLiteralLike(literal) ||
										ts.isNumericLiteral(literal) ||
										ts.isBigIntLiteral(literal)
									: textKind(this.typeOf(value)) !== 0);
							return !primitive || visit(field);
						}
						if (
							['jsx', 'OctaneJsx'].some((name) =>
								this.checker.resolveName(name, wrapper.body, ts.SymbolFlags.Value, false),
							)
						)
							return true;
						renderers.set(wrapper.body, wrapper.args);
						return false;
					});
				}
			}
			if (isJsx(node)) return !this.reactRendererBodies.has(node);
			if (ts.isIdentifier(node)) {
				const project = this.projectType(node);
				const type = (project?.checker ?? this.checker).typeToString(
					project?.type ?? this.checker.getTypeAtLocation(node),
					undefined,
					ts.TypeFormatFlags.NoTruncation,
				);
				if (/\b(?:React(?:Node|Element)|JSX\.Element)\b/.test(type)) return true;
			}
			return undefined;
		});
		if (blocked) return false;
		for (const [body, args] of renderers) this.reactRendererBodies.set(body, args);
		return true;
	}

	reactCompatTag(tag: ts.JsxTagNameExpression) {
		const entry = this.importOf(ts.isPropertyAccessExpression(tag) ? tag.expression : tag);
		if (!entry) return false;
		const name = ts.isPropertyAccessExpression(tag)
			? entry.namespace
				? tag.name.text
				: ''
			: entry.imported;
		return nativeReactCompat(entry.module, name);
	}

	authoredIsland(element: ts.JsxElement | ts.JsxSelfClosingElement) {
		if (!this.hasReactBridge) return undefined;
		return ts.findAncestor(
			element.parent,
			(n): n is ts.JsxElement | ts.JsxSelfClosingElement =>
				(ts.isJsxElement(n) && this.reactCompatTag(n.openingElement.tagName)) ||
				(ts.isJsxSelfClosingElement(n) && this.reactCompatTag(n.tagName)),
		);
	}

	/** The bridge accepts one component descriptor and snapshots its props shallowly. */
	islandRoot(
		owner: ts.JsxElement | ts.JsxSelfClosingElement,
		element: ts.JsxElement | ts.JsxSelfClosingElement,
	) {
		if (!ts.isJsxElement(owner)) return false;
		const children = contentOf(owner).filter(
			(child) => !ts.isJsxExpression(child) || child.expression !== undefined,
		);
		if (children.length !== 1) return false;
		const tagName = (ts.isJsxElement(element) ? element.openingElement : element).tagName.getText(
			this.sf,
		);
		let selected = false;
		function component(node: ts.Node): boolean {
			if (ts.isJsxExpression(node)) return !!node.expression && component(node.expression);
			if (isWrapper(node)) return component(node.expression);
			if (ts.isConditionalExpression(node))
				return component(node.whenTrue) && component(node.whenFalse);
			const tag = ts.isJsxElement(node)
				? node.openingElement.tagName
				: ts.isJsxSelfClosingElement(node)
					? node.tagName
					: undefined;
			if (!tag || tag.getText() !== tagName) return false;
			if (node === element) selected = true;
			return true;
		}
		return component(children[0]) && selected;
	}

	/**
	 * Whether a callee reads its argument as an element: `cloneElement`,
	 * `isValidElement`, or a `Children` method.
	 */
	readsElement(callee: ts.Expression) {
		const name = this.calleeName(callee);
		if (name === 'cloneElement' || name === 'isValidElement') return true;
		return (
			ts.isPropertyAccessExpression(callee) && this.calleeName(callee.expression) === 'Children'
		);
	}

	/**
	 * Whether this reference to `children` reads its value: its type, whether
	 * it is set, its text or its members. React passes what the caller wrote, so
	 * `{show && <i />}` arrives as `false`; a render body is always set and
	 * is not a string. Rendering it, passing it on, or selecting it as the
	 * result of `&&`, `||`, `??` or `?:` does not read it, and neither does
	 * `typeof children === 'function'`, which the render-prop guard handles.
	 * A renamed binding, as in `{ children: title }`, counts too, including
	 * `typeof title === 'function'`, which that guard does not rewrite.
	 */
	readsChildrenValue(node: ts.Identifier | ts.PropertyAccessExpression) {
		const parent = node.parent;
		if (
			ts.isIdentifier(node) &&
			((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
				(ts.isPropertyAssignment(parent) && parent.name === node) ||
				ts.isBindingElement(parent) ||
				ts.isParameter(parent) ||
				ts.isJsxAttribute(parent) ||
				ts.isPropertySignature(parent))
		)
			return false;
		let operand: ts.Node = node;
		while (ts.isParenthesizedExpression(operand.parent)) operand = operand.parent;
		if (ts.isTypeOfExpression(operand.parent)) return !this.isRenderPropCheck(operand.parent);
		// Follow the value through `&&`, `||`, `??` and `?:` results: in
		// `a || children || fallback`, the outer `||` tests `children`.
		let top: ts.Node = node;
		for (;;) {
			const outer = top.parent;
			if (
				isWrapper(outer) ||
				(ts.isBinaryExpression(outer) &&
					isLogicalOperator(outer.operatorToken.kind) &&
					outer.right === top) ||
				(ts.isConditionalExpression(outer) && outer.condition !== top)
			)
				top = outer;
			else break;
		}
		const user = top.parent;
		if (ts.isTypeOfExpression(user) || ts.isPrefixUnaryExpression(user) || ts.isTemplateSpan(user))
			return true;
		if (ts.isBinaryExpression(user)) {
			const op = user.operatorToken.kind;
			if (isLogicalOperator(op)) return user.left === top;
			return (
				op !== ts.SyntaxKind.CommaToken &&
				!(op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)
			);
		}
		if (ts.isConditionalExpression(user)) return user.condition === top;
		if (ts.isPropertyAccessExpression(user) || ts.isElementAccessExpression(user))
			return user.expression === top;
		if (
			ts.isIfStatement(user) ||
			ts.isWhileStatement(user) ||
			ts.isDoStatement(user) ||
			ts.isSwitchStatement(user)
		)
			return user.expression === top;
		return ts.isForStatement(user) && user.condition === top;
	}

	/** `typeof children === 'function'` in the one form `rewriteRenderProp` guards. */
	isRenderPropCheck(check: ts.TypeOfExpression) {
		const operand = skipParens(check.expression);
		const compare = check.parent;
		return (
			(!ts.isIdentifier(operand) || operand.text === 'children') &&
			ts.isBinaryExpression(compare) &&
			compare.left === check &&
			(compare.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
				compare.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
			ts.isStringLiteral(compare.right) &&
			compare.right.text === 'function'
		);
	}

	/** The declaration holding a component, including memo/forwardRef wrappers. */
	componentHolder(component: ts.SignatureDeclaration) {
		let holder = component.parent;
		while (
			ts.isCallExpression(holder) &&
			/^(?:memo|forwardRef)$/.test(this.calleeName(holder.expression) ?? '')
		)
			holder = holder.parent;
		return holder;
	}

	/**
	 * A narrow React element slot cannot receive the block produced by a nested
	 * template call. Preserve the declared contract and explain the two choices.
	 */
	checkElementChildren(fn: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) {
		const props = fn.parameters[0]?.type;
		if (!props) return;
		const declaration = this.checker
			.getTypeFromTypeNode(props)
			.getProperty('children')?.valueDeclaration;
		if (!declaration || !ts.isPropertySignature(declaration) || !declaration.type) return;
		if (!this.elementSlotType(declaration.type)) return;
		const holder = this.componentHolder(fn);
		if (
			(ts.isVariableDeclaration(holder) && this.descriptorComponents.has(holder)) ||
			(ts.isFunctionDeclaration(fn) && this.descriptorComponents.has(fn)) ||
			(ts.isCallExpression(holder) && this.calleeName(holder.expression) === 'descriptorChildren')
		)
			return;
		if (
			ts.isFunctionDeclaration(fn) &&
			fn.name &&
			fn.parent === this.sf &&
			this.acceptsSingleElement(declaration.type)
		) {
			const flags = ts.getCombinedModifierFlags(fn);
			const declarations = this.checker.getSymbolAtLocation(fn.name)?.declarations;
			// TypeScript records a property written on the function as an additional
			// declaration. Ordinary displayName assignments still have one function body.
			if (
				declarations?.includes(fn) &&
				declarations.every(
					(item) =>
						item === fn ||
						(!(flags & ts.ModifierFlags.Export) &&
							ts.isIdentifier(item) &&
							this.isOrdinaryElementMetadata(item, fn)),
				)
			)
				this.elementChildren.push({
					start: fn.getStart(this.sf),
					exported:
						flags & ts.ModifierFlags.Export
							? flags & ts.ModifierFlags.Default
								? 'default'
								: fn.name.text
							: undefined,
				});
		}
		this.note(
			RULE.elementChildren,
			'warning',
			fn,
			'Nested TSRX children arrive as a render block. Pass element values explicitly with `children={...}` to keep this slot’s element type. If it only renders content and should accept nested templates, include `ChildrenBlock` from `octane/tsrx-boundary` in the children type.',
		);
	}

	private isOrdinaryElementMetadata(ref: ts.Identifier, fn: ts.FunctionDeclaration) {
		return (
			literalDisplayNameAssignment(ref, fn) &&
			(this.ordinaryElementMetadata ??= !hasPrototypeAccess(this.sf))
		);
	}

	// The caller already established that this is an element-only slot. Array-only
	// and parameterized element types still need the author's review.
	acceptsSingleElement(type: ts.TypeNode): boolean {
		if (ts.isParenthesizedTypeNode(type)) return this.acceptsSingleElement(type.type);
		if (ts.isUnionTypeNode(type)) return type.types.some((t) => this.acceptsSingleElement(t));
		return ts.isTypeReferenceNode(type) && !type.typeArguments?.length;
	}

	elementSlotType(type: ts.TypeNode): boolean {
		if (
			ts.isParenthesizedTypeNode(type) ||
			(ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
		)
			return this.elementSlotType(type.type);
		if (ts.isArrayTypeNode(type)) return this.elementSlotType(type.elementType);
		if (ts.isUnionTypeNode(type)) {
			const values = type.types.filter(
				(t) =>
					t.kind !== ts.SyntaxKind.UndefinedKeyword &&
					!(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
			);
			return values.length > 0 && values.every((t) => this.elementSlotType(t));
		}
		if (!ts.isTypeReferenceNode(type)) return false;
		const name = type.typeName;
		if (ts.isIdentifier(name)) {
			const imported = this.importOf(name);
			return imported?.module === 'react' && imported.imported === 'ReactElement';
		}
		if (name.right.text === 'ReactElement') return this.isReactNamespace(name.left);
		if (name.right.text !== 'Element') return false;
		if (ts.isQualifiedName(name.left))
			return name.left.right.text === 'JSX' && this.isReactNamespace(name.left.left);
		const imported = this.importOf(name.left);
		return imported
			? imported.module === 'react' && imported.imported === 'JSX'
			: this.isGlobalNamespace(name.left, 'JSX');
	}

	/**
	 * React passes a component its JSX children as elements, which
	 * `render={children}` and `cloneElement(children)` rely on. Octane passes a
	 * compiled render body unless the component is marked `descriptorChildren`,
	 * so mark the component whose own `children` this reads.
	 */
	planDescriptorChildren(expression: ts.Expression) {
		const value = skipWrappers(expression);
		const component = this.childrenOwner(value);
		if (!component) return;
		const holder = this.componentHolder(component);
		if (ts.isCallExpression(holder) && this.calleeName(holder.expression) === 'descriptorChildren')
			return;
		// The compiler reads the marker from module-level `const` bindings only.
		if (
			ts.isVariableDeclaration(holder) &&
			ts.isIdentifier(holder.name) &&
			ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const &&
			holder.parent.parent.parent === this.sf
		) {
			this.descriptorComponents.add(holder);
		} else if (
			ts.isFunctionDeclaration(component) &&
			component.parent === this.sf &&
			component.name &&
			!component.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) &&
			// Overload signatures would stay `function` declarations.
			this.checker.getSymbolAtLocation(component.name)?.declarations?.length === 1 &&
			this.declaredBeforeUse(component)
		) {
			this.descriptorComponents.add(component);
		} else {
			this.note(
				RULE.descriptorChildren,
				'warning',
				expression,
				'This reads `children` as an element, which Octane passes as a compiled render body; mark the component with `descriptorChildren` so callers pass element descriptors.',
			);
		}
	}

	/**
	 * The component whose own `children` prop `node` is: `children` from its
	 * props pattern, or `props.children`.
	 */
	childrenOwner(node: ts.Expression): ts.SignatureDeclaration | null {
		let props: ts.Node | null = null;
		if (ts.isPropertyAccessExpression(node) && node.name.text === 'children') {
			props = ts.isIdentifier(node.expression) ? this.declarationOf(node.expression) : null;
		} else if (ts.isIdentifier(node)) {
			const declaration = this.declarationOf(node);
			if (
				declaration &&
				ts.isBindingElement(declaration) &&
				(declaration.propertyName ?? declaration.name).getText(this.sf) === 'children'
			) {
				props = declaration.parent.parent;
			}
		}
		if (!props || !ts.isParameter(props)) return null;
		const component = props.parent;
		return component.parameters[0] === props && isFunctionLike(component) ? component : null;
	}

	/**
	 * Whether no code that runs while the module loads can reach `fn` before
	 * its declaration, so it can become a `const`, which is not hoisted. Any
	 * function there may run (an IIFE, a callback, a method an imported call
	 * invokes) except one it only defines: a declaration or a variable's value.
	 * Those run only when called or passed on, which counts as reaching `fn`
	 * for any binding the module declares.
	 */
	declaredBeforeUse(fn: ts.FunctionDeclaration) {
		let safe = true;
		const visit = (node: ts.Node) => {
			if (!safe) return;
			if (isFunctionLike(node) && this.onlyDefines(node)) return;
			if (ts.isIdentifier(node) && node !== fn.name) {
				const declaration = this.declarationOf(node);
				const call = node.parent;
				const handed =
					(ts.isCallExpression(call) || ts.isNewExpression(call)) &&
					(call.expression === node || call.arguments?.includes(node));
				if (
					declaration === fn ||
					(handed && declaration?.getSourceFile() === this.sf && !this.importOf(node))
				) {
					safe = false;
				}
			}
			ts.forEachChild(node, visit);
		};
		for (const statement of this.sf.statements) {
			if (statement === fn) break;
			visit(statement);
		}
		return safe;
	}

	/**
	 * Whether a function is only defined where it stands: a declaration, or a
	 * variable's value, also through `memo` or `forwardRef`, which do not call it.
	 */
	onlyDefines(fn: ts.Node) {
		if (ts.isFunctionDeclaration(fn)) return true;
		let parent = fn.parent;
		while (
			ts.isParenthesizedExpression(parent) ||
			(ts.isCallExpression(parent) &&
				/^(?:memo|forwardRef)$/.test(this.calleeName(parent.expression) ?? ''))
		) {
			parent = parent.parent;
		}
		return ts.isVariableDeclaration(parent);
	}

	/**
	 * Whether an `onChange` a spread passes this element fires per edit in
	 * React: a text field with no `onChange` or `onInput` of its own.
	 */
	takesChange(element: ts.JsxOpeningLikeElement) {
		if (
			!/^(?:input|textarea)$/.test(element.tagName.getText(this.sf)) &&
			!this.isTextFieldComponent(element)
		)
			return false;
		if (attributeOf(element, 'onChange') || attributeOf(element, 'onInput')) return false;
		const type = attributeOf(element, 'type')?.initializer;
		return !type || !ts.isStringLiteral(type) || TEXT_INPUT_TYPES.has(type.text);
	}

	/**
	 * A text field that spreads a component's rest props passes on any
	 * `onChange` in them, which React fires per edit and Octane on commit. Take
	 * it out of the rest and pass it as `onInput`, before the spread, so a
	 * caller's own `onInput` still wins. Only when the rest is read nowhere
	 * else, since those reads would lose it.
	 */
	planRestChange(field: ts.JsxOpeningLikeElement) {
		for (const spread of field.attributes.properties) {
			if (!ts.isJsxSpreadAttribute(spread)) continue;
			// Props whose type has no `onChange` have none to pass on.
			const type = this.projectType(spread.expression)?.type;
			if (type && !(type.flags & ts.TypeFlags.Any) && !type.getProperty('onChange')) continue;
			const expression = skipWrappers(spread.expression);
			let rest = ts.isIdentifier(expression) ? asRest(this.declarationOf(expression)) : null;
			// `const { style, ...native } = props` hands on what `props` holds:
			// follow it to where the component receives `onChange`, so every field
			// spread from it gets it.
			while (rest && !this.namesChange(rest.parent)) {
				const source = this.restSource(rest);
				if (!source) break;
				rest = source;
			}
			// A pattern that names `onChange` leaves none in the rest.
			if (rest && this.namesChange(rest.parent)) continue;
			if (
				rest &&
				!this.checker.resolveName('onChange', spread, ts.SymbolFlags.Value, false) &&
				this.onlySpreadOntoFields(rest)
			) {
				this.restChange.add(rest);
				this.changeSpreads.add(spread);
			} else {
				this.note(
					RULE.nativeChange,
					'warning',
					spread,
					`An \`onChange\` in this spread fires on commit (blur) in Octane, not per edit; pass it to the \`<${field.tagName.getText(this.sf)}>\` as \`onInput\`.`,
				);
			}
		}
	}

	/**
	 * Whether no read of a rest binding but its spreads onto text fields can
	 * see an `onChange` in it: other reads name another member (`props.type`).
	 */
	onlySpreadOntoFields(rest: ts.BindingElement) {
		let only = true;
		const visit = (node: ts.Node) => {
			if (!only) return;
			if (ts.isIdentifier(node) && node !== rest.name && this.declarationOf(node) === rest) {
				let read: ts.Node = node;
				while (isWrapper(read.parent)) read = read.parent;
				const parent = read.parent;
				if (ts.isJsxSpreadAttribute(parent)) {
					only = this.takesChange(parent.parent.parent);
				} else if (
					ts.isVariableDeclaration(parent) &&
					parent.initializer === read &&
					ts.isObjectBindingPattern(parent.name)
				) {
					// A destructuring hands `onChange` on to its own rest, if it has one.
					const inner = asRest(parent.name.elements.find((e) => e.dotDotDotToken) ?? null);
					only = !this.namesChange(parent.name) && (!inner || this.onlySpreadOntoFields(inner));
				} else {
					only =
						ts.isPropertyAccessExpression(parent) &&
						parent.expression === read &&
						parent.name.text !== 'onChange';
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(ts.findAncestor(rest, ts.isFunctionLike) ?? this.sf);
		return only;
	}

	/**
	 * The rest binding a destructuring into `rest`'s pattern reads, or null:
	 * `props` for `native` in `const { style, ...native } = props`.
	 */
	restSource(rest: ts.BindingElement) {
		const declaration = rest.parent.parent;
		if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return null;
		const source = skipWrappers(declaration.initializer);
		return ts.isIdentifier(source) ? asRest(this.declarationOf(source)) : null;
	}

	/**
	 * Whether a destructuring takes `onChange` out by name.
	 */
	namesChange(pattern: ts.ObjectBindingPattern | ts.ArrayBindingPattern) {
		return pattern.elements.some(
			(e) => ts.isBindingElement(e) && (e.propertyName ?? e.name).getText(this.sf) === 'onChange',
		);
	}

	/**
	 * Whether `element` is a library component that renders a text `<input>`,
	 * such as Base UI's `Input`, imported by name or through a namespace.
	 */
	isTextFieldComponent(element: ts.JsxOpeningLikeElement) {
		const entry = this.tagImport(element);
		if (!entry) return false;
		const [, ...members] = element.tagName.getText(this.sf).split('.');
		const name = (entry.namespace ? members : [entry.imported, ...members]).join('.');
		return TEXT_FIELD_COMPONENTS[entry.module]?.includes(name) ?? false;
	}

	/** The import a tag's root name refers to: `Menu` in `<Menu.Trigger>`. */
	tagImport(element: ts.JsxOpeningLikeElement) {
		let root: ts.Node = element.tagName;
		while (ts.isPropertyAccessExpression(root)) root = root.expression;
		return this.importOf(root);
	}

	/**
	 * Octane's Base UI takes only a function as `render`. Each element passed
	 * as a Base UI component's `render`, or as `useRender`'s, becomes one that
	 * spreads the props Base UI passes under the element's own, as the element
	 * form's `mergeProps(props, element.props)` did: the element's props win,
	 * and a handler, `className`, or `style` still merges with Base UI's
	 * through `mergeProps`. An element with its own `ref`, and a value the
	 * codemod cannot see, are reported instead.
	 */
	private planRender(value: ts.Expression) {
		const elements: ts.JsxOpeningLikeElement[] = [];
		const visit = (node: ts.Expression) => {
			node = skipParens(node);
			if (ts.isConditionalExpression(node)) {
				visit(node.whenTrue);
				visit(node.whenFalse);
			} else if (ts.isJsxElement(node)) elements.push(node.openingElement);
			else if (ts.isJsxSelfClosingElement(node)) elements.push(node);
			else if (!isNullish(node)) {
				const type = this.typeOf(node);
				const parts = type.isUnion() ? type.types : [type];
				const nullish = ts.TypeFlags.Undefined | ts.TypeFlags.Null;
				if (!parts.every((part) => part.getCallSignatures().length > 0 || part.flags & nullish))
					this.note(
						RULE.baseUiRender,
						'warning',
						node,
						"Octane's Base UI `render` takes only a function. If this value can be an element, pass a function that spreads the props it receives instead, such as `(props) => <Button {...props} />`.",
					);
			}
		};
		visit(value);
		const blocked = elements.filter((element) => {
			const message = attributeOf(element, 'ref')
				? "Octane's Base UI `render` takes only a function, and this element's own `ref` cannot move into one: a `ref={[props.ref, ref]}` array there is new on every render, so both refs detach and reattach each time. Pass the ref to the Base UI component's `ref` instead, or merge it in the rendered component with `useMergedRefs` from `@octanejs/base-ui-utils/useMergedRefs`. See `@octanejs/base-ui`'s MIGRATION.md."
				: mergesProps(element) &&
					  !element.attributes.properties.every(
							(a) => ts.isJsxSpreadAttribute(a) || hasPropEntry(a),
					  )
					? "Octane's Base UI `render` takes only a function, and an attribute of this element has no object spelling for `mergeProps`. Rewrite it by hand as `(props) => <X {...mergeProps(props, { … })} />`. See `@octanejs/base-ui`'s MIGRATION.md."
					: null;
			if (message) this.note(RULE.baseUiRender, 'error', element, message);
			return message !== null;
		});
		if (blocked.length > 0) return;
		for (const element of elements) {
			// The element's own reads of an outer `props` keep their meaning.
			let param = 'props';
			const owner = ts.isJsxOpeningElement(element) ? element.parent : element;
			while (reads(owner, (name) => name.text === param && !isPropertyName(name)))
				param = param === 'props' ? 'renderProps' : param + '_';
			this.renderElements.set(element, param);
		}
	}

	/** The `render` option of a call to Base UI's `useRender`, by name or through a namespace. */
	private useRenderOption(call: ts.CallExpression) {
		const callee = call.expression;
		const entry = this.importOf(ts.isPropertyAccessExpression(callee) ? callee.expression : callee);
		const name = entry?.namespace
			? ts.isPropertyAccessExpression(callee) && callee.name.text
			: entry?.imported;
		const options = call.arguments[0] && skipWrappers(call.arguments[0]);
		if (
			!isBaseUi(entry) ||
			name !== 'useRender' ||
			!options ||
			!ts.isObjectLiteralExpression(options)
		)
			return null;
		// `render`, `'render'`, or `['render']`, but not a computed `[render]`.
		const render = options.properties.find((p) => {
			const key =
				p.name && ts.isComputedPropertyName(p.name) ? skipWrappers(p.name.expression) : p.name;
			return (
				!!key &&
				(ts.isStringLiteralLike(key) || (key === p.name && ts.isIdentifier(key))) &&
				key.text === 'render'
			);
		});
		if (render && ts.isPropertyAssignment(render)) return render.initializer;
		return render && ts.isShorthandPropertyAssignment(render) ? render.name : null;
	}

	/**
	 * A `render` element as a function of the props Base UI passes, and its
	 * opening tag, which spreads those props under its own: `<X {...props}
	 * a="1">`, or `<X {...mergeProps(props, { onClick })}>` where they merge.
	 */
	private renderFunction(
		node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxOpeningElement,
		ctx: Context,
	) {
		const element = ts.isJsxElement(node) ? node.openingElement : node;
		const param = this.renderElements.get(element);
		if (param === undefined) return null;
		if (!ts.isJsxOpeningElement(node) && node !== this.renderBody) {
			const outer = this.renderBody;
			this.renderBody = node;
			const fn = `(${param}) => ${this.emit(node, ctx)}`;
			this.renderBody = outer;
			return ts.isConditionalExpression(node.parent) ? `(${fn})` : fn;
		}
		if (ts.isJsxElement(node)) return null;
		this.count(RULE.baseUiRender);
		const { attributes } = element;
		const head = this.span(element, element.getStart(this.sf), attributes.pos, PLAIN);
		if (!mergesProps(element))
			return `${head} {...${param}}${this.span(element, attributes.pos, element.end, PLAIN)}`;
		let key = '';
		const entries: string[] = [];
		for (const property of attributes.properties) {
			if (this.removed.has(property)) continue;
			if (ts.isJsxSpreadAttribute(property)) {
				// A text field's rest gave up its `onChange`, which goes first as `onInput`.
				if (this.changeSpreads.has(property)) {
					this.count(RULE.nativeChange);
					entries.push('onInput: onChange');
				}
				entries.push('...' + this.emit(property.expression, PLAIN));
			} else if (property.name.getText(this.sf) === 'key') key = ' ' + this.emit(property, PLAIN);
			else entries.push(this.propEntry(property, this.changeName(property)));
		}
		// The module's own Base UI `mergeProps`, unless a closer binding shadows it here.
		const imported = [...this.imports].find(
			([declaration, entry]) =>
				entry.imported === 'mergeProps' &&
				isBaseUi(entry) &&
				this.checker
					.resolveName(entry.local, element, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false)
					?.declarations?.includes(declaration as ts.Declaration),
		);
		const merge =
			imported?.[1].local ?? this.require('@octanejs/base-ui/merge-props', 'mergeProps', false);
		return `${head}${key} {...${merge}(${param}, { ${entries.join(', ')} })}${this.source.slice(attributes.end, element.end)}`;
	}

	/**
	 * The declaration a name refers to.
	 */
	declarationOf(node: ts.Identifier): ts.Declaration | null {
		const parent = node.parent;
		const symbol =
			ts.isShorthandPropertyAssignment(parent) && parent.name === node
				? this.checker.getShorthandAssignmentValueSymbol(parent)
				: this.checker.getSymbolAtLocation(node);
		return symbol?.declarations?.[0] ?? null;
	}

	/**
	 * The initializer of the `const` a name refers to, or null.
	 */
	constValue(node: ts.Identifier): ts.Expression | null {
		const declaration = this.declarationOf(node);
		if (
			!declaration ||
			!ts.isVariableDeclaration(declaration) ||
			!declaration.initializer ||
			!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
		) {
			return null;
		}
		return declaration.initializer;
	}

	/**
	 * The import a name refers to, or null when it refers to anything else,
	 * such as a local that shadows the import.
	 */
	importOf(node: ts.Node): Import | null {
		if (!ts.isIdentifier(node)) return null;
		const declaration = this.declarationOf(node);
		return declaration ? (this.imports.get(declaration) ?? null) : null;
	}

	/**
	 * The React or Octane export a callee names, through a named import or a
	 * namespace.
	 */
	calleeName(node: ts.Node): string | null {
		return this.callee(node)?.name ?? null;
	}

	reactHook(node: ts.Expression) {
		const callee = this.callee(node);
		return callee?.module === 'react' ? callee.name : null;
	}

	callee(node: ts.Node): { name: string; module: string } | null {
		if (ts.isIdentifier(node)) {
			const entry = this.importOf(node);
			if (!entry || entry.namespace || entry.typeOnly || !isApiModule(entry.module)) return null;
			return { name: entry.imported, module: entry.module };
		}
		if (ts.isPropertyAccessExpression(node)) {
			const entry = this.importOf(node.expression);
			if (!entry?.namespace || !isApiModule(entry.module)) return null;
			return { name: node.name.text, module: entry.module };
		}
		if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
			const name = node.argumentExpression.text;
			if (this.canMigrateComputedReactCall(node, name)) return { name, module: 'react' };
		}
		return null;
	}

	private canMigrateComputedReactCall(node: ts.ElementAccessExpression, name: string) {
		const parent = node.parent;
		if (
			!isComputedReactHookOrRef(name) ||
			name === 'useFormState' ||
			name === 'useFormStatus' ||
			!ts.isCallExpression(parent) ||
			parent.expression !== node ||
			ts.isOptionalChain(parent) ||
			!ts.isIdentifier(node.expression)
		)
			return false;
		const declaration = this.declarationOf(node.expression);
		if (
			!declaration ||
			!ts.isNamespaceImport(declaration) ||
			this.imports.get(declaration)?.module !== 'react' ||
			declaration.parent.isTypeOnly ||
			declaration.parent.parent.attributes ||
			this.lostComments(node.getStart(this.sf), node.end, '').length
		)
			return false;
		return this.closedReactNamespace(declaration);
	}

	private reactNamespaceCalls?: boolean;
	private closedReactNamespace(declaration: ts.NamespaceImport) {
		// Bundlers can expose the mutable CommonJS object through a default import
		// or the namespace's default member. Require the namespace to stay local.
		return (this.reactNamespaceCalls ??=
			[...this.imports].every(
				([binding, item]) =>
					item.module !== 'react' ||
					item.typeOnly ||
					binding === declaration ||
					(!item.namespace && item.imported !== 'default'),
			) &&
			!(/eval|\\u/.test(this.source) && hasEval(this.sf)) &&
			this.namespaceMemberCalls(declaration));
	}

	private namespaceMemberCalls(declaration: ts.NamespaceImport) {
		return this.localUses(declaration.name).every((ref) => {
			if (inTypeNode(ref)) return true;
			const member = ref.parent;
			return (
				(ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) &&
				member.expression === ref &&
				ts.isCallExpression(member.parent) &&
				member.parent.expression === member &&
				(ts.isPropertyAccessExpression(member)
					? member.name.text !== 'default'
					: ts.isStringLiteralLike(member.argumentExpression) &&
						member.argumentExpression.text !== 'default')
			);
		});
	}

	line(node: ts.Node) {
		return this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1;
	}

	note(rule: string, severity: Severity, node: ts.Node, message: string) {
		this.notes.push({ rule, severity, line: this.line(node), message });
	}

	count(rule: string) {
		this.rules[rule] = (this.rules[rule] ?? 0) + 1;
	}

	/**
	 * Request an import and return the local name to use.
	 */
	require(module: string, name: string, typeOnly: boolean) {
		let names = this.added.get(module);
		if (!names) this.added.set(module, (names = new Map()));
		const existing = names.get(name);
		if (existing) {
			if (!typeOnly) existing.typeOnly = false;
			return existing.local;
		}
		// A React import of the same name becomes this import.
		const prior = this.apiLocals.get(name);
		const originalFactory =
			module === 'octane' && name === 'createElement' && prior?.module === 'react';
		const canReuse =
			prior &&
			mapReactImport(prior.module, prior.imported, prior.typeOnly)?.name === name &&
			![...this.imports].some(
				([decl, entry]) =>
					entry === prior &&
					ts.isImportSpecifier(decl) &&
					(decl.parent.parent.parent.attributes ||
						(entry.module === 'react' &&
							entry.imported === 'Touch' &&
							this.localUses(decl.name).some(needsTouchValueOrNamespace)) ||
						(originalFactory && this.retainedReactFactoryImport(decl))),
			);
		const collides = (this.declared.has(name) || this.readsGlobal(name)) && !canReuse;
		let local = collides ? `Octane${name[0].toUpperCase()}${name.slice(1)}` : name;
		while (collides && (this.declared.has(local) || this.readsGlobal(local))) local += '_';
		names.set(name, { local, typeOnly });
		return local;
	}

	/**
	 * Whether this module declares `symbol`, rather than the library or
	 * nothing at all.
	 */
	declaresHere(symbol: ts.Symbol | undefined) {
		return symbol?.declarations?.some((d) => d.getSourceFile() === this.sf) ?? false;
	}

	/**
	 * Whether the module reads `name` as a global, such as the DOM's
	 * `MouseEvent`, which an import of the same name would shadow.
	 */
	readsGlobal(name: string) {
		const visit: (node: ts.Node) => boolean = (node) => {
			if (
				ts.isIdentifier(node) &&
				node.text === name &&
				!isPropertyName(node) &&
				!declaresName(node) &&
				!this.declaresHere(this.checker.getSymbolAtLocation(node))
			) {
				return true;
			}
			return ts.forEachChild(node, visit) ?? false;
		};
		return visit(this.sf) === true;
	}

	// ---------------------------------------------------------------- emission

	/**
	 * The new text of `node`: a rule's replacement, or the original text with
	 * its children emitted in place.
	 */
	emit(node: ts.Node, ctx: Context, start?: number): string {
		if (ts.isIdentifier(node) && this.apiLocals.has(node.text) && !this.inImport(node)) {
			const entry = this.importOf(node);
			if (entry) {
				this.used.add(entry.local);
				if (!inTypeNode(node)) this.valueUses.add(entry.local);
			}
		}
		const replaced = this.rewrite(node, ctx);
		if (replaced !== null) return replaced;
		const text = this.span(node, start ?? node.getStart(this.sf), node.end, ctx);
		if (this.effectSnapshots && ts.isExpressionStatement(node)) {
			const declarations = this.effectSnapshots.get(node);
			if (declarations) {
				const indent = this.indentOf(node);
				const line = '\n' + indent + this.indentUnit;
				return '{' + line + declarations.join(line) + line + text + '\n' + indent + '}';
			}
		}
		if ((ts.isStringLiteral(node) || ts.isTemplateLiteral(node)) && text.includes('\n')) {
			return text.replaceAll('\n', LITERAL_NEWLINE);
		}
		return text;
	}

	inImport(node: ts.Node) {
		for (let current = node.parent; current; current = current.parent) {
			if (ts.isImportDeclaration(current)) return true;
		}
		return false;
	}

	/**
	 * The text of `node` between `from` and `to`, with every child inside that
	 * range emitted.
	 */
	span(node: ts.Node, from: number, to: number, ctx: Context) {
		let out = '';
		let cursor = from;
		const jsx = ts.isJsxElement(node) || ts.isJsxFragment(node);
		const childCtx = jsx ? ctx : PLAIN;
		// JSX in a value position (including a child's initializer) exposes its
		// prop names to element inspection before it ever renders as a host node.
		const descriptor =
			ctx.descriptor || (!ctx.template && (jsx || ts.isJsxSelfClosingElement(node)));
		node.forEachChild((child) => {
			if (child.pos === child.end) return;
			const start = child.getStart(this.sf);
			if (start < from || child.end > to) return;
			out += this.source.slice(cursor, start);
			if (ts.isJsxAttributes(child) && child.properties.every((a) => this.removed.has(a))) {
				out = out.replace(/[ \t]+$/, '');
				cursor = child.end;
				return;
			}
			const jsxChild =
				ts.isJsxElement(child) ||
				ts.isJsxSelfClosingElement(child) ||
				ts.isJsxFragment(child) ||
				ts.isJsxExpression(child) ||
				ts.isJsxText(child);
			out += this.emit(child, descriptor ? DESCRIPTOR : jsxChild ? childCtx : PLAIN);
			cursor = child.end;
		});
		return out + this.source.slice(cursor, to);
	}

	rewrite(node: ts.Node, ctx: Context): string | null {
		if (this.linkedStateEdits && ts.isStatement(node)) {
			const linked = this.linkedStateEdits.get(node);
			if (linked) return linked;
		}
		if (this.strong && this.target === 'tsrx' && ts.isVariableStatement(node)) {
			const state = this.nativeRefState(node);
			if (state) return state;
		}
		const effectEdit = this.effectEdits?.get(node);
		if (effectEdit)
			return ts.isCallExpression(node)
				? effectEdit + this.span(node, node.expression.end, node.end, ctx)
				: effectEdit;
		const stored = ts.isArrowFunction(node) ? this.snapshotCaptures?.get(node) : undefined;
		const aliases = this.effectAliases;
		if (aliases || stored) {
			if (aliases && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
				const alias = aliases.get(node);
				if (alias) return alias;
			}
			if (ts.isArrowFunction(node)) {
				const snapshots = ts.isBlock(node.body) ? this.effectSnapshots : undefined;
				const importedEvent = snapshots && this.apiLocals.get('useEffectEvent');
				const canBridgeLayout =
					snapshots &&
					(!importedEvent ||
						this.checker
							.resolveName(
								'useEffectEvent',
								node.parent,
								ts.SymbolFlags.Value | ts.SymbolFlags.Alias,
								false,
							)
							?.declarations?.some(
								(declaration) => this.imports.get(declaration) === importedEvent,
							));
				let layoutEvent = false;
				const captures = aliases
					? effectReceivers(
							node,
							this.checker,
							(name) => this.reactHook(name),
							aliases,
							snapshots &&
								((statement, member, name) => {
									if (aliases.has(member)) return;
									const declarations = snapshots.get(statement) ?? [];
									declarations.push(`const ${name} = ${this.emit(member, PLAIN)};`);
									snapshots.set(statement, declarations);
									aliases.set(member, name);
								}),
							canBridgeLayout
								? (statement, name) => {
										const event = this.require('octane', 'useEffectEvent', false);
										const setup = this.span(node, node.getStart(this.sf), node.end, ctx);
										snapshots.get(statement)!.push(`const ${name} = ${event}(${setup});`);
										layoutEvent = true;
									}
								: undefined,
						)
					: [];
				for (const statement of this.effectHelperCaptures?.get(node) ?? []) {
					const declaration = this.span(
						statement,
						statement.getStart(this.sf),
						statement.end,
						PLAIN,
					);
					captures.push(declaration.endsWith(';') ? declaration : declaration + ';');
				}
				if (stored) captures.unshift(...stored);
				if (captures.length) {
					const { body } = node;
					const block = ts.isBlock(body);
					const bodyStart = body.getStart(this.sf);
					const start = block ? bodyStart : body.pos;
					const indent = this.indentOf(block ? body : node);
					const line = '\n' + indent + this.indentUnit;
					if (layoutEvent) return '() => {' + line + captures.join(line) + '\n' + indent + '}';
					const head = this.span(node, node.getStart(this.sf), start, ctx);
					let rest: string;
					if (block) {
						rest = this.span(body, start + 1, body.end, ctx);
					} else {
						const trivia = this.source.slice(start, bodyStart).trimStart();
						const value = this.emit(body, ctx);
						const expression = trivia ? `(${trivia}${value})` : value;
						rest = `return ${expression};\n${indent}}`;
					}
					return (
						head +
						(block ? '{' : ' {') +
						line +
						captures.join(line) +
						(/^\s*\n/.test(rest) ? '' : line) +
						rest
					);
				}
			}
		}
		if (ts.isImportDeclaration(node)) return this.rewriteImport(node);
		if (ts.isExportDeclaration(node) && node.moduleSpecifier) return this.rewriteReexport(node);
		if (ts.isCallExpression(node)) return this.rewriteCall(node);
		if (ts.isAwaitExpression(node) && ts.isPropertyAccessExpression(node.expression))
			this.checkServerStream(node);
		if (ts.isPropertyAccessExpression(node)) {
			const text = this.rewriteMember(node);
			if (text === null) this.checkProjectReactEventMember(node, node.name.text);
			return text;
		}
		if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
			const name = node.argumentExpression.text;
			const mapped = this.checkReactNamespaceMember(node, name);
			const module = mapped && this.importOf(node.expression)?.module;
			const formHook = name === 'useFormState' || name === 'useFormStatus';
			if (
				mapped &&
				(module === 'react' || (module === 'react-dom' && formHook)) &&
				isComputedReactHookOrRef(name)
			) {
				if (this.canMigrateComputedReactCall(node, name)) {
					this.count(RULE.import);
					return this.require(mapped.module, mapped.name, false);
				}
				this.note(
					RULE.unsupported,
					'error',
					node,
					formHook && module === 'react'
						? `React DOM exports \`${name}\`. Check this computed React namespace access before migrating it.`
						: formHook
							? `Import React DOM's \`${name}\` by name before migrating this computed access.`
							: `Computed React \`${name}\` migration requires a direct call on a local React namespace import. Review the receiver and the call before migrating it.`,
				);
			}
			this.checkProjectReactEventMember(node, name);
		}
		if (ts.isQualifiedName(node)) return this.rewriteQualifiedType(node);
		if (ts.isImportTypeNode(node)) return this.rewriteImportType(node);
		if (ts.isTypeReferenceNode(node)) return this.rewriteTypeReference(node, node.typeName);
		if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent))
			return this.rewriteTypeReference(node, node.expression);
		if (ts.isExpressionStatement(node)) return this.rewriteStatement(node);
		if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) this.checkClass(node);
		if (ts.isBinaryExpression(node)) {
			const guarded = this.rewriteRenderProp(node);
			if (guarded !== null) return guarded;
			this.checkDefaultProps(node);
		}
		if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
			return node.name.text in REACT_MODULES
				? this.rewriteAugmentation(node, node.name)
				: this.rewriteSpecifier(node, node.name);
		}
		if (ts.isBindingElement(node) && this.restChange.has(node)) {
			return 'onChange, ' + node.getText(this.sf);
		}
		if (ts.isVariableDeclaration(node) && this.descriptorComponents.has(node) && node.initializer) {
			this.count(RULE.descriptorChildren);
			return (
				this.span(node, node.getStart(this.sf), node.initializer.getStart(this.sf), PLAIN) +
				`${this.require('octane', 'descriptorChildren', false)}(${this.emit(node.initializer, PLAIN)})`
			);
		}
		if (ts.isJsxText(node) && this.target === 'tsrx' && /\/[/*]/.test(node.text)) {
			// TSRX reads `//` and `/*` in element text as comments, as JavaScript does.
			return node.getText(this.sf).replace(/\/(?=[/*])/g, "{'/'}");
		}
		if (
			ts.isIdentifier(node) &&
			this.routerShell &&
			Object.hasOwn(DOCUMENT_TAGS, node.text) &&
			(ts.isJsxOpeningElement(node.parent) ||
				ts.isJsxClosingElement(node.parent) ||
				ts.isJsxSelfClosingElement(node.parent)) &&
			node.parent.tagName === node
		) {
			// The router's document components own the hydration root.
			if (!ts.isJsxClosingElement(node.parent)) this.count(RULE.documentShell);
			return this.require('@octanejs/tanstack-router', DOCUMENT_TAGS[node.text], false);
		}
		const reactArgs = this.reactRendererBodies.get(node);
		if (reactArgs !== undefined)
			return this.require('react/jsx-runtime', 'jsx', false) + '(' + reactArgs + ')';
		if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
			const render = this.renderFunction(node, ctx);
			if (render !== null) return render;
		}
		if (ts.isJsxAttributes(node)) return this.rewriteAttributes(node, ctx);
		if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && this.islands.has(node)) {
			this.count(RULE.reactCompat);
			const island = this.require('octane/react', this.islands.get(node)!, false);
			const content = this.span(node, node.getStart(this.sf), node.end, PLAIN);
			const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
			const imported = this.importOf(ts.isPropertyAccessExpression(tag) ? tag.expression : tag);
			const name = ts.isPropertyAccessExpression(tag) ? tag.name.text : imported?.imported;
			if (
				this.options.reactIntlAdapter &&
				imported?.module === 'react-intl' &&
				INTL_FORMATTER.test(name ?? '')
			) {
				const boundary = this.require(this.options.reactIntlAdapter, 'IntlBoundary', false);
				const contexts = this.require(this.options.reactIntlAdapter, 'intlContexts', false);
				this.count('react-intl');
				return `<${boundary}><${island} contexts={${contexts}}>${content}</${island}></${boundary}>`;
			}
			return `<${island}>${content}</${island}>`;
		}
		// An earlier run's wrapper goes: each run decides again whether its
		// element throws or renders in an island.
		if (ts.isJsxElement(node) && node.openingElement.tagName.getText(this.sf) === NO_PORT) {
			const element = node.children.find(
				(child) => ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child),
			);
			if (element) return this.emit(element, ctx);
		}
		const error = this.unrenderable.get(node);
		if (error !== undefined) {
			const element =
				(ts.isJsxElement(node) ? this.rewriteElement(node, ctx) : null) ??
				this.span(node, node.getStart(this.sf), node.end, ctx);
			return `<${NO_PORT} error="${error}">${element}</${NO_PORT}>`;
		}
		if (ts.isJsxElement(node)) return this.rewriteElement(node, ctx);
		if (ts.isJsxExpression(node) && ctx.template) return this.rewriteHole(node);
		if (
			this.strong &&
			this.target === 'tsrx' &&
			ctx.descriptor &&
			ts.isJsxExpression(node) &&
			node.expression &&
			(ts.isJsxFragment(node.parent) ||
				(ts.isJsxElement(node.parent) &&
					ts.isIdentifier(node.parent.openingElement.tagName) &&
					!isComponentName(node.parent.openingElement.tagName.text)))
		) {
			const value = skipWrappers(node.expression);
			if (
				ts.isBinaryExpression(value) &&
				value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
				containsDirectJsx(value.right)
			)
				return this.rewriteHole(node);
		}
		// So does its `NoOctanePort`, which `run` adds back while one still throws.
		if (ts.isFunctionDeclaration(node) && node.name?.text === NO_PORT) return DROP;
		if (
			ts.isFunctionDeclaration(node) ||
			ts.isFunctionExpression(node) ||
			ts.isArrowFunction(node)
		) {
			const component = this.target === 'tsrx' ? this.rewriteComponent(node) : null;
			if (component !== null) this.checkElementChildren(node);
			const text =
				component ??
				(this.parameters.has(node) && node.body
					? this.head(node, node.body.getStart(this.sf)) + this.emit(node.body, PLAIN)
					: null);
			if (!ts.isFunctionDeclaration(node) || !this.descriptorComponents.has(node)) return text;
			// A marked binding is a `const`; the function keeps its name.
			this.count(RULE.descriptorChildren);
			const fn = (text ?? this.span(node, node.getStart(this.sf), node.end, ctx)).replace(
				/^export\s+/,
				'',
			);
			const exported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
			return `${exported ? 'export ' : ''}const ${node.name?.text} = ${this.require('octane', 'descriptorChildren', false)}(${fn});`;
		}
		return null;
	}

	private retainedRegistryFactoryImport(react: ts.ImportDeclaration) {
		const resolveRegistry = this.options.retainedRegistry;
		if (!resolveRegistry) return false;
		const inertExport = (statement: ts.Statement) => {
			if (
				!ts.isVariableStatement(statement) ||
				statement.modifiers?.length !== 1 ||
				statement.modifiers[0].kind !== ts.SyntaxKind.ExportKeyword ||
				(statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const ||
				statement.declarationList.declarations.length !== 1
			)
				return false;
			const { name, initializer, type } = statement.declarationList.declarations[0];
			return ts.isIdentifier(name) && !type && !!initializer && isPrimitiveLiteral(initializer);
		};
		const bindings = react.importClause?.namedBindings;
		if (
			react.attributes ||
			react.importClause?.name ||
			!bindings ||
			!ts.isNamedImports(bindings) ||
			bindings.elements.length !== 1 ||
			!this.options.originalReact
		)
			return false;

		const binding = this.importOf(bindings.elements[0].name);
		if (!binding || binding.typeOnly || binding.imported !== 'createElement') return false;
		const block = (site: ts.Node) =>
			this.note(
				RETAINED_REGISTRY_BOUNDARY,
				'error',
				site,
				'Cannot prove this React factory is isolated to a typed callback consumed by the retained React registry. Keep the registration under React or make the boundary explicit before writing.',
			);

		const declarations = this.sf.statements.filter(
			(statement): statement is ts.VariableStatement => {
				if (
					!ts.isVariableStatement(statement) ||
					!(statement.declarationList.flags & ts.NodeFlags.Const)
				)
					return false;
				const [entry, extra] = statement.declarationList.declarations;
				const use = entry?.initializer;
				if (extra || !use || !ts.isCallExpression(use) || !ts.isIdentifier(use.expression))
					return false;
				const owner = this.importOf(use.expression);
				const object = use.arguments[1];
				if (
					!owner ||
					owner.namespace ||
					owner.typeOnly ||
					!owner.module.startsWith('.') ||
					!object ||
					!ts.isObjectLiteralExpression(object)
				)
					return false;
				return object.properties.some((property) => {
					if (!ts.isPropertyAssignment(property) || !ts.isArrowFunction(property.initializer))
						return false;
					const output = singleCallbackExpression(property.initializer.body);
					const call = output && skipParens(output);
					return !!call && ts.isCallExpression(call) && this.importOf(call.expression) === binding;
				});
			},
		);
		if (!declarations.length) return false;
		if (declarations.length !== 1) {
			block(bindings.elements[0].name);
			return true;
		}
		const declaration = declarations[0];
		const [entry, extra] = declaration.declarationList.declarations;
		const use = entry?.initializer;
		if (
			extra ||
			!entry ||
			!ts.isIdentifier(entry.name) ||
			entry.type ||
			!use ||
			!ts.isCallExpression(use) ||
			use.questionDotToken ||
			use.typeArguments ||
			!ts.isIdentifier(use.expression)
		)
			return false;
		const owner = this.importOf(use.expression);
		if (!owner || owner.namespace || owner.typeOnly) return false;
		const [name, object, trailing] = use.arguments;
		if (
			!name ||
			!ts.isStringLiteral(name) ||
			!object ||
			!ts.isObjectLiteralExpression(object) ||
			trailing ||
			object.properties.length !== 1
		)
			return false;
		const [property] = object.properties;
		if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return false;
		const arrow = property.initializer;
		if (
			!ts.isArrowFunction(arrow) ||
			arrow.type ||
			arrow.modifiers ||
			arrow.typeParameters ||
			arrow.parameters.length
		)
			return false;
		const output = singleCallbackExpression(arrow.body);
		if (!output) return false;
		const call = skipParens(output);
		if (
			!ts.isCallExpression(call) ||
			call.questionDotToken ||
			call.typeArguments ||
			this.importOf(call.expression) !== binding
		)
			return false;
		const [tag, props, ...children] = call.arguments;
		if (
			!tag ||
			!ts.isStringLiteral(tag) ||
			(props &&
				props.kind !== ts.SyntaxKind.NullKeyword &&
				(!ts.isObjectLiteralExpression(props) ||
					!props.properties.every(
						(item) =>
							ts.isPropertyAssignment(item) &&
							ts.isIdentifier(item.name) &&
							ts.isStringLiteral(item.initializer),
					))) ||
			!children.every(ts.isStringLiteral)
		)
			return false;

		const types = this.options.types;
		if (!types || types.sourceFile.text !== this.source) return false;
		const file = resolveRegistry(owner.module);
		if (!file) return false;
		const { sourceFile, checker } = types;
		const peer = nodeSpanning(sourceFile, call.getStart(this.sf), call.end);
		const callee = nodeSpanning(sourceFile, use.expression.getStart(this.sf), use.expression.end);
		const specifier = nodeSpanning(
			sourceFile,
			react.moduleSpecifier.getStart(this.sf),
			react.moduleSpecifier.end,
		);
		if (!peer || !ts.isCallExpression(peer) || !callee || !specifier) return false;
		const signatures = checker.getTypeAtLocation(callee).getCallSignatures();
		const signature = signatures[0];
		const decl = signature?.declaration;
		if (
			signatures.length !== 1 ||
			signature.typeParameters?.length ||
			!decl ||
			!ts.isFunctionDeclaration(decl) ||
			!decl.body ||
			decl.getSourceFile() !== file ||
			!(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export)
		)
			return false;
		const module = checker.getSymbolAtLocation(specifier);
		const reactNode =
			module && checker.getExportsOfModule(module).find((symbol) => symbol.name === 'ReactNode');
		const contextual = checker.getContextualType(peer);
		const proven = !!reactNode && contextual?.aliasSymbol === reactNode;
		const callback =
			decl.parameters[1] &&
			checker.getTypeAtLocation(decl.parameters[1]).getProperty(property.name.text);
		const callbackDecl = callback?.valueDeclaration;
		const annotation = callbackDecl && ts.isMethodSignature(callbackDecl) && callbackDecl.type;
		const annotated =
			annotation && ts.isTypeReferenceNode(annotation) && ts.isIdentifier(annotation.typeName)
				? checker.getSymbolAtLocation(annotation.typeName)
				: undefined;
		const sourceImport = file.statements
			.flatMap((statement) => {
				if (
					!ts.isImportDeclaration(statement) ||
					!ts.isStringLiteral(statement.moduleSpecifier) ||
					statement.moduleSpecifier.text !== 'react'
				)
					return [];
				const names = statement.importClause?.namedBindings;
				return names && ts.isNamedImports(names)
					? names.elements.filter((item) => (item.propertyName ?? item.name).text === 'ReactNode')
					: [];
			})
			.find((item) => checker.getSymbolAtLocation(item.name) === annotated);
		const unresolved =
			(!reactNode || !contextual || !!(contextual.flags & ts.TypeFlags.Any)) &&
			/@jsxImportSource\s+react\b/.test(file.text) &&
			!!annotated &&
			!!sourceImport &&
			(!reactNode ||
				(!!(annotated.flags & ts.SymbolFlags.Alias) &&
					checker.getAliasedSymbol(annotated) === reactNode));
		if (!proven && !unresolved) return false;
		const uses = renderUses(this.localUses(bindings.elements[0].name));
		const imports = this.sf.statements.filter(ts.isImportDeclaration);
		const unsupported = this.sf.statements.some(
			(statement) =>
				statement !== declaration &&
				!ts.isImportDeclaration(statement) &&
				!inertExport(statement) &&
				!(ts.isFunctionDeclaration(statement) && !!statement.name && this.isComponent(statement)),
		);
		if (
			unresolved ||
			unsupported ||
			imports.length !== 2 ||
			uses.length !== 1 ||
			uses[0] !== call.expression
		) {
			block(call);
		}
		return true;
	}

	// ---------------------------------------------------------------- imports

	private retainedHookSetup() {
		return {
			calleeName: (callee: ts.Expression) => this.calleeName(callee),
			nativeOutput: (element: ts.JsxElement | ts.JsxSelfClosingElement) =>
				this.nativeOutput(element, this.localUses),
			originalReact: () => this.options.originalReact === true,
		};
	}

	private warnRetainedPrivateContext(module: string, name: string, site: ts.Expression) {
		const resolution = module.endsWith('.js')
			? ' and the import resolves to its TypeScript source'
			: '';
		this.note(
			RULE.bindings,
			'warning',
			site,
			`If native setup reaches the unchanged ${module} export ${name} after its module initializes${resolution}, its private helper calls React's useContext. Provide a compiled Octane hook or keep the component under React.`,
		);
	}

	private reportRetainedStore(
		module: string,
		name: string,
		site: ts.Expression,
		severity: 'warning' | 'error',
	) {
		this.note(
			severity === 'error' ? RETAINED_WORKSPACE_HOOK : RULE.bindings,
			severity,
			site,
			`If native setup reaches the unchanged ${module} export ${name} through the original workspace entry, its store hook calls React. Provide a compiled Octane hook or keep the component under React.`,
		);
	}

	private checkRetainedNamespaceHooks(module: string, binding: ts.Identifier) {
		const retainedHook = this.options.localReactHook;
		if (!retainedHook) return;
		let reported: Set<string> | undefined;
		for (const ref of renderUses(this.localUses(binding))) {
			const member = ref.parent;
			if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) continue;
			const call = member.parent;
			if (
				member.expression !== ref ||
				ts.isOptionalChain(member) ||
				!ts.isCallExpression(call) ||
				call.expression !== member ||
				ts.isOptionalChain(call)
			)
				continue;
			const name = ts.isPropertyAccessExpression(member)
				? member.name.text
				: ts.isStringLiteralLike(member.argumentExpression) && member.argumentExpression.text;
			if (!name || !/^use[A-Z0-9]/.test(name) || reported?.has(name)) continue;
			const setup = this.retainedHookSetup();
			if (
				!nativeSetupHook(member, this.localUses, this.checker) &&
				!nativeSetupHook(member, this.localUses, this.checker, setup) &&
				!nativeSetupHook(member, this.localUses, this.checker, { ...setup, contextSetup: true })
			)
				continue;
			const local = retainedHook(module, name, false);
			if (!local || typeof local === 'string') continue;
			if ('retainedStore' in local) this.reportRetainedStore(module, name, member, 'warning');
			else if (
				'privateContext' in local &&
				nativeSetupHook(member, this.localUses, this.checker, { ...setup, privateContext: true })
			)
				this.warnRetainedPrivateContext(module, name, member);
			else continue;
			(reported ??= new Set()).add(name);
		}
	}

	rewriteImport(node: ts.ImportDeclaration) {
		const native = this.pathSvgImports.get(node);
		if (native) {
			const spec = node.moduleSpecifier;
			return (
				this.source.slice(node.getStart(this.sf), spec.getStart(this.sf)) +
				JSON.stringify(native) +
				this.source.slice(spec.end, node.end)
			);
		}
		const module = (node.moduleSpecifier as ts.StringLiteral).text;
		if (module === 'octane') return null;
		if (module === '@react-three/fiber' && this.hasJsx) {
			this.note(
				RULE.unsupported,
				'error',
				node,
				"Three.js elements compile only in a `.three.tsrx` module, Octane's three renderer: move the scene components there and mount them with `root.render(Scene, props)`.",
			);
		}
		if (module in REACT_MODULES) {
			if (module === 'react' && this.retainedRegistryFactoryImport(node)) return null;
			const clause = node.importClause;
			const bindings = clause?.namedBindings;
			if (
				module === 'react' &&
				node.attributes &&
				clause &&
				bindings &&
				ts.isNamedImports(bindings)
			) {
				const touch = bindings.elements.filter(
					(element) =>
						(clause.isTypeOnly || element.isTypeOnly) &&
						(element.propertyName ?? element.name).text === 'Touch',
				);
				// An erased default import may also be written inside a named import list.
				const defaultTouch = bindings.elements.some(
					(element) =>
						(clause.isTypeOnly || element.isTypeOnly) &&
						element.propertyName?.text === 'default' &&
						this.localUses(element.name).some((ref) => directMember(ref)?.text === 'Touch'),
				);
				if (touch.length > 0) {
					// Preserve the authored resolution condition and its React export.
					for (const element of touch) {
						if (this.localUses(element.name).some(needsTouchValueOrNamespace))
							this.note(
								RULE.unsupported,
								'error',
								element,
								"`Touch` from 'react' has no Octane equivalent for this use.",
							);
					}
					return null;
				}
				if (defaultTouch) return null;
			}
			this.importSlots.push(node);
			return `\u0000IMPORT${this.importSlots.length - 1}\u0000`;
		}
		const clause = node.importClause;
		const bindings = clause?.namedBindings;
		if (clause && bindings && ts.isNamespaceImport(bindings)) {
			if (this.radixSlotImports?.get(bindings.name) === 'original') return null;
			if (!clause.isTypeOnly && !node.attributes)
				this.checkRetainedNamespaceHooks(module, bindings.name);
		}
		if (clause && bindings && ts.isNamedImports(bindings)) {
			const moved = new Map<string, string[]>();
			const kept: ts.ImportSpecifier[] = [];
			const originals: string[] = [];
			let store = false;
			let intl = false;
			for (const item of bindings.elements) {
				const alias = this.originalStoreTags.get(item);
				if (alias)
					originals.push(`${(item.propertyName ?? item.name).getText(this.sf)} as ${alias}`);
				const hook = this.nativeStoreHooks.get(item);
				let dest =
					hook?.from ?? (this.nativeIntl.has(item) ? this.options.reactIntlAdapter : undefined);
				if (!dest) {
					const name = (item.propertyName ?? item.name).text;
					if (
						this.options.localReactHook &&
						!node.attributes &&
						!clause.isTypeOnly &&
						!item.isTypeOnly &&
						/^use[A-Z0-9]/.test(name)
					) {
						const refs = renderUses(this.localUses(item.name));
						const sites = refs.map((ref) => nativeSetupHook(ref, this.localUses, this.checker));
						// Relative imports use the compiler's custom slot-keyed hook naming rule.
						const slotKeyed = [name, item.name.text].every(
							(spelling) => /^use[A-Z]/.test(spelling) && spelling !== 'useContext',
						);
						const nativeOnly =
							sites.length > 0 &&
							sites.every(Boolean) &&
							(!sites.includes('afterRefs') || this.options.originalReact === true);
						const setup = this.retainedHookSetup();
						const call =
							refs[sites.indexOf('first')] ??
							(nativeOnly
								? refs[0]
								: refs.find((ref) => nativeSetupHook(ref, this.localUses, this.checker, setup)));
						const site =
							call ??
							refs.find((ref) =>
								nativeSetupHook(ref, this.localUses, this.checker, {
									...setup,
									contextSetup: true,
								}),
							);
						const local =
							site && this.options.localReactHook(module, name, !!call && slotKeyed && nativeOnly);
						if (call && local && typeof local !== 'string' && 'from' in local) {
							dest = local.from;
							this.count('native-external-store');
						} else if (call && (local === 'useEffect' || local === 'useEffectEvent'))
							this.note(
								RULE.bindings,
								'error',
								call,
								`If setup reaches React's ${local} in the unchanged ${module} export ${name}, the call requires a React renderer. Provide a compiled Octane hook for native callers or keep this component under a React renderer.`,
							);
						else if (site && typeof local === 'string' && (call || local === 'useContext'))
							this.note(
								RULE.bindings,
								'error',
								site,
								`The unchanged ${module} export ${name} calls ${local === 'useIntl' ? "React Intl's" : "React's"} ${local}. Provide a compiled Octane hook for native callers or keep this component under a React renderer.`,
							);
						else if (local && typeof local !== 'string' && 'privateContext' in local) {
							const advisorySite = refs.find((ref) =>
								nativeSetupHook(ref, this.localUses, this.checker, {
									...setup,
									privateContext: true,
								}),
							);
							if (advisorySite) this.warnRetainedPrivateContext(module, name, advisorySite);
						} else if (site && local && typeof local !== 'string' && 'retainedStore' in local)
							this.reportRetainedStore(module, name, site, 'error');
					}
					if (!dest) {
						kept.push(item);
						continue;
					}
				}
				store ||= !!hook;
				intl ||= this.nativeIntl.has(item);
				const names = moved.get(dest) ?? [];
				names.push(
					hook && hook.name !== (item.propertyName ?? item.name).text
						? hook.name === item.name.text
							? hook.name
							: `${hook.name} as ${item.name.text}`
						: item.getText(this.sf),
				);
				moved.set(dest, names);
			}
			if (moved.size) {
				const remaining = [...kept.map((x) => x.getText(this.sf)), ...originals];
				const original = [
					clause.name?.text,
					remaining.length ? `{ ${remaining.join(', ')} }` : undefined,
				]
					.filter(Boolean)
					.join(', ');
				const specifier = node.moduleSpecifier.getText(this.sf);
				const lines: string[] = [];
				if (original) lines.push(`import ${original} from ${specifier};`);
				// A workspace package's public entry may also initialize its store.
				if (store && !clause.name && kept.every((item) => item.isTypeOnly))
					lines.push(`import ${specifier};`);
				for (const [dest, names] of moved)
					lines.push(`import { ${names.join(', ')} } from ${this.quote}${dest}${this.quote};`);
				if (store) this.count('store-hook');
				else if (intl) this.count('react-intl');
				return lines.join('\n');
			}
		}
		const text =
			this.rewritePackageNames(node, module) ?? this.rewriteSpecifier(node, node.moduleSpecifier);
		// Analysis recorded the packages this module imports values from.
		const port = node.importClause?.isTypeOnly === false ? (this.ports.get(module) ?? null) : null;
		if (
			!port ||
			ts
				.getLeadingCommentRanges(this.source, node.pos)
				?.some(({ pos, end }) =>
					/(?:No Octane port|Retained React import) of/.test(this.source.slice(pos, end)),
				)
		)
			return text;
		return `// ${portComment(port)}\n${text ?? node.getText(this.sf)}`;
	}

	/**
	 * An import or re-export of a ported package whose port spells some of its
	 * names differently. A Radix package is a namespace of `@octanejs/radix`, so
	 * its namespace import becomes that namespace and its named imports read
	 * from it. Names the port lacks stay on the React package, for a person.
	 */
	rewritePackageNames(node: ts.ImportDeclaration | ts.ExportDeclaration, module: string) {
		const clause = ts.isImportDeclaration(node) ? node.importClause : node;
		const namespace = radixNamespace(module);
		const next = this.resolve(module);
		// A default import; and a Radix package's re-export, which rewriteSpecifier reports.
		if (!clause || next === null || (ts.isImportClause(clause) ? clause.name : namespace)) {
			return null;
		}
		const keyword = ts.isImportClause(clause) ? 'import' : 'export';
		const quote = this.source[(node.moduleSpecifier as ts.Expression).getStart(this.sf)];
		const from = (specifier: string) => `from ${quote}${specifier}${quote};`;
		const type = clause.isTypeOnly ? 'type ' : '';
		const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause.exportClause;
		if (bindings && ts.isNamespaceImport(bindings)) {
			if (
				next === '@octanejs/remix-router' &&
				clause.isTypeOnly &&
				this.localUses(bindings.name).some((ref) => {
					const member = ref.parent;
					return (
						ts.isQualifiedName(member) &&
						member.left === ref &&
						!isValueTypeQuery(member) &&
						routerLoadContext(module, member.right.text)
					);
				})
			)
				return node.getText(this.sf);
			if (namespace === null) return null;
			const local = bindings.name.text;
			this.count(RULE.import);
			return `import ${type}{ ${local === namespace ? local : `${namespace} as ${local}`} } ${from(next)}`;
		}
		if (!bindings || ts.isNamespaceExport(bindings)) return null;
		const kept: string[] = [];
		const values: string[] = [];
		const types: string[] = [];
		let retainedRouterTypes: Set<ts.ImportSpecifier | ts.ExportSpecifier> | undefined;
		let renamed = false;
		for (const element of bindings.elements) {
			const imported = (element.propertyName ?? element.name).text;
			const local = element.name.text;
			if (
				next === '@octanejs/remix-router' &&
				(clause.isTypeOnly || element.isTypeOnly) &&
				routerLoadContext(module, imported)
			) {
				(retainedRouterTypes ??= new Set()).add(element);
				const name = element.propertyName ?? element.name;
				kept.push(this.source.slice(name.getStart(this.sf), element.end));
				continue;
			}
			if (module === 'radix-ui' && imported === 'Slot' && next === '@octanejs/radix') {
				if (!ts.isImportSpecifier(element)) {
					this.note(
						RULE.binding,
						'error',
						element,
						'The Octane binding has no Radix Slot namespace to re-export.',
					);
					kept.push(element.getText(this.sf));
					continue;
				}
				const plan = this.radixSlotImports?.get(element.name);
				if (plan === 'original') {
					kept.push(element.getText(this.sf));
				} else if (plan === 'native') {
					values.push(element.getText(this.sf));
				} else {
					renamed = true;
				}
				continue;
			}
			const name = mapPackageExport(module, imported);
			if (name === null) {
				this.note(RULE.binding, 'error', element, missingExport(module, imported));
				kept.push(element.getText(this.sf));
				continue;
			}
			renamed ||= name !== imported;
			if (namespace === null) {
				values.push(
					`${element.isTypeOnly ? 'type ' : ''}${name === local ? name : `${name} as ${local}`}`,
				);
			} else if (RADIX_TYPES.has(name)) {
				types.push(`type ${local} = ${this.require(next, namespace, true)}.${name};`);
			} else {
				values.push(name === local ? name : `${name}: ${local}`);
			}
		}
		if (namespace === null && kept.length === 0 && !renamed) return null;
		if (retainedRouterTypes) {
			if (values.length === 0 || node.attributes) return node.getText(this.sf);
			const available = this.options.bindingExports?.(module, next);
			if (available && !this.hasBindingExports(node, next, available, retainedRouterTypes))
				return node.getText(this.sf);
		}
		this.count(RULE.import);
		const lines =
			kept.length > 0
				? [
						`${keyword} ${retainedRouterTypes ? 'type ' : type}{ ${kept.join(', ')} } ${from(module)}`,
					]
				: [];
		if (values.length > 0) {
			lines.push(
				namespace === null
					? `${keyword} ${type}{ ${values.join(', ')} } ${from(next)}`
					: `const { ${values.join(', ')} } = ${this.require(next, namespace, false)};`,
			);
		}
		return [...lines, ...types].join('\n');
	}

	/**
	 * `DialogPrimitive.DialogTitle`, a member of a ported package's namespace
	 * import, as its port spells it.
	 *
	 * @param severity of a member the port lacks
	 */
	rewritePackageMember(namespace: ts.Node, member: ts.MemberName, severity: Severity) {
		const slot = this.radixSlotMembers?.get(member);
		if (slot) {
			this.count(RULE.import);
			return (
				slot.replacement ??
				this.require('@octanejs/radix', slot.name, ts.isQualifiedName(member.parent))
			);
		}
		const entry = this.importOf(namespace);
		if (!entry?.namespace) return null;
		const name = mapPackageExport(entry.module, member.text);
		if (name === member.text || this.resolve(entry.module) === null) return null;
		if (name === null) {
			if (!ts.isJsxClosingElement(member.parent.parent)) {
				this.note(RULE.binding, severity, member, missingExport(entry.module, member.text));
			}
			return null;
		}
		this.count(RULE.import);
		return `${entry.local}.${name}`;
	}

	rewriteReexport(node: ts.ExportDeclaration) {
		const specifier = node.moduleSpecifier as ts.StringLiteral;
		const module = specifier.text;
		const exports = node.exportClause;
		if (module === 'react' && exports && ts.isNamedExports(exports)) {
			const retained: string[] = [];
			const migrated: string[] = [];
			for (const [index, item] of exports.elements.entries()) {
				const text = this.source.slice(
					item.getFullStart(),
					exports.elements[index + 1]?.getFullStart() ?? exports.end - 1,
				);
				const name = (item.propertyName ?? item.name).text;
				const typeOnly = node.isTypeOnly || item.isTypeOnly;
				const mapped = mapReactImport(module, name, typeOnly);
				if (mapped?.module === module) {
					retained.push(text);
					continue;
				}
				if (!typeOnly && !mapped && Object.hasOwn(UNSUPPORTED_VALUES, name)) {
					retained.push(text);
					this.note(
						RULE.unsupported,
						'error',
						item,
						`${UNSUPPORTED_VALUES[name]} This re-export stays on React.`,
					);
					continue;
				}
				if (
					name === 'SubmitEvent' ||
					name === 'SubmitEventHandler' ||
					name === 'ReactEventHandler'
				) {
					retained.push(text);
					this.note(
						RULE.unsupported,
						'error',
						item,
						'Review the React event re-export and define an explicit native event type.',
					);
				} else {
					if (
						typeOnly &&
						mapped?.name !== name &&
						mapReactImport(module, name, false)?.name !== name
					)
						this.note(REACT_TYPE_PROJECTION, 'error', item, `Octane has no export \`${name}\`.`);
					migrated.push(text);
				}
			}
			if (retained.length) {
				if (!migrated.length) return null;
				this.count(RULE.import);
				const start = this.source.slice(node.getStart(this.sf), exports.getStart(this.sf) + 1);
				const end = this.source.slice(exports.end - 1, specifier.getStart(this.sf));
				const tail = this.source.slice(specifier.end, node.end);
				const quote = this.source[specifier.getStart(this.sf)];
				const statement = (items: string[], from: string) =>
					start + items.join('') + end + quote + from + quote + tail;
				return statement(retained, module) + '\n' + statement(migrated, 'octane');
			}
		}
		const mapped = REACT_MODULES[module];
		if (mapped) {
			this.count(RULE.import);
			return this.replaceSpecifier(node, specifier, mapped);
		}
		return this.rewritePackageNames(node, module) ?? this.rewriteSpecifier(node, specifier);
	}

	rewriteSpecifier(node: ts.Node, specifier: ts.Expression) {
		if (!ts.isStringLiteral(specifier)) return null;
		const next = this.resolve(specifier.text);
		if (next === null || next === specifier.text) return null;
		if (
			next === '@octanejs/remix-router' &&
			ts.isModuleDeclaration(node) &&
			node.body &&
			ts.isModuleBlock(node.body) &&
			node.body.statements.some(
				(statement) =>
					ts.isInterfaceDeclaration(statement) &&
					routerLoadContext(specifier.text, statement.name.text),
			)
		)
			return null;
		const available = this.options.bindingExports?.(specifier.text, next);
		if (available && !this.hasBindingExports(node, next, available)) return null;
		const namespace = radixNamespace(specifier.text);
		if (namespace !== null) {
			// A re-export, `import()`, or type of the package would be the whole binding.
			this.note(
				RULE.binding,
				'error',
				node,
				`\`@octanejs/radix\` serves \`${specifier.text}\` as its \`${namespace}\` namespace; read it from \`import { ${namespace} } from '@octanejs/radix'\`.`,
			);
			return null;
		}
		if (specifier.text === 'radix-ui' && next === '@octanejs/radix') {
			let qualifier = ts.isImportTypeNode(node) ? node.qualifier : undefined;
			while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
			if (
				ts.isCallExpression(node) ||
				(ts.isExportDeclaration(node) &&
					(!node.exportClause || ts.isNamespaceExport(node.exportClause))) ||
				(ts.isImportTypeNode(node) && (!qualifier || qualifier.text === 'Slot'))
			) {
				this.note(
					RULE.binding,
					'error',
					node,
					'The Octane binding has no equivalent Radix Slot namespace. Import specific components instead.',
				);
				return null;
			}
		}
		if (available) this.options.recordBindingRewrite?.(specifier.text, next);
		this.count(RULE.import);
		return this.replaceSpecifier(node, specifier, next);
	}

	/** Check known exports without guessing at a whole namespace. */
	hasBindingExports(
		node: ts.Node,
		binding: string,
		available: ReadonlySet<string>,
		retained?: ReadonlySet<ts.ImportSpecifier | ts.ExportSpecifier>,
	) {
		const hasDifferentType = (name: string | undefined) =>
			binding === '@octanejs/motion' && name === 'MotionConfigContext';
		const check = (site: ts.Node, name?: string, needsType = false) => {
			if (binding === '@octanejs/motion' && name === 'useIsPresent') {
				this.note(
					MOTION_PRESENCE_OWNER,
					'error',
					site,
					'`@octanejs/motion` useIsPresent requires an explicit RetainedPresence owner. Review and migrate the owner manually before changing this import.',
				);
				return false;
			}
			const missingType = needsType && hasDifferentType(name);
			if (name !== undefined && available.has(name) && !missingType) return true;
			this.note(
				RULE.binding,
				'error',
				site,
				name === undefined
					? `\`${binding}\` exposes a subset of the original module. Import specific supported exports before migrating this reference.`
					: missingType
						? `\`${binding}\` does not export the React Motion \`${name}\` type. Review the context fields before migrating this reference.`
						: `\`${binding}\` has no \`${name}\` export.`,
			);
			return false;
		};
		const checkNamed = (elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) => {
			if (!elements.length) return check(node);
			let supported = true;
			for (const element of elements) {
				if (retained?.has(element)) continue;
				const name = (element.propertyName ?? element.name).text;
				// A re-export can expose both the type and the value to another module.
				const typeUse =
					hasDifferentType(name) &&
					(ts.isExportSpecifier(element)
						? element
						: this.localUses(element.name).find(
								(ref) =>
									ts.isPartOfTypeNode(ref) ||
									ts.isExportSpecifier(ref.parent) ||
									ts.isExportAssignment(ref.parent),
							));
				if (!check(typeUse || element, name, !!typeUse)) supported = false;
			}
			return supported;
		};
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			if (!clause) return check(node);
			if (clause.name) return check(clause.name, 'default');
			const bindings = clause.namedBindings;
			if (!bindings) return check(node);
			if (ts.isNamedImports(bindings)) return checkNamed(bindings.elements);
			if ((this.source.includes('eval') || this.source.includes('\\u')) && hasEval(this.sf))
				return check(bindings);
			return this.localUses(bindings.name).every((ref) => {
				const parent = ref.parent;
				if (ts.isPropertyAccessExpression(parent) && parent.expression === ref)
					return check(
						parent.name,
						parent.name.text,
						ts.isPartOfTypeNode(parent.name) || ts.isExportAssignment(parent.parent),
					);
				if (ts.isQualifiedName(parent) && parent.left === ref)
					return check(
						parent.right,
						parent.right.text,
						ts.isPartOfTypeNode(parent.right) || ts.isImportEqualsDeclaration(parent.parent),
					);
				if (
					ts.isElementAccessExpression(parent) &&
					parent.expression === ref &&
					ts.isStringLiteralLike(parent.argumentExpression)
				)
					return check(parent.argumentExpression, parent.argumentExpression.text);
				return check(ref);
			});
		}
		if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause))
			return checkNamed(node.exportClause.elements);
		if (ts.isImportTypeNode(node)) {
			let name = node.qualifier;
			while (name && ts.isQualifiedName(name)) name = name.left;
			if (name) return check(name, name.text, !node.isTypeOf);
		}
		return check(node);
	}

	/**
	 * The new spelling of an import specifier, or null to keep it.
	 */
	resolve(specifier: string) {
		let next = this.resolved.get(specifier);
		if (next === undefined) {
			next = this.options.resolveSpecifier?.(specifier) ?? null;
			this.resolved.set(specifier, next);
		}
		return next;
	}

	/**
	 * `declare module 'react' { namespace JSX { … } }` types custom elements,
	 * which Octane reads from `octane/jsx-runtime`'s JSX namespace. Anything
	 * else it adds patches React's own types, which Octane does not use.
	 */
	rewriteAugmentation(node: ts.ModuleDeclaration, specifier: ts.StringLiteral) {
		const statements = node.body && ts.isModuleBlock(node.body) ? node.body.statements : [];
		if (
			statements.length > 0 &&
			statements.every((s) => ts.isModuleDeclaration(s) && s.name.getText(this.sf) === 'JSX')
		) {
			this.count(RULE.import);
			this.augments = true;
			return this.replaceSpecifier(node, specifier, 'octane/jsx-runtime');
		}
		this.note(
			RULE.unsupported,
			'warning',
			node,
			`This augments React's own types, which Octane does not read; add what it declares to Octane's.`,
		);
		return null;
	}

	replaceSpecifier(node: ts.Node, specifier: ts.Expression, next: string) {
		const quote = this.source[specifier.getStart(this.sf)];
		return (
			this.span(node, node.getStart(this.sf), specifier.getStart(this.sf), PLAIN) +
			quote +
			next +
			quote +
			// The rest is emitted, not copied: `import('./x').T<import('react').U>`
			// has a nested specifier of its own.
			this.span(node, specifier.end, node.end, PLAIN)
		);
	}

	/**
	 * `import('react').ReactNode` in a type: the module, and a React type name
	 * Octane spells differently, follow the same map as static imports.
	 */
	rewriteImportType(node: ts.ImportTypeNode) {
		const argument = node.argument;
		if (!ts.isLiteralTypeNode(argument) || !ts.isStringLiteral(argument.literal)) return null;
		const specifier = argument.literal;
		const module = REACT_MODULES[specifier.text];
		const qualifier = node.qualifier;
		if (module === undefined) {
			if (
				!node.isTypeOf &&
				qualifier &&
				routerLoadContext(specifier.text, firstQualifiedName(qualifier).text) &&
				this.resolve(specifier.text) === '@octanejs/remix-router'
			)
				return null;
			return this.rewriteSpecifier(node, specifier);
		}
		if (
			qualifier &&
			firstQualifiedName(qualifier).text === 'Touch' &&
			(specifier.text === 'react-dom' ||
				(specifier.text === 'react' &&
					(node.attributes || node.isTypeOf || ts.isQualifiedName(qualifier))))
		) {
			this.reportRetainedTouchType(
				specifier.text,
				node,
				node.isTypeOf,
				ts.isQualifiedName(qualifier),
			);
			return null;
		}
		const name = qualifier && ts.isIdentifier(qualifier) ? qualifier.text : null;
		let missingValue = false;
		if (specifier.text === 'react' && node.isTypeOf && qualifier) {
			let value = qualifier;
			while (ts.isQualifiedName(value)) value = value.left;
			const retained = mapReactImport('react', value.text, true)?.module === 'react';
			if (retained) return null;
			if (!hasOctaneValue(value.text)) {
				missingValue = true;
				this.note(
					REACT_TYPE_PROJECTION,
					'error',
					value,
					`Octane has no value export \`${value.text}\`.`,
				);
			}
		}
		if (specifier.text === 'react' && !node.isTypeOf) {
			const event = this.nativeEventType(node, name);
			if (event !== undefined) {
				if (event !== null) this.count(RULE.import);
				return event;
			}
		}
		this.count(RULE.import);
		const renamed =
			name === null || missingValue
				? null
				: mapQualifiedType(name, specifier.text, node.isTypeOf, node.typeArguments?.length ?? 0);
		if (name !== null && renamed === null && !missingValue) {
			const unresolvedProjection = specifier.text === 'react' && !node.isTypeOf;
			this.note(
				unresolvedProjection ? REACT_TYPE_PROJECTION : RULE.unsupported,
				unresolvedProjection ? 'error' : 'warning',
				node,
				`Octane has no type \`${name}\`.`,
			);
		}
		const quote = this.source[specifier.getStart(this.sf)];
		const head =
			this.span(node, node.getStart(this.sf), specifier.getStart(this.sf), PLAIN) +
			quote +
			module +
			quote;
		if (!qualifier || renamed === null || renamed === name) {
			const type = head + this.span(node, specifier.end, node.end, PLAIN);
			return specifier.text === 'react' && !node.isTypeOf && this.isIntrinsicProps(node, name)
				? this.wrapIntrinsicProps(node, type)
				: type;
		}
		return (
			head +
			this.source.slice(specifier.end, qualifier.getStart(this.sf)) +
			renamed +
			this.span(node, qualifier.end, node.end, PLAIN)
		);
	}

	private retainedReactFactory(ref: ts.Identifier) {
		const call = ref.parent;
		if (
			!ts.isCallExpression(call) ||
			call.expression !== ref ||
			ts.isOptionalChain(call) ||
			call.typeArguments?.length
		)
			return false;
		const [tag, props, ...children] = call.arguments;
		if (
			!tag ||
			!ts.isStringLiteral(tag) ||
			props?.kind !== ts.SyntaxKind.NullKeyword ||
			!children.every(ts.isStringLiteral)
		)
			return false;
		let value: ts.Expression = call;
		while (ts.isParenthesizedExpression(value.parent)) value = value.parent;
		const direct = value.parent;
		const block =
			ts.isReturnStatement(direct) &&
			ts.isBlock(direct.parent) &&
			direct.parent.statements.length === 1
				? direct.parent
				: null;
		const callback = block ? block.parent : direct;
		if (
			!ts.isArrowFunction(callback) ||
			callback.body !== (block ?? value) ||
			callback.parameters.length ||
			callback.type ||
			callback.typeParameters?.length ||
			callback.modifiers?.length
		)
			return false;
		const property = callback.parent;
		if (
			!ts.isPropertyAssignment(property) ||
			property.initializer !== callback ||
			!ts.isIdentifier(property.name) ||
			property.name.text === '__proto__' ||
			property.parent.properties.length !== 1
		)
			return false;
		const expression = property.parent.parent;
		const attribute = expression.parent;
		if (
			!ts.isJsxExpression(expression) ||
			expression.dotDotDotToken ||
			!ts.isJsxAttribute(attribute) ||
			attribute.initializer !== expression ||
			!ts.isIdentifier(attribute.name) ||
			attribute.name.text !== 'props'
		)
			return false;
		const island = attribute.parent.parent;
		if (!ts.isJsxSelfClosingElement(island) || island.attributes.properties.length !== 2)
			return false;
		const component = island.attributes.properties.find((item) => item !== attribute);
		if (
			!component ||
			!ts.isJsxAttribute(component) ||
			!ts.isIdentifier(component.name) ||
			component.name.text !== 'component' ||
			!component.initializer ||
			!ts.isJsxExpression(component.initializer) ||
			!component.initializer.expression
		)
			return false;
		const named = (id: ts.Node) => {
			if (!ts.isIdentifier(id)) return;
			const decl = this.declarationOf(id);
			const entry = decl && this.imports.get(decl);
			if (
				decl &&
				ts.isImportSpecifier(decl) &&
				entry &&
				!entry.typeOnly &&
				!decl.parent.parent.parent.attributes
			)
				return entry;
		};
		const bridge = named(island.tagName);
		const owner = named(component.initializer.expression);
		return (
			!!bridge &&
			!!owner &&
			nativeReactCompat(bridge.module, bridge.imported) &&
			this.options.retainedReactBridgeComponent?.(bridge.module, owner.module, owner.imported) ===
				true
		);
	}

	private retainedReactFactoryImport(element: ts.ImportSpecifier) {
		const binding = this.imports.get(element);
		if (
			binding?.module !== 'react' ||
			binding.imported !== 'createElement' ||
			binding.typeOnly ||
			element.parent.parent.parent.attributes ||
			this.target !== 'tsrx' ||
			!this.hasReactBridge ||
			!this.options.retainedReactBridgeComponent ||
			!this.options.originalReact ||
			hasEval(this.sf)
		)
			return false;
		const refs = this.localUses(element.name).filter((ref) => !inTypeNode(ref));
		return refs.length > 0 && refs.every((ref) => this.retainedReactFactory(ref));
	}

	/**
	 * Fill each React import placeholder. The first one carries every Octane
	 * import the module needs, the module's own specifiers first; the others
	 * disappear with their line.
	 */
	finishImports(code: string) {
		const imports: Map<
			string,
			Map<string, { name: string; local: string; typeOnly: boolean }>
		> = new Map();
		const add = (module: string, name: string, local: string, typeOnly: boolean) => {
			let names = imports.get(module);
			if (!names) imports.set(module, (names = new Map()));
			const existing = names.get(`${name} ${local}`);
			if (existing) existing.typeOnly &&= typeOnly;
			else names.set(`${name} ${local}`, { name, local, typeOnly });
		};
		/** React specifiers with no Octane export stay on React, for a person. */
		const kept = new Map<string, string[]>();
		const typeNamespaces: string[] = [];
		/** Locals of React's `jsx` factories, which a JSX runtime consumer calls. */
		const factories: string[] = [];
		let retainsCreateElement = false;
		for (const node of this.importSlots) {
			const module = (node.moduleSpecifier as ts.StringLiteral).text;
			const clause = node.importClause;
			if (!clause) continue;
			const bindings = clause.namedBindings;
			const namespace =
				clause.name?.text ??
				(bindings && ts.isNamespaceImport(bindings) ? bindings.name.text : null);
			// Members the rewrite could not map keep the namespace alive.
			if (namespace && this.retainedTypeNamespaces.has(clause)) {
				if (node.attributes) {
					typeNamespaces.push(node.getText(this.sf));
					continue;
				}
				// A static type query can follow a value chain that an import() type cannot.
				typeNamespaces.push(
					clause.name && bindings && ts.isNamedImports(bindings)
						? this.source.slice(node.getStart(this.sf), clause.name.end) +
								this.source.slice(clause.end, node.end).replace(/^from\b/, ' from')
						: node.getText(this.sf),
				);
			} else if (namespace && this.used.has(namespace)) {
				add(REACT_MODULES[module], '*', namespace, false);
			}
			if (!bindings || !ts.isNamedImports(bindings)) continue;
			for (const element of bindings.elements) {
				const local = element.name.text;
				const imported = (element.propertyName ?? element.name).text;
				let typeOnly = clause.isTypeOnly || element.isTypeOnly;
				let typeReferences = false;
				let unsupportedTouchUse = false;
				if (module === 'react' && imported === 'Touch' && !node.attributes && this.isTypeScript()) {
					// A type query still needs a value export, which Touch does not have.
					const references = this.localUses(element.name);
					typeReferences =
						references.length > 0 &&
						references.every(
							(ref) => ts.isPartOfTypeNode(ref) || ts.isTypeOnlyExportDeclaration(ref.parent),
						);
					unsupportedTouchUse = references.some(needsTouchValueOrNamespace);
					if (!unsupportedTouchUse) typeOnly ||= typeReferences;
				}
				if (!this.used.has(local) && !typeReferences) continue;
				if (imported === 'createElement' && this.retainedReactFactoryImport(element)) {
					add(module, imported, local, false);
					retainsCreateElement ||= local === 'createElement';
					continue;
				}
				const mapped = unsupportedTouchUse ? null : mapReactImport(module, imported, typeOnly);
				if (mapped) {
					// A name read only in types imports as a type, which bundlers elide.
					add(mapped.module, mapped.name, local, typeOnly || !this.valueUses.has(local));
					continue;
				}
				if (/^react\/jsx-(?:dev-)?runtime$/.test(module) && /^jsx(?:s|DEV)?$/.test(imported)) {
					add('octane', 'createElement', 'createElement', false);
					factories.push(local);
					continue;
				}
				this.note(
					RULE.unsupported,
					'error',
					element,
					UNSUPPORTED_VALUES[imported] ??
						`\`${imported}\` from '${module}' has no Octane equivalent.`,
				);
				if (unsupportedTouchUse && clause.isTypeOnly) {
					const binding = imported === local ? local : `${imported} as ${local}`;
					typeNamespaces.push(
						`import type { ${binding} } from ${this.quote}${module}${this.quote};`,
					);
					continue;
				}
				const spec =
					(typeOnly ? 'type ' : '') + (imported === local ? local : `${imported} as ${local}`);
				kept.set(module, [...(kept.get(module) ?? []), spec]);
			}
		}
		const jsxFactory =
			retainsCreateElement && factories.length > 0
				? this.require('octane', 'createElement', false)
				: 'createElement';
		if (jsxFactory !== 'createElement')
			imports.get('octane')?.delete('createElement createElement');
		for (const [module, names] of this.added) {
			for (const [name, { local, typeOnly }] of names) add(module, name, local, typeOnly);
		}

		const lines: string[] = typeNamespaces;
		const quote = (module: string) => this.quote + module + this.quote;
		for (const [module, names] of imports) {
			const specs = [...names.values()];
			for (const { name, local } of specs) {
				if (name === '*') lines.push(`import * as ${local} from ${quote(module)};`);
			}
			const named = specs.filter(({ name }) => name !== '*');
			if (named.length === 0) continue;
			const allTypes = named.every(({ typeOnly }) => typeOnly);
			const list = named.map(
				({ name, local, typeOnly }) =>
					(typeOnly && !allTypes ? 'type ' : '') + (name === local ? name : `${name} as ${local}`),
			);
			lines.push(`import ${allTypes ? 'type ' : ''}{ ${list.join(', ')} } from ${quote(module)};`);
		}
		for (const [module, specs] of kept)
			lines.push(`import { ${specs.join(', ')} } from ${quote(module)};`);
		if (factories.length > 0) {
			// React's runtime takes the key apart from the props; Octane's
			// `createElement` reads it from them.
			const params = this.isTypeScript()
				? `type: Parameters<typeof ${jsxFactory}>[0], props: Record<string, unknown>, key?: string | number`
				: 'type, props, key';
			const [first, ...rest] = factories;
			lines.push(
				`function ${first}(${params}) {`,
				`${this.indentUnit}return ${jsxFactory}(type, key === undefined ? props : { ...props, key });`,
				'}',
				...rest.map((local) => `const ${local} = ${first};`),
			);
		}

		if (this.intrinsicPropsHelper) {
			lines.push(
				`type ${this.intrinsicPropsHelper}<Props> = {`,
				`${this.indentUnit}[K in keyof Props]: K extends 'className' ? string | undefined`,
				`${this.indentUnit}${this.indentUnit}: K extends 'style' ? import(${quote('octane')}).CSSProperties | undefined : Props[K];`,
				'};',
			);
		}

		// In a script, `declare module` declares the module instead of adding to
		// it: a module whose only import was `import 'react'` stays a module, and
		// a script with a retargeted augmentation becomes one.
		if (
			lines.length === 0 &&
			(this.importSlots.length > 0 || this.augments) &&
			!this.otherModuleSyntax()
		) {
			lines.push('export {};');
		}
		if (this.importSlots.length === 0) {
			if (lines.length === 0) return code;
			const at = this.insertionPoint(code);
			return code.slice(0, at) + lines.join('\n') + '\n' + code.slice(at);
		}
		this.count(RULE.import);
		return code.replace(
			/\u0000IMPORT(\d+)\u0000(\r?\n)?/g,
			(_, index: string, newline: string | undefined) =>
				index === '0' && lines.length > 0 ? lines.join('\n') + (newline ?? '') : '',
		);
	}

	/** Whether the module has an import or export besides its React imports. */
	otherModuleSyntax() {
		return this.sf.statements.some(
			(statement) =>
				(ts.isImportDeclaration(statement) && !this.importSlots.includes(statement)) ||
				ts.isImportEqualsDeclaration(statement) ||
				ts.isExportDeclaration(statement) ||
				ts.isExportAssignment(statement) ||
				(ts.canHaveModifiers(statement) &&
					ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)),
		);
	}

	/**
	 * Where new imports go when the module imported nothing from React: after
	 * the directive prologue and any leading comments.
	 */
	insertionPoint(code: string) {
		// Whole lines only: a shebang, blank lines, comments that end their
		// line, and directive lines. Anything inserted here starts a line, so
		// the Strong fallback can find its own directive line again. The
		// comment on an unported package's import stays with it.
		const prologue =
			/^(?:#![^\n]*\n)?(?:[ \t]*(?:\/\/(?! (?:No Octane port|Retained React import) of)[^\n]*|\/\*[\s\S]*?\*\/[ \t]*|(['"])use [a-z ]+\1;?[^\n]*)?\r?\n)*/.exec(
				code,
			);
		return prologue ? prologue[0].length : 0;
	}

	addStrongDirective(code: string) {
		this.count(RULE.strong);
		const at = this.insertionPoint(code);
		return code.slice(0, at) + '"use strong";\n' + (at === 0 ? '\n' : '') + code.slice(at);
	}

	addJsxPragma(code: string) {
		if (/@jsxImportSource\s+octane/.test(code)) return code;
		const replaced = code.replace(/@jsxImportSource\s+\S+/, '@jsxImportSource octane');
		return replaced !== code ? replaced : '/** @jsxImportSource octane */\n' + code;
	}

	// ---------------------------------------------------------------- APIs

	private checkServerStream(wait: ts.AwaitExpression) {
		const originalServer = this.options.originalReactServerEntry;
		if (
			originalServer &&
			unreadServerStream(
				wait,
				(id) => this.declarationOf(id),
				(id) => this.localUses(id),
				originalServer,
			) &&
			!hasEval(this.sf)
		)
			this.note(
				RULE.serverRender,
				'warning',
				wait,
				"Octane's renderToReadableStream can wait for a reader when it writes deferred output. Start reading before awaiting allReady, or use prerender for fully resolved HTML.",
			);
	}

	rewriteMember(node: ts.PropertyAccessExpression) {
		// `<Ctx.Provider value>` is `<Ctx value>` in Octane, as in React 19.
		const tag = node.parent;
		const isTag =
			(ts.isJsxOpeningElement(tag) ||
				ts.isJsxClosingElement(tag) ||
				ts.isJsxSelfClosingElement(tag)) &&
			tag.tagName === node;
		if (isTag && this.hasReactBridge && this.reactCompatTag(tag.tagName)) {
			// The project compiler recognizes named imports when transporting descriptor children.
			return this.require(this.importOf(node.expression)!.module, node.name.text, false);
		}
		// So is `const P = C.Provider`; a member of the provider (`C.Provider.x`)
		// or a write to it stays.
		const isValue =
			!isTag &&
			!(ts.isPropertyAccessExpression(tag) && tag.expression === node) &&
			!(ts.isBinaryExpression(tag) && tag.left === node);
		if (
			node.name.text === 'Provider' &&
			(isTag || isValue) &&
			this.isContext(node.expression, node)
		) {
			if (!ts.isJsxClosingElement(tag)) {
				let value: ts.Expression = node;
				while (isWrapper(value.parent) && value.parent.expression === value) value = value.parent;
				const declaration = value.parent;
				const topLevelInitializer =
					ts.isVariableDeclaration(declaration) &&
					declaration.initializer === value &&
					ts.isVariableDeclarationList(declaration.parent) &&
					ts.isVariableStatement(declaration.parent.parent) &&
					declaration.parent.parent.parent === this.sf;
				const change =
					(isTag || topLevelInitializer) && ts.isIdentifier(node.expression)
						? this.localProviderReadChange(
								node.expression,
								topLevelInitializer && declaration.parent.declarations[0] === declaration
									? declaration.parent.parent
									: undefined,
							)
						: undefined;
				if (change)
					this.note(
						CONTEXT_PROVIDER_GETTER,
						'error',
						node,
						`Replacing this React context Provider read can skip an authored ${change}. Review the custom Provider before migrating it.`,
					);
				this.count(RULE.provider);
			}
			return this.emit(node.expression, PLAIN);
		}
		const reactMember = this.checkReactNamespaceMember(node, node.name.text);
		if (reactMember !== undefined) {
			if (!reactMember) return null;
			this.count(RULE.import);
			return this.require(reactMember.module, reactMember.name, false);
		}
		const member = this.rewritePackageMember(node.expression, node.name, 'error');
		if (member !== null) return member;
		// event.nativeEvent: Octane events are already native.
		if (node.name.text === 'nativeEvent' && this.isEventParameter(node.expression)) {
			this.count(RULE.eventObject);
			return this.emit(node.expression, PLAIN);
		}
		if (node.name.text === 'target' && this.targetsControl(node.expression)) {
			this.count(RULE.eventObject);
			return this.emit(node.expression, PLAIN) + '.currentTarget';
		}
		return null;
	}

	private checkReactNamespaceMember(
		node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
		name: string,
	) {
		const namespace = this.importOf(node.expression);
		if (!namespace?.namespace || !(namespace.module in REACT_MODULES)) return;
		const mapped = mapReactImport(namespace.module, name, false);
		if (!mapped) {
			this.used.add(namespace.local);
			this.note(
				RULE.unsupported,
				'error',
				node,
				UNSUPPORTED_VALUES[name] ?? `\`${node.getText(this.sf)}\` has no Octane equivalent.`,
			);
			return null;
		}
		return mapped;
	}

	/**
	 * Whether `node` names a global namespace React's types declare, such as
	 * `React` in `React.ReactNode` written without an import.
	 */
	isGlobalNamespace(node: ts.EntityName, name: string) {
		return (
			ts.isIdentifier(node) &&
			node.text === name &&
			!this.checker.resolveName(name, node, ts.SymbolFlags.Namespace, false)
		);
	}

	isReactNamespace(node: ts.EntityName): boolean {
		const entry = this.importOf(node);
		return entry
			? entry.namespace && entry.module === 'react'
			: this.isGlobalNamespace(node, 'React');
	}

	private reportRetainedTouchType(module: string, node: ts.Node, query: boolean, nested: boolean) {
		const message =
			module === 'react-dom'
				? "`Touch` from 'react-dom' stays on React DOM. Octane only maps the type from 'react'."
				: query
					? 'Octane has no Touch value for this type query.'
					: nested
						? 'Octane has no Touch namespace for this type reference.'
						: null;
		if (message) this.note(RULE.unsupported, 'warning', node, message);
	}

	rewriteQualifiedType(node: ts.QualifiedName) {
		const member = this.rewritePackageMember(node.left, node.right, 'warning');
		if (member !== null) return member;
		const namespace = this.importOf(node.left);
		if (
			namespace
				? !namespace.namespace || !(namespace.module in REACT_MODULES)
				: !this.isGlobalNamespace(node.left, 'React')
		) {
			return null;
		}
		if (
			ts.isIdentifier(node.left) &&
			node.right.text === 'Touch' &&
			(!namespace || namespace.module === 'react-dom' || namespace.module === 'react')
		) {
			const declaration = this.declarationOf(node.left);
			if (!namespace && declaration) return null;
			const clause =
				declaration && (ts.isNamespaceImport(declaration) ? declaration.parent : declaration);
			const importClause = clause && ts.isImportClause(clause) ? clause : null;
			if (!namespace || importClause) {
				let access = node;
				while (ts.isQualifiedName(access.parent) && access.parent.left === access)
					access = access.parent;
				const query = isValueTypeQuery(access);
				const nested = access !== node;
				const attributes = importClause?.parent.attributes;
				if (
					query ||
					(ts.isTypeReferenceNode(access.parent) &&
						(namespace?.module === 'react-dom' || nested || attributes))
				) {
					this.reportRetainedTouchType(namespace?.module ?? 'react', node, query, nested);
					if (importClause) this.retainedTypeNamespaces.add(importClause);
					return node.getText(this.sf);
				}
			}
		}
		let queried: ts.QualifiedName = node;
		if (namespace?.module === 'react') {
			while (ts.isQualifiedName(queried.parent) && queried.parent.left === queried)
				queried = queried.parent;
		}
		if (ts.isTypeQueryNode(queried.parent) && queried.parent.exprName === queried) {
			const name = node.right.text;
			const mapped = mapReactImport(namespace?.module ?? 'react', name, true);
			if (mapped?.module === 'react') {
				if (!namespace) return null;
				const declaration = ts.isIdentifier(node.left) ? this.declarationOf(node.left) : null;
				const clause =
					declaration && (ts.isNamespaceImport(declaration) ? declaration.parent : declaration);
				if (clause && ts.isImportClause(clause) && (queried !== node || clause.parent.attributes)) {
					this.retainedTypeNamespaces.add(clause);
					return node.getText(this.sf);
				}
				this.count(RULE.import);
				return this.require(mapped.module, mapped.name, true);
			}
			if (namespace?.module === 'react' && !hasOctaneValue(name)) {
				this.note(REACT_TYPE_PROJECTION, 'error', node, `Octane has no value export \`${name}\`.`);
				return null;
			}
		}
		const name = mapQualifiedType(
			node.right.text,
			namespace?.module ?? 'react',
			ts.isTypeQueryNode(node.parent),
			ts.isTypeReferenceNode(node.parent) ? (node.parent.typeArguments?.length ?? 0) : 0,
		);
		if (!name) {
			if (namespace) this.used.add(namespace.local);
			const unresolvedProjection =
				namespace?.module === 'react' && ts.isTypeReferenceNode(node.parent);
			this.note(
				unresolvedProjection ? REACT_TYPE_PROJECTION : RULE.unsupported,
				unresolvedProjection ? 'error' : 'warning',
				node,
				`Octane has no type \`${node.getText(this.sf)}\`.`,
			);
			return null;
		}
		this.count(RULE.import);
		return this.require('octane', name, true);
	}

	rewriteTypeReference(
		node: ts.TypeReferenceNode | ts.ExpressionWithTypeArguments,
		name: ts.EntityName | ts.Expression,
	) {
		if (ts.isExpressionWithTypeArguments(node)) {
			const root = typeHeritageRoot(node);
			const entry = root && this.importOf(root);
			const member = root && directMember(root);
			if (root && entry && member && (entry.module === 'react' || entry.module === 'react-dom')) {
				if (entry.namespace && member.text === 'Touch' && member.parent !== name) {
					const decl = this.declarationOf(root);
					const clause = decl && (ts.isNamespaceImport(decl) ? decl.parent : decl);
					if (clause && ts.isImportClause(clause)) {
						this.reportRetainedTouchType(entry.module, member, false, true);
						this.retainedTypeNamespaces.add(clause);
						return name.getText(this.sf) + this.span(node, name.end, node.end, PLAIN);
					}
				}
				if (entry.module === 'react' && entry.imported === 'Touch') {
					this.used.add(entry.local);
					return name.getText(this.sf) + this.span(node, name.end, node.end, PLAIN);
				}
			}
		}

		// Type heritage parses a qualified name as a property access expression.
		if (
			ts.isExpressionWithTypeArguments(node) &&
			ts.isPartOfTypeNode(node) &&
			ts.isPropertyAccessExpression(name) &&
			!name.questionDotToken &&
			ts.isIdentifier(name.expression) &&
			name.name.text === 'Touch'
		) {
			const receiver = name.expression;
			const entry = this.importOf(receiver);
			const declaration = this.declarationOf(receiver);
			if (entry?.namespace && (entry.module === 'react' || entry.module === 'react-dom')) {
				const clause =
					declaration && (ts.isNamespaceImport(declaration) ? declaration.parent : declaration);
				if (
					clause &&
					ts.isImportClause(clause) &&
					(clause.parent.attributes || entry.module === 'react-dom')
				) {
					this.reportRetainedTouchType(entry.module, name, false, false);
					this.retainedTypeNamespaces.add(clause);
					return name.getText(this.sf) + this.span(node, name.end, node.end, PLAIN);
				}
			}
			if (
				(entry?.namespace && entry.module === 'react') ||
				(!entry &&
					!declaration &&
					this.isGlobalNamespace(receiver, 'React') &&
					ts.isExternalModule(this.sf))
			) {
				this.count(RULE.import);
				return this.require('octane', 'Touch', true) + this.span(node, name.end, node.end, PLAIN);
			}
		}

		// The global `JSX` namespace React's types declared is Octane's export.
		if (ts.isQualifiedName(name) && this.isGlobalNamespace(name.left, 'JSX'))
			this.require('octane', 'JSX', true);
		const imported = this.reactTypeName(name);
		const event = this.nativeEventType(node, imported);
		if (event) {
			this.count(RULE.import);
			return event;
		}
		if (!imported || !this.isIntrinsicProps(node, imported)) return null;
		// Heritage parses a namespace as a property access, but its base is still a type.
		let base: string;
		if (ts.isIdentifier(name)) {
			this.used.add(name.text);
			base = name.getText(this.sf);
		} else {
			base = ts.isExternalModule(this.sf)
				? this.require('octane', imported, true)
				: `import(${this.quote}octane${this.quote}).${imported}`;
		}
		return this.wrapIntrinsicProps(node, base + this.span(node, name.end, node.end, PLAIN));
	}

	reactTypeName(name: ts.EntityName | ts.Expression) {
		if (ts.isQualifiedName(name)) return this.isReactNamespace(name.left) ? name.right.text : null;
		if (ts.isPropertyAccessExpression(name))
			return ts.isIdentifier(name.expression) && this.isReactNamespace(name.expression)
				? name.name.text
				: null;
		const entry = this.importOf(name);
		return entry?.module === 'react' ? entry.imported : null;
	}

	isIntrinsicProps(node: ts.NodeWithTypeArguments, name: string | null) {
		const tag = node.typeArguments?.[0];
		if (!tag || !name || !/^ComponentProps(?:WithRef|WithoutRef)?$/.test(name)) return false;
		const type = this.checker.getTypeFromTypeNode(tag);
		return type.isStringLiteral() && isDOMTag(type.value);
	}

	/** Keep React wrappers' string class and spreadable style while forwarding native host props. */
	wrapIntrinsicProps(node: ts.NodeWithTypeArguments, props: string) {
		if (!ts.isExternalModule(this.sf)) {
			// An import or a top-level helper would change the script's global declarations.
			const base = `globalThis.Omit<${props}, 'className' | 'style'>`;
			const fields = `globalThis.Partial<{ className: string | undefined; style: import(${this.quote}octane${this.quote}).CSSProperties | undefined }>`;
			return ts.isExpressionWithTypeArguments(node)
				? `${base}, ${fields}`
				: `(${base} & ${fields})`;
		}
		if (!this.intrinsicPropsHelper) {
			let helper = 'ReactDOMProps';
			while (this.declared.has(helper) || this.readsGlobal(helper)) helper += '_';
			this.intrinsicPropsHelper = helper;
		}
		return `${this.intrinsicPropsHelper}<${props}>`;
	}

	rewriteCall(node: ts.CallExpression) {
		if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0]) {
			const [specifier] = node.arguments;
			const mapped = ts.isStringLiteral(specifier) ? REACT_MODULES[specifier.text] : undefined;
			if (mapped === undefined) return this.rewriteSpecifier(node, specifier);
			this.count(RULE.import);
			return this.replaceSpecifier(node, specifier, mapped);
		}
		if (
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === 'render' &&
			node.arguments.length === 1
		) {
			const receiver = skipParens(node.expression.expression);
			const root = ts.isIdentifier(receiver) ? this.constValue(receiver) : receiver;
			if (root && ts.isCallExpression(root) && this.calleeName(root.expression) === 'createRoot') {
				const rewritten = this.rewriteRootRender(node, node.arguments[0]);
				this.checkLocalReactRoot(node, receiver, root, rewritten === null);
				return rewritten;
			}
		}
		const callee = this.callee(node.expression);
		// An Octane hook without a list already means "inferred".
		if (!callee || callee.module === 'octane') return null;
		const name = callee.name;
		if (name === 'useState' && callee.module === 'react' && node.arguments[0])
			this.checkInitializerResourceHints(node.arguments[0]);
		if (name === 'useSyncExternalStore' && this.strong && this.target === 'tsrx')
			return this.nativeSignalRead(node);
		if (name === 'forwardRef') return this.rewriteForwardRef(node);
		if (name === 'render' || name === 'hydrate') return this.rewriteLegacyRoot(node, name);
		if (name === 'hydrateRoot' && node.arguments.length === 2) {
			return this.rewriteRootRender(node, node.arguments[1]);
		}
		if (
			(name === 'renderToString' || name === 'renderToStaticMarkup') &&
			callee.module.startsWith('react-dom/server')
		) {
			if (node.arguments.length > 1) {
				this.note(
					BUFFERED_SSR_OPTIONS,
					'error',
					node,
					'Keep this buffered server render in React. Migrating the call can change when arguments are evaluated and which server options the renderer reads.',
				);
				return null;
			}
			if (node.arguments.length !== 1) return null;
			this.checkBufferedReactComponent(node, node.arguments[0], callee.module);
			// React returns the HTML; Octane returns `{ html, css }`.
			this.count(RULE.serverRender);
			return (
				(this.rewriteRootRender(node, node.arguments[0], true) ??
					this.span(node, node.getStart(this.sf), node.end, PLAIN)) + '.html'
			);
		}
		if (name === 'flushSync') {
			this.note(
				RULE.flushSync,
				'warning',
				node,
				"Octane's `flushSync` commits synchronously but leaves the commit's `useEffect`s queued, where React runs them before returning. If code after it reads what an effect did, use `useLayoutEffect` for that effect.",
			);
			if (
				callee.module === 'react-dom' &&
				!node.typeArguments?.length &&
				!ts.isOptionalChain(node) &&
				!(
					ts.isPropertyAccessExpression(node.expression) &&
					this.importOf(node.expression.expression)?.typeOnly
				)
			) {
				const [argument] = node.arguments;
				const value = argument && skipParens(argument);
				if (!value || (node.arguments.length === 1 && value.kind === ts.SyntaxKind.NullKeyword)) {
					// Older Octane versions need a callback even for a drain-only call.
					const close = node.getChildren(this.sf).at(-1);
					if (close?.kind === ts.SyntaxKind.CloseParenToken && close.getWidth(this.sf) > 0) {
						const start = (value ?? close).getStart(this.sf);
						return (
							this.span(node, node.getStart(this.sf), start, PLAIN) +
							'() => {}' +
							this.source.slice(value?.end ?? start, node.end)
						);
					}
				}
			}
			return null;
		}
		if (name in DEPENDENCY_HOOKS) {
			const depsIndex = DEPENDENCY_HOOKS[name];
			if (callee.module === 'react' && node.arguments.length === depsIndex + 1)
				this.checkHookDependencyReads(node, node.arguments[depsIndex]);
			return this.rewriteDependencies(node, name);
		}
		return null;
	}

	private checkIntlProviderResources(tag: ts.JsxOpeningLikeElement) {
		if (!this.options.initializerResourceHint) return;
		// Provider admission already excludes spreads. JSX takes the last duplicate prop.
		const attribute = (name: string) =>
			tag.attributes.properties.findLast(
				(attr): attr is ts.JsxAttribute =>
					ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && attr.name.text === name,
			);
		const locale = attribute('locale')?.initializer;
		const expression = locale && ts.isJsxExpression(locale) ? locale.expression : locale;
		const value = expression && skipWrappers(expression);
		if (!value || !ts.isStringLiteralLike(value) || value.text !== '') return;
		const callback = attribute('onError');
		const handler = callback?.initializer;
		if (!callback || !handler || !ts.isJsxExpression(handler) || !handler.expression) return;
		const resource = this.intlCallbackResource(handler.expression);
		if (resource)
			this.note(
				RULE.bindings,
				'error',
				callback,
				`IntlProvider can call \`${resource.name}\` for an empty locale. The retained callback uses React DOM ${resource.hint} outside the original React server request. Move it into Octane-compiled code or retain the React provider.`,
			);
	}

	private intlCallbackResource(handler: ts.Expression) {
		const imported = this.directImportedValue(skipWrappers(handler))?.entry;
		if (!imported) return;
		const hint = this.options.initializerResourceHint?.(imported.module, imported.imported, true);
		if (hint) return { name: imported.imported, hint };
	}

	private checkIntlFactoryResources(setup: readonly ts.Statement[]) {
		if (
			!this.options.initializerResourceHint ||
			!this.options.reactIntlAdapter ||
			!this.options.automaticReactJsx
		)
			return;
		const firstConst = (statement: ts.Statement | undefined) => {
			if (!statement || !ts.isVariableStatement(statement)) return;
			const list = statement.declarationList;
			if (list.flags & ts.NodeFlags.Const && list.declarations.length === 1)
				return list.declarations[0];
		};
		const formatter = firstConst(setup[0]);
		if (!formatter || !ts.isIdentifier(formatter.name)) return;
		const factory = formatter.initializer && skipWrappers(formatter.initializer);
		if (
			!factory ||
			!ts.isCallExpression(factory) ||
			ts.isOptionalChain(factory) ||
			factory.arguments.length !== 1
		)
			return;
		const binding = this.directImportedValue(skipWrappers(factory.expression))?.entry;
		if (binding?.module !== 'react-intl' || binding.imported !== 'createIntl') return;
		const options = skipWrappers(factory.arguments[0]);
		if (!options || !ts.isObjectLiteralExpression(options)) return;
		const fields = new Map<string, ts.Expression>();
		for (const field of options.properties) {
			if (!field.name || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
			const key = field.name.text;
			if (key !== 'locale' && key !== 'messages' && key !== 'onError') return;
			if (fields.has(key)) return;
			if (ts.isPropertyAssignment(field)) fields.set(key, skipWrappers(field.initializer));
			else if (ts.isShorthandPropertyAssignment(field) && !field.objectAssignmentInitializer)
				fields.set(key, field.name);
			else return;
		}
		const locale = fields.get('locale');
		const handler = fields.get('onError');
		if (!locale || !ts.isStringLiteralLike(locale) || !handler) return;
		const messages = fields.get('messages');
		if (messages && (!ts.isObjectLiteralExpression(messages) || messages.properties.length)) return;
		if (!this.options.originalIntlFactory?.()) return;
		const resource = this.intlCallbackResource(handler);
		if (!resource) return;
		const report = (site: ts.Node, operation: string) =>
			this.note(
				RULE.bindings,
				'error',
				site,
				`${operation} can call \`${resource.name}\`. The retained callback uses React DOM ${resource.hint} outside the original React server request in standalone Octane SSR. Move it into Octane-compiled code or keep the formatting under React.`,
			);
		if (locale.text === '') {
			report(factory, 'createIntl with an empty locale');
			return;
		}
		if (!messages) return;
		const read = firstConst(setup[1]);
		const format = read?.initializer;
		const call = format && skipWrappers(format);
		if (
			!call ||
			!ts.isCallExpression(call) ||
			ts.isOptionalChain(call) ||
			call.arguments.length !== 1
		)
			return;
		const method = call.expression;
		if (
			!ts.isPropertyAccessExpression(method) ||
			method.name.text !== 'formatMessage' ||
			!ts.isIdentifier(method.expression) ||
			this.declarationOf(method.expression) !== formatter
		)
			return;
		const value = skipWrappers(call.arguments[0]);
		if (!ts.isObjectLiteralExpression(value)) return;
		const [id, extra] = value.properties;
		if (
			id &&
			!extra &&
			ts.isPropertyAssignment(id) &&
			(ts.isIdentifier(id.name) || ts.isStringLiteral(id.name)) &&
			id.name.text === 'id' &&
			ts.isStringLiteralLike(id.initializer) &&
			id.initializer.text
		)
			report(call, 'formatMessage with a missing translation');
	}

	private checkInitializerResourceHints(initializer: ts.Expression) {
		const resourceHint = this.options.initializerResourceHint;
		if (!resourceHint) return;
		const value = skipWrappers(initializer);
		const check = (callee: ts.Expression, site: ts.Node) => {
			callee = skipWrappers(callee);
			if (!ts.isIdentifier(callee)) return;
			const declaration = this.declarationOf(callee);
			const imported = declaration && this.imports.get(declaration);
			if (!imported || imported.typeOnly || imported.namespace) return;
			if (site !== initializer && ts.findAncestor(declaration, ts.isImportDeclaration)?.attributes)
				return;
			const hint = resourceHint(imported.module, imported.imported);
			if (hint)
				this.note(
					RULE.bindings,
					'error',
					site,
					`The initializer calls \`${imported.imported}\`, which uses React DOM ${hint} from plain TypeScript. Move the resource hint into Octane-compiled code so the server renderer can collect it.`,
				);
		};
		if (!ts.isArrowFunction(value) && !ts.isFunctionExpression(value)) {
			if (ts.isIdentifier(value)) check(value, initializer);
			return;
		}
		if (value.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return;
		if (ts.isFunctionExpression(value) && value.asteriskToken) return;
		// Follow eager expressions only. A returned callback or a lazy operand may never run.
		const visit = (node: ts.Node) => {
			if (isFunctionLike(node) || ts.isClassLike(node) || ts.isTypeNode(node)) return;
			if (ts.isConditionalExpression(node)) return visit(node.condition);
			if (ts.isOptionalChain(node)) return visit(node.expression);
			if (ts.isBinaryExpression(node)) {
				const kind = node.operatorToken.kind;
				if (
					kind === ts.SyntaxKind.AmpersandAmpersandToken ||
					kind === ts.SyntaxKind.BarBarToken ||
					kind === ts.SyntaxKind.QuestionQuestionToken ||
					kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
					kind === ts.SyntaxKind.BarBarEqualsToken ||
					kind === ts.SyntaxKind.QuestionQuestionEqualsToken
				)
					return visit(node.left);
			}
			if (ts.isCallExpression(node)) check(node.expression, node);
			ts.forEachChild(node, visit);
		};
		if (!ts.isBlock(value.body)) return visit(value.body);
		for (const statement of value.body.statements) {
			if (ts.isReturnStatement(statement)) {
				if (statement.expression) visit(statement.expression);
				break;
			}
			if (ts.isExpressionStatement(statement)) visit(statement.expression);
			else if (ts.isVariableStatement(statement)) {
				for (const { initializer } of statement.declarationList.declarations) {
					if (initializer) visit(initializer);
				}
			} else break;
		}
	}

	/** Publish an exclusive native host ref through the existing external-store hook. */
	private nativeRefState(statement: ts.VariableStatement) {
		const { declarationList } = statement;
		if (!(declarationList.flags & ts.NodeFlags.Const) || declarationList.declarations.length !== 1)
			return null;
		const [{ name, initializer, type: annotation }] = declarationList.declarations;
		if (
			annotation ||
			!ts.isArrayBindingPattern(name) ||
			name.elements.length !== 2 ||
			!initializer ||
			!ts.isCallExpression(initializer) ||
			initializer.questionDotToken ||
			initializer.arguments.length !== 1 ||
			initializer.arguments[0].kind !== ts.SyntaxKind.NullKeyword ||
			initializer.typeArguments?.length !== 1
		)
			return null;
		const hook = this.callee(initializer.expression);
		if (hook?.module !== 'react' || hook.name !== 'useState' || !this.options.automaticReactJsx)
			return null;
		const [value, setter] = name.elements;
		if (
			!ts.isBindingElement(value) ||
			!ts.isBindingElement(setter) ||
			!ts.isIdentifier(value.name) ||
			!ts.isIdentifier(setter.name) ||
			value.initializer ||
			setter.initializer ||
			value.dotDotDotToken ||
			setter.dotDotDotToken
		)
			return null;
		const refs = this.localUses(setter.name);
		if (refs.length !== 1) return null;
		const [ref] = refs;
		const expression = ref.parent;
		if (!ts.isJsxExpression(expression) || expression.expression !== ref) return null;
		const attribute = expression.parent;
		if (
			!ts.isJsxAttribute(attribute) ||
			attribute.initializer !== expression ||
			!ts.isIdentifier(attribute.name) ||
			attribute.name.text !== 'ref'
		)
			return null;
		const host = attribute.parent.parent;
		if (
			!ts.isIdentifier(host.tagName) ||
			!/^[a-z]/.test(host.tagName.text) ||
			host.attributes.properties.some(ts.isJsxSpreadAttribute)
		)
			return null;
		const owner = ts.findAncestor(statement, isFunctionLike);
		const output = ts.isJsxOpeningElement(host) ? host.parent : host;
		if (
			!owner ||
			!(
				ts.isFunctionDeclaration(owner) ||
				ts.isFunctionExpression(owner) ||
				ts.isArrowFunction(owner)
			) ||
			owner.body !== statement.parent ||
			owner.asteriskToken ||
			owner.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
			!this.isComponent(owner) ||
			nativeOutputOwner(output, () => false, {
				typeOf: (node) => this.typeOf(node),
				text: (node) => scalar(this.typeOf(node)),
			}) !== owner ||
			reads(owner, (name) => name.text === 'eval') ||
			this.lostComments(statement.getStart(this.sf), statement.end, '').length
		)
			return null;

		let binding = owner.name;
		if (!ts.isFunctionDeclaration(owner)) {
			const declaration = owner.parent;
			if (
				!ts.isVariableDeclaration(declaration) ||
				declaration.initializer !== owner ||
				!ts.isIdentifier(declaration.name) ||
				!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
			)
				return null;
			binding = declaration.name;
		}
		if (
			(binding && !this.localUses(binding).every(componentTagOrExport)) ||
			(owner.name &&
				owner.name !== binding &&
				!this.localUses(owner.name).every(componentTagOrExport))
		)
			return null;

		const fresh = (base: string) => {
			while (this.declared.has(base) || this.readsGlobal(base)) base += '_';
			this.declared.add(base);
			return base;
		};
		const factory = (this.nativeRefStoreFactory ??= fresh('createNativeRefStore'));
		const cell = fresh(value.name.text + 'RefStore');
		const memo = this.require('octane', 'useMemo', false);
		const read = this.require('octane', 'useSyncExternalStore', false);
		const type = this.emit(initializer.typeArguments[0], PLAIN);
		const line = '\n' + this.indentOf(statement);
		this.count(RULE.nativeRefState);
		return (
			`const ${cell} = ${memo}(() => ${factory}<${type}>(null));${line}` +
			`const ${value.name.getText(this.sf)} = ${read}(${cell}.subscribe, ${cell}.get, ${cell}.get);${line}` +
			`const ${setter.name.getText(this.sf)} = ${cell}.attach;`
		);
	}

	/** Replace only a direct render subscription to one native writable cell, with identical SSR and client reads. */
	nativeSignalRead(node: ts.CallExpression) {
		if (node.arguments.length !== 3 || node.questionDotToken || node.typeArguments) return null;
		const [subscribe, get, server] = node.arguments;
		const receiver = (fn: ts.Expression, method: 'subscribe' | 'get') => {
			if (
				!ts.isArrowFunction(fn) ||
				fn.modifiers ||
				fn.type ||
				fn.typeParameters ||
				!ts.isCallExpression(fn.body)
			)
				return null;
			const call = fn.body;
			const member = call.expression;
			if (
				call.typeArguments ||
				call.questionDotToken ||
				!ts.isPropertyAccessExpression(member) ||
				member.questionDotToken ||
				member.name.text !== method ||
				!ts.isIdentifier(member.expression)
			)
				return null;
			const arity = method === 'get' ? 0 : 1;
			if (fn.parameters.length !== arity || call.arguments.length !== arity) return null;
			if (arity === 1) {
				const [parameter] = fn.parameters;
				const [argument] = call.arguments;
				if (
					!ts.isIdentifier(parameter.name) ||
					parameter.type ||
					parameter.initializer ||
					parameter.dotDotDotToken ||
					!ts.isIdentifier(argument) ||
					this.declarationOf(argument) !== parameter
				)
					return null;
			}
			return member.expression;
		};
		const signal = receiver(get, 'get');
		const watch = receiver(subscribe, 'subscribe');
		const ssr = receiver(server, 'get');
		if (!signal || !watch || !ssr || !this.constValue(signal)) return null;
		const decl = this.declarationOf(signal);
		if (this.declarationOf(watch) !== decl || this.declarationOf(ssr) !== decl) return null;
		const owner = ts.findAncestor(node, isFunctionLike);
		if (
			!owner ||
			!(
				ts.isFunctionDeclaration(owner) ||
				ts.isFunctionExpression(owner) ||
				ts.isArrowFunction(owner)
			) ||
			!this.isComponent(owner) ||
			!this.isWritableSignal(signal)
		)
			return null;
		if (this.lostComments(node.getStart(this.sf), node.end, '').length) return null;
		this.count(RULE.nativeSignal);
		return signal.text + '.get()';
	}

	usesSignalRuntime(node: ts.Node): boolean {
		if (ts.isImportDeclaration(node))
			return (
				!node.importClause &&
				ts.isStringLiteral(node.moduleSpecifier) &&
				SIGNAL_MODULES.has(node.moduleSpecifier.text)
			);
		// A value call keeps the import alive even if TypeScript elides type-only uses.
		if (ts.isCallExpression(node)) {
			const name = ts.isPropertyAccessExpression(node.expression)
				? node.expression.expression
				: node.expression;
			const binding = this.importOf(name);
			if (binding && !binding.typeOnly && SIGNAL_MODULES.has(binding.module)) return true;
		}
		return ts.forEachChild(node, (child) => this.usesSignalRuntime(child) || undefined) === true;
	}

	isWritableSignal(signal: ts.Identifier) {
		const init = this.constValue(signal);
		if (init && ts.isCallExpression(init)) {
			const factory = this.importOf(init.expression);
			if (
				factory?.module === 'octane/signals' &&
				factory.imported === 'signal$' &&
				!factory.typeOnly
			)
				return true;
		}
		// The public type's identity distinguishes native handles from ordinary stores with get/subscribe.
		// Opting in would also subscribe unrelated render reads elsewhere in this module.
		if (!(this.hasSignalRuntime ??= this.usesSignalRuntime(this.sf))) return false;
		const resolved = this.projectType(signal);
		if (resolved?.type.getSymbol()?.name !== 'WritableSignal') return false;
		const file = this.options.types!.sourceFile;
		for (const stmt of file.statements) {
			if (
				!ts.isImportDeclaration(stmt) ||
				!ts.isStringLiteral(stmt.moduleSpecifier) ||
				stmt.moduleSpecifier.text !== 'octane/signals'
			)
				continue;
			const module = resolved.checker.getSymbolAtLocation(stmt.moduleSpecifier);
			const exported =
				module &&
				resolved.checker.getExportsOfModule(module).find((s) => s.name === 'WritableSignal');
			if (
				exported &&
				(exported.flags & ts.SymbolFlags.Alias
					? resolved.checker.getAliasedSymbol(exported)
					: exported) === resolved.type.getSymbol()
			)
				return true;
		}
		return false;
	}

	/**
	 * A render-local function has a fresh identity each time the component runs.
	 * Tracking that identity refreshes the handle on each render.
	 */
	freshHandleDependency(node: ts.CallExpression, name: string) {
		const [ref, factory] = node.arguments;
		const statement = node.parent;
		if (
			!this.strong ||
			name !== 'useImperativeHandle' ||
			node.questionDotToken ||
			ts.isSpreadElement(ref) ||
			!ts.isArrowFunction(factory) ||
			factory.modifiers?.length ||
			factory.parameters.length ||
			ts.isBlock(factory.body) ||
			!ts.isExpressionStatement(statement) ||
			!ts.isBlock(statement.parent) ||
			!isFunctionLike(statement.parent.parent)
		)
			return;
		const object = skipParens(factory.body);
		if (!ts.isObjectLiteralExpression(object) || object.properties.length !== 1) return;
		const [field] = object.properties;
		if (!ts.isShorthandPropertyAssignment(field) || field.objectAssignmentInitializer) return;
		const method = this.declarationOf(field.name);
		if (
			!method ||
			!ts.isFunctionDeclaration(method) ||
			method.parent !== statement.parent ||
			!method.body
		)
			return;
		const binding = method.name;
		if (
			!binding ||
			this.localUses(binding).some(
				(use) =>
					use !== field.name && !(ts.isCallExpression(use.parent) && use.parent.expression === use),
			) ||
			// TypeScript can bind a function and a same-named var to separate symbols.
			reads(
				statement.parent.parent,
				(id) =>
					id.text === 'eval' || (id !== binding && id.text === binding.text && declaresName(id)),
			)
		)
			return;
		return `[${field.name.getText(this.sf)}]`;
	}

	/** Prove the state record is never exposed and every update owns the dependency field. */
	private ownStateDependency(
		receiver: ts.Identifier,
		key: string,
		hook: ts.CallExpression,
		dependencies: ts.ArrayLiteralExpression,
		nestedRead: (member: ts.PropertyAccessExpression) => boolean | undefined,
	) {
		const state = this.declarationOf(receiver);
		if (
			!state ||
			!ts.isBindingElement(state) ||
			!ts.isIdentifier(state.name) ||
			state.initializer ||
			state.dotDotDotToken
		)
			return false;
		const tuple = state.parent;
		if (
			!ts.isArrayBindingPattern(tuple) ||
			tuple.elements.length !== 2 ||
			tuple.elements[0] !== state
		)
			return false;
		const setter = tuple.elements[1];
		const declaration = tuple.parent;
		if (
			!ts.isBindingElement(setter) ||
			!ts.isIdentifier(setter.name) ||
			setter.initializer ||
			setter.dotDotDotToken ||
			!ts.isVariableDeclaration(declaration) ||
			!declaration.initializer ||
			!fixedBinding(this.checker, receiver, hook) ||
			!initializedBefore(this.checker, receiver, hook) ||
			(/eval|\\u/.test(this.source) && hasEval(this.sf))
		)
			return false;
		const init = skipWrappers(declaration.initializer);
		if (
			!ts.isCallExpression(init) ||
			init.questionDotToken ||
			init.arguments.length !== 1 ||
			!ts.isIdentifier(init.expression) ||
			this.reactHook(init.expression) !== 'useState' ||
			this.options.originalReact === false ||
			[...this.imports.values()].some(
				(item) =>
					item.module === 'react' &&
					!item.typeOnly &&
					(item.namespace || item.imported === 'default'),
			)
		)
			return false;

		// A CommonJS import or dynamic import can expose React's mutable export object.
		const staticReactImports = this.sf.statements.filter(
			(statement) =>
				ts.isImportDeclaration(statement) &&
				ts.isStringLiteral(statement.moduleSpecifier) &&
				statement.moduleSpecifier.text === 'react',
		).length;
		const reactLoads = ts.preProcessFile(this.source, true, true).importedFiles;
		if (reactLoads.filter((entry) => entry.fileName === 'react').length !== staticReactImports)
			return false;

		const simpleName = (name: ts.Node) =>
			ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;

		const required = new Set([key]);
		const coerced = new Set<string>();
		const addField = (name: string | undefined) => {
			if (name === undefined || name === '__proto__') return false;
			required.add(name);
			return true;
		};
		const closed = renderUses(this.localUses(state.name)).every((use) => {
			const parent = use.parent;
			if (
				ts.isVariableDeclaration(parent) &&
				parent.initializer === use &&
				ts.isObjectBindingPattern(parent.name)
			) {
				return parent.name.elements.every((binding) => {
					const name = simpleName(binding.propertyName ?? binding.name);
					return (
						!binding.initializer &&
						!binding.dotDotDotToken &&
						ts.isIdentifier(binding.name) &&
						addField(name)
					);
				});
			}
			if (
				!ts.isPropertyAccessExpression(parent) ||
				parent.expression !== use ||
				!addField(parent.name.text)
			)
				return false;
			let value: ts.Expression = parent;
			while (isWrapper(value.parent)) value = value.parent;
			const outer = value.parent;
			if (
				ts.isPrefixUnaryExpression(outer) &&
				outer.operator !== ts.SyntaxKind.PlusPlusToken &&
				outer.operator !== ts.SyntaxKind.MinusMinusToken
			) {
				if (outer.operator !== ts.SyntaxKind.ExclamationToken) coerced.add(parent.name.text);
				return true;
			}
			if (
				ts.isTypeOfExpression(outer) ||
				ts.isVoidExpression(outer) ||
				(ts.isBinaryExpression(outer) &&
					(outer.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
						outer.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) ||
				(ts.isIfStatement(outer) && outer.expression === value) ||
				(ts.isJsxExpression(outer) && ts.isJsxAttribute(outer.parent)) ||
				outer === dependencies
			)
				return true;
			const coercesValue = nestedRead(parent);
			if (coercesValue === undefined) return false;
			if (coercesValue) coerced.add(parent.name.text);
			return true;
		});
		if (!closed) return false;

		const ownsFields = (expression: ts.Expression, prior?: ts.Identifier) => {
			const record = skipWrappers(expression);
			if (!ts.isObjectLiteralExpression(record)) return false;
			let firstField = 0;
			if (prior) {
				const [spread] = record.properties;
				const uses = this.localUses(prior);
				if (
					!spread ||
					!ts.isSpreadAssignment(spread) ||
					uses.length !== 1 ||
					uses[0] !== spread.expression
				)
					return false;
				firstField = 1;
			}
			const missing = new Set(prior ? [] : required);
			for (const field of record.properties.slice(firstField)) {
				if (!ts.isPropertyAssignment(field)) return false;
				const name = simpleName(field.name);
				if (name === undefined || name === '__proto__') return false;
				if (coerced.has(name) && !isPrimitiveLiteral(field.initializer)) return false;
				missing.delete(name);
			}
			return missing.size === 0;
		};
		const initializer = skipWrappers(init.arguments[0]);
		const birth = ts.isArrowFunction(initializer) ? initializer.body : initializer;
		if (
			(ts.isArrowFunction(initializer) &&
				(initializer.modifiers?.length || initializer.parameters.length)) ||
			ts.isBlock(birth) ||
			!ownsFields(birth)
		)
			return false;

		return this.localUses(setter.name).every((use) => {
			const call = use.parent;
			if (
				!ts.isCallExpression(call) ||
				call.expression !== use ||
				call.questionDotToken ||
				!ts.isExpressionStatement(call.parent) ||
				call.arguments.length !== 1
			)
				return false;
			const next = skipWrappers(call.arguments[0]);
			if (!ts.isArrowFunction(next)) return ownsFields(next);
			const [prior] = next.parameters;
			return (
				!next.modifiers?.length &&
				next.parameters.length === 1 &&
				ts.isIdentifier(prior.name) &&
				!prior.initializer &&
				!prior.dotDotDotToken &&
				!ts.isBlock(next.body) &&
				ownsFields(next.body, prior.name)
			);
		});
	}

	private ownDataDependency(
		member: ts.PropertyAccessExpression | ts.ElementAccessExpression,
		hook: ts.CallExpression,
		dependencies: ts.ArrayLiteralExpression,
		coercesValue: boolean,
		nestedRead: (member: ts.PropertyAccessExpression) => boolean | undefined,
	) {
		const receiver = skipWrappers(member.expression);
		const name = ts.isPropertyAccessExpression(member)
			? member.name
			: skipWrappers(member.argumentExpression);
		if (
			!ts.isStringLiteralLike(name) &&
			!(ts.isPropertyAccessExpression(member) && ts.isIdentifier(name))
		)
			return false;
		const key = name.text;
		if (key === '__proto__' || !ts.isIdentifier(receiver)) return false;
		if (this.ownStateDependency(receiver, key, hook, dependencies, nestedRead)) return true;
		const init = this.constValue(receiver);
		const object = init && skipWrappers(init);
		const owner = ts.findAncestor(hook, ts.isFunctionLike);
		if (
			!object ||
			!ts.isObjectLiteralExpression(object) ||
			!owner ||
			!fixedBinding(this.checker, receiver, hook) ||
			this.localUses(receiver).some((name) => !declaresName(name)) ||
			reads(owner, (name) => name.text === 'eval')
		)
			return false;
		// Spreads, computed names and accessors can redefine the property.
		let owns = false;
		for (const field of object.properties) {
			const name = field.name;
			if (
				!(ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name)) &&
				!(ts.isShorthandPropertyAssignment(field) && !field.objectAssignmentInitializer)
			)
				return false;
			if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name))) {
				// A numeric name can override the corresponding string name.
				if (coercesValue) return false;
				continue;
			}
			if (name.text !== key) continue;
			owns = true;
			if (
				coercesValue &&
				!(ts.isPropertyAssignment(field) && isPrimitiveLiteral(field.initializer))
			)
				return false;
		}
		return owns;
	}

	private copiesOwnGetter(spread: ts.SpreadAssignment, hook: ts.CallExpression) {
		let object = skipWrappers(spread.expression);
		// An inline operand can invoke a getter before the outer copy begins.
		if (
			ts.isObjectLiteralExpression(object) &&
			object.properties.some(
				(field) => ts.isSpreadAssignment(field) && this.copiesOwnGetter(field, hook),
			)
		)
			return true;
		if (ts.isIdentifier(object)) {
			const owner = ts.findAncestor(hook, ts.isFunctionLike);
			const init = this.constValue(object);
			if (
				!init ||
				!owner ||
				!fixedBinding(this.checker, object, hook) ||
				!initializedBefore(this.checker, object, hook) ||
				this.localUses(object).some((name) => !declaresName(name) && !inTypeNode(name)) ||
				reads(owner, (name) => name.text === 'eval')
			)
				return false;
			object = skipWrappers(init);
		}
		if (!ts.isObjectLiteralExpression(object)) return false;
		const overwritten = new Set<string>();
		for (let i = object.properties.length - 1; i >= 0; i--) {
			const field = object.properties[i];
			// A later setter preserves an existing getter for its key.
			if (ts.isSetAccessorDeclaration(field)) continue;
			if (ts.isGetAccessorDeclaration(field) && overwritten.size === 0) return true;
			const computed = field.name && ts.isComputedPropertyName(field.name);
			const name = computed ? skipWrappers(field.name.expression) : field.name;
			if (
				!name ||
				!(
					(!computed && ts.isIdentifier(name)) ||
					ts.isStringLiteralLike(name) ||
					ts.isNumericLiteral(name)
				)
			)
				return false;
			if (!computed && ts.isPropertyAssignment(field) && name.text === '__proto__') continue;
			if (ts.isGetAccessorDeclaration(field) && !overwritten.has(name.text)) return true;
			overwritten.add(name.text);
		}
		return false;
	}

	private checkHookDependencyReads(node: ts.CallExpression, deps: ts.Expression) {
		const list = skipWrappers(deps);
		if (!this.emitsTsrx || !ts.isArrayLiteralExpression(list)) return;
		type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression;
		type Read = Member | ts.SpreadAssignment;
		let memberReads: Map<Member, boolean> | undefined;
		const recordStateRead = (member: Member, coercesValue: boolean) => {
			memberReads?.set(member, coercesValue);
			return undefined;
		};
		const read = (
			expr: ts.Expression,
			visit: (member: Member, coercesValue: boolean) => Member | undefined,
			coercesValue = false,
		): Read | undefined => {
			const member = skipWrappers(expr);
			if (ts.isSpreadElement(member)) {
				const value = skipWrappers(member.expression);
				const stateProof = visit === recordStateRead;
				if (stateProof && !ts.isArrayLiteralExpression(value)) return;
				// A custom iterator can observe elements of a fresh array.
				return read(value, visit, coercesValue || stateProof);
			}
			if (ts.isArrayLiteralExpression(member)) {
				for (const item of member.elements) {
					const found = read(item, visit, coercesValue);
					if (found) return found;
				}
				return;
			}
			if (ts.isObjectLiteralExpression(member)) {
				for (const property of member.properties) {
					if (ts.isSpreadAssignment(property)) {
						if (visit !== recordStateRead && this.copiesOwnGetter(property, node)) return property;
						continue;
					}
					const name = property.name;
					if (name && ts.isComputedPropertyName(name)) {
						const found = read(name.expression, visit, true);
						if (found) return found;
					}
					// Method and accessor bodies are deferred. Outer coercion or iteration can read any field.
					if (ts.isPropertyAssignment(property)) {
						const found = read(property.initializer, visit, coercesValue);
						if (found) return found;
					}
				}
				return;
			}
			if (ts.isTemplateExpression(member)) {
				for (const span of member.templateSpans) {
					const found = read(span.expression, visit, true);
					if (found) return found;
				}
				return;
			}
			if (ts.isTypeOfExpression(member) || ts.isVoidExpression(member))
				return read(member.expression, visit);
			if (
				ts.isPrefixUnaryExpression(member) &&
				member.operator !== ts.SyntaxKind.PlusPlusToken &&
				member.operator !== ts.SyntaxKind.MinusMinusToken
			)
				return read(member.operand, visit, member.operator !== ts.SyntaxKind.ExclamationToken);
			if (ts.isConditionalExpression(member)) {
				const condition = skipWrappers(member.condition);
				if (condition.kind === ts.SyntaxKind.TrueKeyword)
					return read(member.whenTrue, visit, coercesValue);
				if (condition.kind === ts.SyntaxKind.FalseKeyword)
					return read(member.whenFalse, visit, coercesValue);
				return (
					read(condition, visit) ??
					read(member.whenTrue, visit, coercesValue) ??
					read(member.whenFalse, visit, coercesValue)
				);
			}
			if (ts.isBinaryExpression(member)) {
				const op = member.operatorToken.kind;
				// The left value is read and discarded. Only the right value reaches outer coercion.
				if (op === ts.SyntaxKind.CommaToken)
					return read(member.left, visit) ?? read(member.right, visit, coercesValue);
				// Strict comparison reads both operands and does not coerce either.
				if (
					op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
					op === ts.SyntaxKind.ExclamationEqualsEqualsToken
				)
					return read(member.left, visit) ?? read(member.right, visit);
				// Relational comparison can coerce either operand through user code.
				if (
					op === ts.SyntaxKind.LessThanToken ||
					op === ts.SyntaxKind.LessThanEqualsToken ||
					op === ts.SyntaxKind.GreaterThanToken ||
					op === ts.SyntaxKind.GreaterThanEqualsToken
				)
					return read(member.left, visit, true) ?? read(member.right, visit, true);
				if (
					op === ts.SyntaxKind.AmpersandAmpersandToken ||
					op === ts.SyntaxKind.BarBarToken ||
					op === ts.SyntaxKind.QuestionQuestionToken
				) {
					// Only a falsy left value can become the result of &&.
					const left = read(
						member.left,
						visit,
						coercesValue && op !== ts.SyntaxKind.AmpersandAmpersandToken,
					);
					if (left) return left;
					const condition = literalCondition(member.left);
					if (
						condition === undefined ||
						(op === ts.SyntaxKind.AmpersandAmpersandToken && condition === 'truthy') ||
						(op === ts.SyntaxKind.BarBarToken && condition !== 'truthy') ||
						(op === ts.SyntaxKind.QuestionQuestionToken && condition === 'nullish')
					)
						return read(member.right, visit, coercesValue);
				}
			}
			if (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member))
				return visit(member, coercesValue);
		};
		// The closed-state proof must account for every field read in this list.
		const nestedRead = (member: ts.PropertyAccessExpression) => {
			if (!memberReads) {
				memberReads = new Map();
				for (const entry of list.elements) read(entry, recordStateRead);
			}
			return memberReads.get(member);
		};
		let opaqueCoercion = false;
		const check = (member: Member, coercesValue: boolean) => {
			if (!this.ownDataDependency(member, node, list, coercesValue, nestedRead)) {
				opaqueCoercion = coercesValue;
				return member;
			}
		};
		let opaque: Read | undefined;
		for (const entry of list.elements) {
			opaque = read(entry, check);
			if (opaque) break;
		}
		if (opaque)
			this.note(
				RULE.deps,
				'error',
				opaque,
				ts.isSpreadAssignment(opaque)
					? 'This hook dependency can invoke an own getter while spreading an object. Keep the component in React or verify the getter before moving it to native SSR.'
					: opaqueCoercion
						? 'This hook dependency reads a property during render. It may run a getter owned by React or execute user code during value coercion. Keep the component in React or verify the property before moving it to native SSR.'
						: 'This hook dependency reads a property during render and may run a getter owned by React. Keep the component in React or verify the getter before moving it to native SSR.',
			);
	}

	/**
	 * React runs a hook with an omitted or undefined list on every render.
	 * Octane spells that schedule with `null` or a fresh dependency.
	 */
	rewriteDependencies(node: ts.CallExpression, name: string) {
		const depsIndex = DEPENDENCY_HOOKS[name];
		if (node.arguments.length === depsIndex + 1) {
			const deps = skipParens(node.arguments[depsIndex]);
			if (!ts.isIdentifier(deps) || deps.text !== 'undefined' || this.declarationOf(deps))
				return null;
			this.count(RULE.deps);
			return (
				this.span(node, node.getStart(this.sf), deps.getStart(this.sf), PLAIN) +
				(this.freshHandleDependency(node, name) ?? 'null') +
				this.source.slice(deps.end, node.end)
			);
		}
		if (node.arguments.length !== depsIndex) return null;
		this.count(RULE.deps);
		const last = node.arguments[node.arguments.length - 1];
		const deps = this.freshHandleDependency(node, name) ?? 'null';
		return (
			this.span(node, node.getStart(this.sf), last.end, PLAIN) +
			', ' +
			deps +
			this.source.slice(last.end, node.end)
		);
	}

	/**
	 * `forwardRef((props, ref) => …)` becomes the inner function with `ref`
	 * read from props.
	 */
	rewriteForwardRef(node: ts.CallExpression) {
		const [render] = node.arguments;
		if (
			node.arguments.length !== 1 ||
			!(ts.isArrowFunction(render) || ts.isFunctionExpression(render)) ||
			render.parameters.length > 2
		) {
			this.note(
				RULE.forwardRef,
				'error',
				node,
				'Unwrap this `forwardRef`: refs are ordinary props in Octane.',
			);
			return null;
		}
		this.count(RULE.forwardRef);
		const [props, ref] = render.parameters;
		const typeArgs = node.typeArguments;
		const refType = typeArgs?.[0] ? this.emit(typeArgs[0], PLAIN) : this.refTypeOf(ref);
		const propsNode = typeArgs?.[1] ?? props?.type;
		const propsType = propsNode ? this.emit(propsNode, PLAIN) : null;
		const refName = ref && ts.isIdentifier(ref.name) ? ref.name.text : null;
		const refBinding = refName === null ? null : refName === 'ref' ? 'ref' : `ref: ${refName}`;

		// Splice `ref` into the props pattern in the pattern's own layout.
		let pattern: string | null;
		if (!props) pattern = refBinding ? `{ ${refBinding} }` : null;
		else if (refBinding === null) pattern = this.emit(props.name, PLAIN);
		else if (ts.isObjectBindingPattern(props.name)) {
			const elements = props.name.elements;
			const rest = elements.find((element) => element.dotDotDotToken);
			const last = elements[elements.length - 1];
			const multiline = this.source
				.slice(props.name.getStart(this.sf), props.name.end)
				.includes('\n');
			if (rest) {
				const separator = multiline ? `,\n${this.indentOf(rest)}` : ', ';
				pattern =
					this.span(props.name, props.name.getStart(this.sf), rest.getStart(this.sf), PLAIN) +
					refBinding +
					separator +
					this.span(props.name, rest.getStart(this.sf), props.name.end, PLAIN);
			} else if (last) {
				const separator = multiline ? `,\n${this.indentOf(last)}` : ', ';
				pattern =
					this.span(props.name, props.name.getStart(this.sf), last.end, PLAIN) +
					separator +
					refBinding +
					this.source.slice(last.end, props.name.end);
			} else pattern = `{ ${refBinding} }`;
		} else if (ts.isIdentifier(props.name) && props.name.text !== '_') {
			pattern = `{ ${refBinding}, ...${props.name.text} }`;
		} else {
			pattern = `{ ${refBinding} }`;
		}

		let annotation = '';
		if (this.isTypeScript() && (propsType || refType)) {
			const refProp = refType ? `{ ref?: ${this.require('octane', 'Ref', true)}<${refType}> }` : '';
			annotation = ': ' + [propsType, refProp].filter(Boolean).join(' & ');
		}
		// Keep the parameter list's layout: the props parameter is replaced in
		// place and the ref parameter goes with the comma before it.
		const list = render.parameters;
		let parameters: string;
		if (pattern === null) parameters = '';
		else if (!props) parameters = pattern + annotation;
		else {
			parameters =
				this.source.slice(list.pos, props.getStart(this.sf)) +
				pattern +
				annotation +
				this.source.slice(ref ? ref.end : props.end, list.end);
		}
		this.parameters.set(render, parameters);
		return this.emit(render, PLAIN);
	}

	/**
	 * A function's text up to its body, with any parameters a rule replaced.
	 */
	head(node: ts.SignatureDeclaration & { body?: ts.Node }, end: number) {
		const parameters = this.parameters.get(node);
		if (parameters === undefined) return this.span(node, node.getStart(this.sf), end, PLAIN);
		return (
			this.span(node, node.getStart(this.sf), node.parameters.pos, PLAIN) +
			parameters +
			this.span(node, node.parameters.end, end, PLAIN)
		);
	}

	refTypeOf(ref: ts.ParameterDeclaration | undefined) {
		const type = ref?.type;
		if (type && ts.isTypeReferenceNode(type) && type.typeArguments?.length === 1) {
			return this.emit(type.typeArguments[0], PLAIN);
		}
		return null;
	}

	isTypeScript() {
		return /\.[cm]?tsx?$/.test(this.filename);
	}

	rewriteLegacyRoot(node: ts.CallExpression, name: 'render' | 'hydrate') {
		const [element, container, callback] = node.arguments;
		if (!element || !container) return null;
		if (callback) {
			this.note(
				RULE.legacyRoot,
				'warning',
				node,
				'The legacy render callback was dropped; run it from an effect.',
			);
		}
		this.count(RULE.legacyRoot);
		const elementText = this.rootComponent(element) ?? this.emit(element, PLAIN);
		const containerText = this.emit(container, PLAIN);
		return name === 'render'
			? `${this.require('octane', 'createRoot', false)}(${containerText}).render(${elementText})`
			: `${this.require('octane', 'hydrateRoot', false)}(${containerText}, ${elementText})`;
	}

	/** Report a retained React hook when the server render receives its JSX descriptor. */
	private checkBufferedReactComponent(
		call: ts.CallExpression,
		argument: ts.Expression,
		module: string,
	) {
		const check = this.options.localReactHook;
		if (!check || ts.isOptionalChain(call)) return;
		const callee = call.expression;
		const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
		if (!ts.isIdentifier(receiver)) return;
		const binding = this.importOf(receiver);
		const declaration = this.declarationOf(receiver);
		if (
			!binding ||
			binding.typeOnly ||
			!declaration ||
			!(ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) ||
			ts.findAncestor(declaration, ts.isImportDeclaration)?.attributes ||
			!this.options.automaticReactJsx ||
			!this.options.originalReactServerEntry?.(module) ||
			((this.source.includes('eval') || this.source.includes('\\')) && hasEval(this.sf))
		)
			return;
		// Another import of the module can expose its mutable CommonJS exports.
		if (
			[...this.imports].some(
				([decl, entry]) =>
					REACT_MODULES[entry.module] === 'octane/server' &&
					!entry.typeOnly &&
					(ts.isNamespaceImport(decl)
						? !this.namespaceMemberCalls(decl)
						: entry.namespace || entry.imported === 'default'),
			)
		)
			return;
		const retained = (expression: ts.Expression) => {
			const value = skipParens(expression);
			if (!ts.isJsxSelfClosingElement(value) || this.retainedReactOutput(value)) return;
			const imported = this.directImportedValue(value.tagName);
			if (!imported || !isComponentName(imported.tag.text)) return;
			const hook = check(imported.entry.module, imported.entry.imported, false);
			if (typeof hook === 'string') return { tag: imported.tag.text, hook };
		};
		const value = skipParens(argument);
		let component = retained(value);
		if (ts.isIdentifier(value)) {
			const local = this.declarationOf(value);
			if (
				!local ||
				!ts.isVariableDeclaration(local) ||
				!ts.isIdentifier(local.name) ||
				!local.initializer ||
				!initializedBefore(this.checker, value, call) ||
				ts.findAncestor(local, ts.isFunctionLike) !== ts.findAncestor(call, ts.isFunctionLike)
			)
				return;
			component = retained(local.initializer);
			if (!component || !this.closedBufferedValue(local, value, call, (expr) => !!retained(expr)))
				return;
		}
		if (component)
			this.note(
				BUFFERED_SSR_REACT_COMPONENT,
				'error',
				call,
				`The migrated server renderer can render ${component.tag}, which stays on React and calls ${component.hook}. Migrate the component with this file or keep the render in React.`,
			);
	}

	/** The descriptor can only go to this renderer or be replaced by another proven descriptor. */
	private closedBufferedValue(
		local: ts.VariableDeclaration,
		value: ts.Identifier,
		call: ts.CallExpression,
		retained: (expression: ts.Expression) => boolean,
	) {
		const block = local.parent.parent.parent;
		const kind = ts.getCombinedNodeFlags(local) & ts.NodeFlags.BlockScoped;
		const canAssign =
			kind === ts.NodeFlags.Let &&
			ts.isReturnStatement(call.parent) &&
			call.parent.parent === block;
		if (!canAssign && kind !== ts.NodeFlags.Const) return false;
		return renderUses(this.localUses(value)).every((ref) => {
			if (ref === local.name) return true;
			const write = ref.parent;
			const statement = write.parent;
			return (
				canAssign &&
				ts.isBinaryExpression(write) &&
				write.left === ref &&
				write.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isExpressionStatement(statement) &&
				statement.end <= call.pos &&
				(statement.parent === block ||
					(ts.isIfStatement(statement.parent) && statement.parent.parent === block)) &&
				retained(write.right)
			);
		});
	}

	/** JSX retained for a prop spread or quoted reference still uses the migrated root. */
	private checkLocalReactRoot(
		call: ts.CallExpression,
		receiver: ts.Expression,
		root: ts.CallExpression,
		retained: boolean,
	) {
		const local = this.options.localReactRootComponent;
		const element = skipParens(call.arguments[0]);
		if (!local || !ts.isJsxSelfClosingElement(element) || !ts.isIdentifier(element.tagName)) return;
		const tag = element.tagName;
		const leaf = this.importOf(tag);
		const attributes = element.attributes.properties;
		const factoryName = ts.isPropertyAccessExpression(root.expression)
			? root.expression.expression
			: root.expression;
		const rootImport = this.importOf(factoryName);
		const factoryBinding = ts.isIdentifier(factoryName) && this.declarationOf(factoryName);
		if (
			!isComponentName(tag.text) ||
			(retained &&
				(!(
					attributes.some(ts.isJsxSpreadAttribute) ||
					(attributes.some(quotedPropWithReference) &&
						!attributes.some(
							(attr) => ts.isJsxAttribute(attr) && /^(key|ref)$/.test(attr.name.getText(this.sf)),
						))
				) ||
					this.islands.has(element) ||
					this.reactRendererBodies.has(element) ||
					this.unrenderable.has(element))) ||
			!leaf ||
			leaf.typeOnly ||
			ts.findAncestor(this.declarationOf(tag)!, ts.isImportDeclaration)?.attributes ||
			rootImport?.module !== 'react-dom/client' ||
			rootImport.typeOnly ||
			!factoryBinding ||
			!(ts.isImportSpecifier(factoryBinding) || ts.isNamespaceImport(factoryBinding)) ||
			ts.findAncestor(factoryBinding, ts.isImportDeclaration)?.attributes ||
			ts.isOptionalChain(call) ||
			ts.isOptionalChain(root) ||
			!this.options.automaticReactJsx ||
			((this.source.includes('eval') || this.source.includes('\\u')) && hasEval(this.sf))
		)
			return;
		if (ts.isIdentifier(receiver)) {
			const declaration = root.parent;
			if (
				!ts.isVariableDeclaration(declaration) ||
				!ts.isIdentifier(declaration.name) ||
				ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export ||
				(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const
			)
				return;
			if (
				(!atInitializedModuleHandle(declaration, call) &&
					!initializedBefore(this.checker, receiver, call)) ||
				rootHandleEscapes(this.localUses(declaration.name))
			)
				return;
		}
		const hook = local(leaf.module, leaf.imported);
		if (hook)
			this.note(
				RULE.rootRender,
				'error',
				tag,
				`The migrated root renders ${tag.text}, but the unchanged ${leaf.module} export calls ${hook === 'useIntl' ? "React Intl's" : "React's"} ${hook}. Migrate the component or keep this root under React DOM.`,
			);
	}

	/**
	 * Mount component roots directly when the element carries no key or
	 * factory configuration. The same applies to hydration and server roots.
	 *
	 * @param argument the element, the call's last argument
	 */
	rewriteRootRender(node: ts.CallExpression, argument: ts.Expression, server = false) {
		const component = this.rootComponent(argument, server);
		if (component === null) return null;
		this.count(RULE.rootRender);
		return (
			this.span(node, node.getStart(this.sf), argument.getStart(this.sf), PLAIN) +
			component +
			this.span(node, argument.end, node.end, PLAIN)
		);
	}

	/**
	 * `App, props` for an element of a component with no key, ref, or children,
	 * through a `<StrictMode>` wrapper, else null. An element always has a props
	 * object, so an empty one is kept for components that read it. Only Octane's
	 * server renderers supply that object themselves.
	 */
	rootComponent(expression: ts.Expression, server = false): string | null {
		const noProps = server ? '' : ', {}';
		let node = skipParens(expression);
		if (ts.isJsxElement(node) && this.calleeName(node.openingElement.tagName) === 'StrictMode') {
			const children = node.children.filter(
				(child) => !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces),
			);
			if (children.length !== 1 || !isJsx(children[0])) return null;
			node = children[0];
		}
		if (ts.isJsxSelfClosingElement(node)) {
			const tag = node.tagName;
			if (!ts.isIdentifier(tag) && !ts.isPropertyAccessExpression(tag)) return null;
			if (!isComponentName(tag.getText(this.sf).split('.').pop() ?? '')) return null;
			const attributes = node.attributes.properties;
			// A spread can carry a key. Keep quoted references for the JSX parser.
			if (!attributes.every(ts.isJsxAttribute) || attributes.some(quotedPropWithReference))
				return null;
			const props: string[] = [];
			for (const property of attributes) {
				const name = property.name.getText(this.sf);
				if (name === 'key' || name === 'ref' || !hasPropEntry(property)) return null;
				props.push(this.propEntry(property, name));
			}
			const type = this.emit(tag, PLAIN);
			return type + (props.length === 0 ? noProps : `, { ${props.join(', ')} }`);
		}
		if (ts.isCallExpression(node) && this.calleeName(node.expression) === 'createElement') {
			const [type, props, ...children] = node.arguments;
			if (!type || children.length > 0) return null;
			if (!(ts.isIdentifier(type) || ts.isPropertyAccessExpression(type))) return null;
			if (!isComponentName(type.getText(this.sf).split('.').pop() ?? '')) return null;
			// The element factory extracts the config's key and snapshots its enumerable props.
			if (props && (!isNullish(props) || (ts.isIdentifier(props) && this.declarationOf(props))))
				return null;
			return this.emit(type, PLAIN) + noProps;
		}
		return null;
	}

	/** An attribute `hasPropEntry` accepts as an object property: `a: '1'` for `a="1"`. */
	propEntry(property: ts.JsxAttribute, name: string) {
		const key = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
		const value = property.initializer;
		if (!value) return `${key}: true`;
		if (!ts.isStringLiteral(value))
			return `${key}: ${this.emit((value as ts.JsxExpression).expression!, PLAIN)}`;
		return `${key}: ${/[\\\r\n]/.test(value.text) ? JSON.stringify(value.text) : value.getText(this.sf)}`;
	}

	private rewriteFreshHandle(statement: ts.ExpressionStatement, call: ts.CallExpression) {
		const [ref, factory, argument] = call.arguments;
		const deps = argument && skipParens(argument);
		const body = statement.parent;
		if (
			!this.strong ||
			this.target !== 'tsrx' ||
			!ts.isIdentifier(call.expression) ||
			this.reactHook(call.expression) !== 'useImperativeHandle' ||
			call.questionDotToken ||
			call.arguments.length < 2 ||
			call.arguments.length > 3 ||
			(deps && (!ts.isIdentifier(deps) || deps.text !== 'undefined' || this.declarationOf(deps))) ||
			!ts.isIdentifier(ref) ||
			!ts.isArrowFunction(factory) ||
			factory.modifiers?.length ||
			factory.typeParameters?.length ||
			factory.parameters.length ||
			!factory.type ||
			ts.isBlock(factory.body) ||
			!ts.isBlock(body) ||
			!ts.isFunctionDeclaration(body.parent) ||
			body.parent.parent !== this.sf ||
			body.parent.asteriskToken ||
			body.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
			!this.isComponent(body.parent)
		)
			return null;
		const value = skipParens(factory.body);
		if (
			!ts.isObjectLiteralExpression(value) ||
			!value.properties.length ||
			!value.properties.every(
				(field) =>
					ts.isPropertyAssignment(field) &&
					(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) &&
					field.name.text !== '__proto__' &&
					ts.isArrowFunction(field.initializer),
			) ||
			!fixedBinding(this.checker, ref, call) ||
			!initializedBefore(this.checker, ref, call) ||
			reads(body.parent, (id) => id.text === 'eval') ||
			this.lostComments(statement.getFullStart(), call.end, '').length
		)
			return null;

		// Strong tracks this reference. A const arrow could be auto-memoized.
		let name = 'createHandle';
		while (this.declared.has(name) || this.readsGlobal(name)) name += '_';
		this.declared.add(name);
		this.count(RULE.deps);
		return (
			`let ${name} = ${this.emit(factory, PLAIN)};\n${this.indentOf(statement)}` +
			this.span(call, call.getStart(this.sf), factory.getStart(this.sf), PLAIN) +
			`${name}, [${name}]` +
			this.source.slice((argument ?? factory).end, statement.end)
		);
	}

	rewriteStatement(node: ts.ExpressionStatement) {
		const call = node.expression;
		if (ts.isCallExpression(call)) {
			const handle = this.rewriteFreshHandle(node, call);
			if (handle !== null) return handle;
		}
		if (
			ts.isCallExpression(call) &&
			call.arguments.length === 0 &&
			ts.isPropertyAccessExpression(call.expression) &&
			call.expression.name.text === 'persist' &&
			this.isEventParameter(call.expression.expression)
		) {
			// Octane never pools events, so there is nothing to persist.
			this.count(RULE.eventObject);
			return DROP;
		}
		return null;
	}

	/**
	 * The parameter `node` refers to, with its function.
	 */
	parameterOf(
		node: ts.Node,
	): { fn: ts.SignatureDeclaration; param: ts.ParameterDeclaration } | null {
		if (!ts.isIdentifier(node)) return null;
		const param = this.declarationOf(node);
		if (!param || !ts.isParameter(param)) return null;
		return { fn: param.parent, param };
	}

	private nativeEventType(node: ts.NodeWithTypeArguments, name: string | null) {
		const genericHandler = name === 'ReactEventHandler';
		if (!genericHandler && name !== 'SubmitEvent' && name !== 'SubmitEventHandler')
			return undefined;
		const target = node.typeArguments?.[0];
		const type = (name: string) =>
			ts.isExternalModule(this.sf)
				? this.require('octane', name, true)
				: `import(${this.quote}octane${this.quote}).${name}`;
		if (genericHandler) {
			const native = type('NativeEvent');
			const event = target ? `${native}<${this.emit(target, PLAIN)}>` : native;
			return `${type('EventHandler')}<${event}>`;
		}
		const global = this.checker.resolveName(
			'globalThis',
			node,
			ts.SymbolFlags.Namespace | ts.SymbolFlags.Type | ts.SymbolFlags.Value,
			false,
		);
		if (this.declaresHere(global)) {
			this.note(
				RULE.unsupported,
				'error',
				node,
				'The local globalThis binding shadows the DOM submit event type. Review this annotation.',
			);
			return null;
		}
		const host = target ? this.emit(target, PLAIN) : 'globalThis.Element';
		const event = `${type('NativeEvent')}<${host}, globalThis.SubmitEvent>`;
		return name === 'SubmitEventHandler' ? `${type('EventHandler')}<${event}>` : event;
	}

	/** Let the isolated checker propagate the original React types through
	 * assertions and contextual signatures, without changing ordinary binding. */
	private indexReactEventParameters() {
		const names = new Set<string>();
		const edits: { start: number; end: number; handler: boolean }[] = [];
		const original: ts.ParameterDeclaration[] = [];
		const projections: ts.Node[] = [];
		const projection = (node: ts.Node): [ts.TypeNode, ts.TypeNode] | undefined => {
			if (ts.isIndexedAccessTypeNode(node)) return [node.objectType, node.indexType];
			if (
				ts.isTypeReferenceNode(node) &&
				ts.isIdentifier(node.typeName) &&
				node.typeName.text === 'Pick' &&
				node.typeArguments?.length === 2
			)
				return [node.typeArguments[0], node.typeArguments[1]];
		};
		const replace = (name: string | null, first: ts.Node, last = first) => {
			const handler = name === 'SubmitEventHandler' || name === 'ReactEventHandler';
			if (name === 'SubmitEvent' || handler)
				edits.push({
					start: first.getStart(this.sf),
					end: last.end,
					handler,
				});
		};
		const collect = (node: ts.Node) => {
			if (ts.isIdentifier(node)) names.add(node.text);
			if (ts.isParameter(node)) original.push(node);
			if (projection(node)) projections.push(node);
			if (ts.isTypeReferenceNode(node)) {
				replace(this.reactTypeName(node.typeName), node.typeName);
			} else if (
				ts.isImportTypeNode(node) &&
				!node.isTypeOf &&
				ts.isLiteralTypeNode(node.argument) &&
				ts.isStringLiteral(node.argument.literal) &&
				node.argument.literal.text === 'react' &&
				node.qualifier &&
				ts.isIdentifier(node.qualifier)
			) {
				replace(node.qualifier.text, node, node.qualifier);
			}
			ts.forEachChild(node, collect);
		};
		collect(this.sf);
		if (!edits.length || (!original.length && !projections.length)) return undefined;
		let markerName = '__octaneChecked';
		while (
			[markerName, markerName + 'Event', markerName + 'Handler'].some((name) => names.has(name))
		)
			markerName += '_';
		const event = markerName + 'Event';
		const handler = markerName + 'Handler';

		// Only replace type names that the original binder resolved to React.
		// The virtual declarations stay out of both the emitted source and its checker.
		const pieces: string[] = [];
		let offset = 0;
		for (const edit of edits.sort((a, b) => a.start - b.start)) {
			pieces.push(this.source.slice(offset, edit.start), edit.handler ? handler : event);
			offset = edit.end;
		}
		pieces.push(this.source.slice(offset));
		const analysis = pieces.join('');
		const synthetic = Object.entries(syntheticEventMembers)
			.map(([name, type]) => `${name}: ${type};`)
			.join(' ');
		const { sf, checker } = bind(
			this.filename,
			analysis +
				`\ndeclare const ${markerName}: unique symbol;
interface ${event}<T = unknown> { readonly [${markerName}]: true; currentTarget: T; ${synthetic} }
type ${handler}<T = unknown> = { listener(event: ${event}<T>): void }['listener'];
`,
		);
		const declaration = sf.statements.at(-2);
		if (!declaration || !ts.isInterfaceDeclaration(declaration) || declaration.name.text !== event)
			return undefined;
		const members = new Set<ts.Declaration>(
			declaration.members.filter((member) => member.name?.getText(sf) !== 'currentTarget'),
		);
		const isEvent = (type: ts.Type): boolean =>
			type.isUnionOrIntersection()
				? type.types.some(isEvent)
				: type
						.getProperties()
						.some((property) => property.declarations?.some((item) => members.has(item)));
		const annotated = (type: ts.TypeNode, seen = new Set<ts.TypeAliasDeclaration>()): boolean => {
			if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type))
				return type.types.some((member) => annotated(member, seen));
			if (ts.isParenthesizedTypeNode(type)) return annotated(type.type, seen);
			if (ts.isTypeReferenceNode(type)) {
				const alias = checker.getSymbolAtLocation(type.typeName)?.declarations?.[0];
				if (alias && ts.isTypeAliasDeclaration(alias) && !seen.has(alias)) {
					seen.add(alias);
					if (annotated(alias.type, seen)) return true;
				}
			}
			return isEvent(checker.getTypeFromTypeNode(type));
		};
		const contextual = (fn: ts.SignatureDeclaration): ts.Type | undefined => {
			if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
				return checker.getContextualType(fn);
			if (!ts.isMethodDeclaration(fn) || !ts.isObjectLiteralExpression(fn.parent)) return;
			if (!ts.isIdentifier(fn.name) && !ts.isStringLiteral(fn.name)) return;
			const object = fn.parent;
			let parent = object.parent;
			while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
			const type =
				checker.getContextualType(object) ??
				(ts.isAsExpression(parent) ||
				ts.isSatisfiesExpression(parent) ||
				ts.isTypeAssertionExpression(parent)
					? checker.getTypeFromTypeNode(parent.type)
					: undefined);
			const property = type?.getProperty(fn.name.text);
			return property && checker.getTypeOfSymbolAtLocation(property, fn);
		};
		const analyzed: ts.ParameterDeclaration[] = [];
		const selections: [ts.TypeNode, ts.TypeNode][] = [];
		const gather = (node: ts.Node) => {
			if (ts.isParameter(node)) analyzed.push(node);
			const selection = projection(node);
			if (selection) selections.push(selection);
			ts.forEachChild(node, gather);
		};
		for (const statement of sf.statements.slice(0, -3)) gather(statement);
		const syntheticKey = (type: ts.Type): boolean =>
			type.isUnion()
				? type.types.some(syntheticKey)
				: type.isStringLiteral() && Object.hasOwn(syntheticEventMembers, type.value);
		if (selections.length === projections.length) {
			for (const [index, [object, key]] of selections.entries()) {
				const source = projections[index];
				if (
					(!ts.isTypeReferenceNode(source) ||
						(ts.isIdentifier(source.typeName) &&
							this.declarationOf(source.typeName)?.getSourceFile() === esLib())) &&
					isEvent(checker.getTypeFromTypeNode(object)) &&
					syntheticKey(checker.getTypeFromTypeNode(key))
				)
					this.note(
						RULE.unsupported,
						'error',
						source,
						'This event type selects a member available only on React synthetic events. Review the native annotation.',
					);
			}
		}
		// Type-name edits preserve the order and number of parameter declarations.
		if (analyzed.length !== original.length) return undefined;
		const result = new Set<ts.ParameterDeclaration>();
		for (const [index, parameter] of analyzed.entries()) {
			const fn = parameter.parent;
			if (!('body' in fn) || !fn.body) continue;
			if (
				isEvent(checker.getTypeAtLocation(parameter)) ||
				(parameter.type && annotated(parameter.type)) ||
				(fn.parameters[0] === parameter &&
					contextual(fn)
						?.getCallSignatures()
						.some((signature) => {
							const first = signature.getParameters()[0];
							return first && isEvent(checker.getTypeOfSymbolAtLocation(first, parameter));
						}))
			)
				result.add(original[index]);
		}
		return result;
	}

	private checkReactEventParameter(param: ts.ParameterDeclaration) {
		if (!ts.isIdentifier(param.name) || param.dotDotDotToken) {
			this.reportReactEventUse(param);
			return;
		}
		for (const ref of renderUses(this.localUses(param.name))) {
			const access = ref.parent;
			if (
				!ts.isPropertyAccessExpression(access) ||
				access.expression !== ref ||
				ts.findAncestor(access, ts.isFunctionLike) !== param.parent
			) {
				this.reportReactEventUse(ref);
				continue;
			}
			const member = access.name.text;
			const use = access.parent;
			if (member === 'preventDefault' || member === 'stopPropagation') {
				if (ts.isCallExpression(use) && use.expression === access) continue;
			}
			// The native currentTarget is dispatch-scoped and read-only.
			if (
				member === 'currentTarget' &&
				(ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) &&
				use.expression === access &&
				!(
					ts.canHaveModifiers(param.parent) &&
					ts
						.getModifiers(param.parent)
						?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
				)
			)
				continue;
			this.reportReactEventUse(access);
		}
	}

	private checkProjectReactEventMember(
		node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
		name: string,
	) {
		if (!Object.hasOwn(syntheticEventMembers, name)) return;
		const parameter = this.parameterOf(node.expression);
		if (parameter && this.reactEventParameters?.has(parameter.param)) return;
		// A contextual handler can acquire its synthetic event type in another module.
		const event = this.projectType(node.expression)?.type.getNonNullableType();
		if (event?.getSymbol()?.name !== 'SyntheticEvent') return;
		if (
			!event
				.getProperty(name)
				?.declarations?.some(
					(member) =>
						ts.isInterfaceDeclaration(member.parent) &&
						member.parent.name.text === 'BaseSyntheticEvent' &&
						/[/\\]node_modules[/\\]@types[/\\]react[/\\]/.test(member.getSourceFile().fileName),
				)
		)
			return;
		if (
			ts.findAncestor(
				node,
				(parent) =>
					(ts.isJsxElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
					(this.islands.has(parent) ||
						this.reactRendererBodies.has(parent) ||
						this.reactCompatTag(
							ts.isJsxElement(parent) ? parent.openingElement.tagName : parent.tagName,
						)),
			)
		)
			return;
		this.reportReactEventUse(node);
	}

	private reportReactEventUse(node: ts.Node) {
		this.note(
			RULE.eventObject,
			'error',
			node,
			'This React event use needs review. Octane passes a native event with a typed currentTarget.',
		);
	}

	isEventParameter(node: ts.Node) {
		const found = this.parameterOf(node);
		if (!found) return false;
		if (this.reactEventParameters?.has(found.param)) return false;
		const type = found.param.type;
		if (type && ts.isTypeReferenceNode(type) && /Event$/.test(type.typeName.getText(this.sf))) {
			return true;
		}
		return this.handlerAttribute(found.fn) !== null;
	}

	/**
	 * The `on*` attribute an inline handler is passed to.
	 */
	handlerAttribute(fn: ts.Node) {
		const container = fn.parent;
		if (!container || !ts.isJsxExpression(container)) return null;
		const attribute = container.parent;
		return ts.isJsxAttribute(attribute) && /^on[A-Z]/.test(attribute.name.getText(this.sf))
			? attribute
			: null;
	}

	/**
	 * Whether `event.target` is the form control the handler is attached to, so
	 * it can read Octane's typed `currentTarget` instead. Octane types events as
	 * the native `Event`, whose `target` is an untyped `EventTarget`.
	 */
	targetsControl(node: ts.Node) {
		const found = this.parameterOf(node);
		if (!found) return false;
		// Unannotated, the project's types still name a handler a component
		// passes on to a control: `<Input onChange={(e) => …}>`. A library may
		// wrap the event (Base UI's `BaseUIEvent<ChangeEvent<…>>`); its first
		// type argument is still the element the handler is attached to.
		const inferred = found.param.type ? null : this.projectType(found.param);
		const type =
			found.param.type?.getText(this.sf) ??
			(inferred ? inferred.checker.typeToString(inferred.type) : '');
		if (
			/\b(?:Change|Form|Focus)Event<\s*(?:HTML(?:Input|TextArea|Select)Element\s*\|?\s*)+[,>]/.test(
				type,
			)
		)
			return true;
		const attribute = this.handlerAttribute(found.fn);
		if (!attribute || !/^on(Change|Input|Focus|Blur)/.test(attribute.name.getText(this.sf)))
			return false;
		const tag = attribute.parent.parent.tagName.getText(this.sf);
		return tag === 'input' || tag === 'textarea' || tag === 'select';
	}

	checkClass(node: ts.ClassDeclaration | ts.ClassExpression) {
		const base = node.heritageClauses?.find(
			(clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
		)?.types[0]?.expression;
		const name = base && this.calleeName(base);
		if (name !== 'Component' && name !== 'PureComponent') return;
		const boundary = node.members.some(
			(member) =>
				member.name &&
				/^(componentDidCatch|getDerivedStateFromError)$/.test(member.name.getText(this.sf)),
		);
		this.note(
			RULE.classComponent,
			'error',
			node,
			boundary
				? `Error boundary \`${node.name?.text ?? 'class'}\` needs a rewrite: use \`@try { … } @catch (error) { … }\` or Octane's \`ErrorBoundary\`.`
				: `Class component \`${node.name?.text ?? 'class'}\` needs a rewrite as a function component.`,
		);
	}

	checkDefaultProps(node: ts.BinaryExpression) {
		if (
			node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
			!ts.isPropertyAccessExpression(node.left)
		)
			return;
		const member = node.left.name.text === 'defaultProps' ? node.left : node.left.expression;
		if (
			ts.isExpressionStatement(node.parent) &&
			node.parent.parent === this.sf &&
			ts.isPropertyAccessExpression(member) &&
			member.name.text === 'defaultProps' &&
			ts.isIdentifier(member.expression) &&
			[...this.nativeIntl].some((item) => (item.propertyName ?? item.name).text === 'IntlProvider')
		) {
			const declaration = this.declarationOf(member.expression);
			const imported = declaration && this.imports.get(declaration);
			if (
				declaration &&
				imported?.module === 'react-intl' &&
				imported.imported === 'IntlProvider' &&
				!imported.typeOnly &&
				!ts.findAncestor(declaration, ts.isImportDeclaration)?.attributes
			) {
				this.note(
					INTL_PROVIDER_DEFAULTS,
					'error',
					node,
					'The generated IntlProvider cannot share the React class defaults assigned here. Keep the provider and its consumers in the original React render.',
				);
				return;
			}
		}
		if (node.left.name.text !== 'defaultProps') return;
		this.note(
			RULE.defaultProps,
			'warning',
			node,
			'Function components ignore `defaultProps`; move the defaults into the props destructuring.',
		);
	}

	// ---------------------------------------------------------------- JSX

	rewriteAttributes(node: ts.JsxAttributes, ctx: Context) {
		const element = node.parent;
		const tag = element.tagName.getText(this.sf);
		const intrinsic = /^[a-z]/.test(tag);
		// A library text field takes `onInput` for `onChange` as `<input>` does;
		// its other props are its own.
		const textField = !intrinsic && this.isTextFieldComponent(element);
		const spread = node.properties.some(ts.isJsxSpreadAttribute);
		const attributes = node.properties;

		let out = '';
		let cursor = node.getStart(this.sf);
		for (const attribute of attributes) {
			const start = attribute.getStart(this.sf);
			if (this.removed.has(attribute)) {
				// Drop the attribute and the whitespace on one side of it.
				if (out === '' && cursor === start) {
					cursor =
						attribute.end +
						(this.source.slice(attribute.end).length -
							this.source.slice(attribute.end).trimStart().length);
					if (attribute === attributes[attributes.length - 1]) cursor = attribute.end;
				} else {
					out = out.replace(/\s+$/, '') + this.source.slice(cursor, start).replace(/\s+$/, '');
					cursor = attribute.end;
				}
				continue;
			}
			out += this.source.slice(cursor, start);
			cursor = attribute.end;
			if (ts.isJsxSpreadAttribute(attribute) && this.changeSpreads.has(attribute)) {
				// On the spread's own line when it has one.
				this.count(RULE.nativeChange);
				const line = this.source.slice(this.source.lastIndexOf('\n', start - 1), start);
				out += 'onInput={onChange}' + (/^\n[ \t]*$/.test(line) ? line : ' ');
			}
			if (!ts.isJsxAttribute(attribute) || !(intrinsic || textField)) {
				out += this.emit(attribute, PLAIN);
				continue;
			}
			const name = attribute.name.getText(this.sf);
			if (
				name === 'className' &&
				intrinsic &&
				!ctx.descriptor &&
				this.target === 'tsrx' &&
				!attributeOf(element, 'class') &&
				!spread
			) {
				this.count(RULE.className);
				out += 'class' + this.emitInitializer(attribute);
			} else {
				const renamed = this.changeName(attribute);
				out +=
					renamed === name
						? this.emit(attribute, PLAIN)
						: renamed + this.emitInitializer(attribute);
			}
		}
		if (ts.isJsxSelfClosingElement(element) && this.inlineIntlMessages.has(element))
			out += ` inlineHost={${this.require('octane/react', 'ReactCompatInline', false)}}`;
		return out + this.source.slice(cursor, node.end);
	}

	/**
	 * The name an attribute takes: `onInput` for the `onChange` of a text-entry
	 * control, which React fires per edit and the native `change` on commit.
	 */
	private changeName(attribute: ts.JsxAttribute) {
		const name = attribute.name.getText(this.sf);
		const element = attribute.parent.parent;
		if (
			(name !== 'onChange' && name !== 'onChangeCapture') ||
			!this.isTextEntry(element, name === 'onChange')
		)
			return name;
		const tag = element.tagName.getText(this.sf);
		const attributes = element.attributes.properties;
		const input = name === 'onChange' ? 'onInput' : 'onInputCapture';
		const existing = attributeOf(element, input);
		const changesOrder =
			!attributes.some(ts.isJsxSpreadAttribute) &&
			name === 'onChangeCapture' &&
			(tag === 'input' || tag === 'textarea') &&
			!attributes.some(
				(peer) =>
					peer !== attribute &&
					ts.isJsxAttribute(peer) &&
					ts.isIdentifier(peer.name) &&
					peer.name.text === name,
			) &&
			this.mayHaveJsxHandler(attribute) &&
			this.mayHaveJsxHandler(
				attributes.findLast(
					(peer): peer is ts.JsxAttribute =>
						ts.isJsxAttribute(peer) && ts.isIdentifier(peer.name) && peer.name.text === 'onInput',
				),
			);
		if (existing || changesOrder) {
			this.note(
				RULE.nativeChange,
				'warning',
				attribute,
				existing
					? `\`${name}\` beside \`${input}\` now fires on commit (blur), not per edit.`
					: 'Renaming `onChangeCapture` beside `onInput` can change callback order. Review the event scheduling. The retained `onChangeCapture` runs on native change.',
			);
			return name;
		}
		this.count(RULE.nativeChange);
		return input;
	}

	private mayHaveJsxHandler(attribute: ts.JsxAttribute | undefined) {
		const initializer = attribute?.initializer;
		if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) return false;
		const value = skipWrappers(initializer.expression);
		if (ts.isExternalModule(this.sf) && ts.isIdentifier(value) && value.text === 'undefined') {
			const symbol = this.checker.getSymbolAtLocation(value);
			if (symbol && this.checker.isUndefinedSymbol(symbol)) return false;
		}
		return (
			value.kind !== ts.SyntaxKind.NullKeyword &&
			value.kind !== ts.SyntaxKind.FalseKeyword &&
			!ts.isVoidExpression(value)
		);
	}

	emitInitializer(attribute: ts.JsxAttribute) {
		if (!attribute.initializer) return '';
		return (
			this.source.slice(attribute.name.end, attribute.initializer.getStart(this.sf)) +
			this.emit(attribute.initializer, PLAIN)
		);
	}

	private textInputResult(expression: ts.Expression | undefined): boolean {
		if (!expression) return false;
		const value = skipWrappers(expression);
		if (ts.isConditionalExpression(value))
			return this.textInputResult(value.whenTrue) && this.textInputResult(value.whenFalse);
		return (
			ts.isStringLiteralLike(value) && (value.text === 'date' || TEXT_INPUT_TYPES.has(value.text))
		);
	}

	private textInputTypeCall(call: ts.CallExpression) {
		if (!ts.isIdentifier(call.expression) || !ts.isExternalModule(this.sf)) return false;
		const symbol = this.checker.getSymbolAtLocation(call.expression);
		const fn = symbol?.valueDeclaration;
		if (
			symbol?.declarations?.length !== 1 ||
			!fn ||
			!ts.isFunctionDeclaration(fn) ||
			!fn.name ||
			!fn.body ||
			fn.parent !== this.sf ||
			fn.asteriskToken ||
			fn.modifiers?.length
		)
			return false;
		const [statement] = fn.body.statements;
		// Unmatched switch values and empty trailing clauses return undefined, the default text type.
		const knownResult =
			this.textInputResult(singleCallbackExpression(fn.body)) ||
			(fn.body.statements.length === 1 &&
				ts.isSwitchStatement(statement) &&
				statement.caseBlock.clauses.every(({ statements }) => {
					const [first] = statements;
					return (
						!first ||
						(statements.length === 1 &&
							ts.isReturnStatement(first) &&
							this.textInputResult(first.expression))
					);
				}));
		return (
			knownResult &&
			(!/eval|\\u/.test(this.source) || !hasEval(this.sf)) &&
			this.localUses(fn.name).every(
				(ref) =>
					inTypeNode(ref) || (ts.isCallExpression(ref.parent) && ref.parent.expression === ref),
			)
		);
	}

	private hasAncestorInputHandler(element: ts.JsxOpeningLikeElement) {
		for (
			let parent: ts.Node = element.parent;
			!ts.isFunctionLike(parent) && !ts.isSourceFile(parent);
			parent = parent.parent
		) {
			if (!ts.isJsxElement(parent) || parent.openingElement === element) continue;
			if (
				parent.openingElement.attributes.properties.some(
					(attribute) =>
						ts.isJsxSpreadAttribute(attribute) ||
						(ts.isIdentifier(attribute.name) &&
							/^on(?:Input|Change)(?:Capture)?$/.test(attribute.name.text)),
				)
			)
				return true;
		}
		return false;
	}

	/**
	 * Whether `element` is a text-entry control, where React's `onChange` fires
	 * per edit and the native `change` fires on commit.
	 */
	isTextEntry(element: ts.JsxOpeningLikeElement, ordinaryChange: boolean) {
		const tag = element.tagName.getText(this.sf);
		if (tag === 'textarea') return true;
		if (tag !== 'input' && !this.isTextFieldComponent(element)) return false;
		const type = attributeOf(element, 'type');
		if (!type) return true;
		const value = type.initializer;
		if (value && ts.isStringLiteral(value)) return TEXT_INPUT_TYPES.has(value.text);
		if (tag === 'input' && value && ts.isJsxExpression(value) && value.expression) {
			const expression = skipWrappers(value.expression);
			// A spread can also supply the input handler that a rename would overwrite.
			const fixedType = !element.attributes.properties.some(
				(attribute) =>
					ts.isJsxSpreadAttribute(attribute) ||
					(attribute !== type && ts.isIdentifier(attribute.name) && attribute.name.text === 'type'),
			);
			if (fixedType) {
				if (ts.isStringLiteralLike(expression) && TEXT_INPUT_TYPES.has(expression.text))
					return true;
				// React dispatches native input and synthetic change in separate passes.
				if (
					this.target === 'tsrx' &&
					ordinaryChange &&
					!attributeOf(element, 'ref') &&
					!attributeOf(element, 'onInputCapture') &&
					!attributeOf(element, 'onChangeCapture') &&
					((ts.isConditionalExpression(expression) && this.textInputResult(expression)) ||
						(ts.isCallExpression(expression) && this.textInputTypeCall(expression))) &&
					!this.hasAncestorInputHandler(element)
				)
					return true;
			}
		}
		this.note(
			RULE.nativeChange,
			'warning',
			element,
			'This `<input>` has a dynamic `type`; if it can be a text field, use `onInput` for per-edit updates.',
		);
		return false;
	}

	rewriteElement(node: ts.JsxElement, ctx: Context) {
		if (this.bare.has(node)) {
			return (
				'<>' +
				this.span(node, node.openingElement.end, node.closingElement.getStart(this.sf), ctx) +
				'</>'
			);
		}
		const tag = node.openingElement.tagName;
		// A `descriptorChildren` component receives its children as elements, as
		// in React; `@if` or `@for` there would hand it a fragment instead.
		const declaration = ts.isIdentifier(tag) ? this.declarationOf(tag) : null;
		const entry = this.importOf(tag);
		const imported = entry && !entry.namespace && !entry.typeOnly ? entry : null;
		if (
			(declaration &&
				(ts.isVariableDeclaration(declaration) || ts.isFunctionDeclaration(declaration)) &&
				this.descriptorComponents.has(declaration)) ||
			(this.hasReactBridge && this.reactCompatTag(tag)) ||
			(imported?.module.startsWith('.') && this.options.descriptorChild?.(imported))
		) {
			return this.span(node, node.getStart(this.sf), node.end, DESCRIPTOR);
		}
		const name = this.calleeName(tag);
		const opening = node.openingElement;
		const radixSlot = ts.isPropertyAccessExpression(tag) && this.radixSlotMembers?.has(tag.name);
		if (ctx.template && (radixSlot || (ts.isIdentifier(tag) && isComponentName(tag.text)))) {
			const binding =
				declaration && ts.isFunctionDeclaration(declaration)
					? declaration.getStart(this.sf)
					: imported;
			const alias = imported && !imported.module.startsWith('.') ? imported : null;
			const plan = radixSlot || (binding !== null && this.options.elementChild?.(binding));
			const child = plan && this.singleElementChild(node);
			if (child && plan === true && !alias) {
				this.count(RULE.elementChildProp);
				return (
					this.span(opening, opening.getStart(this.sf), opening.end - 1, ctx) +
					' children={' +
					this.emit(child, PLAIN) +
					'} />'
				);
			}
			if (
				child &&
				plan === 'review-alias' &&
				alias &&
				declaration &&
				!ts.findAncestor(declaration, ts.isImportDeclaration)?.attributes
			)
				this.note(
					ELEMENT_CHILD_ALIAS,
					'error',
					opening,
					`TypeScript resolves \`${alias.module}\` to a selected component with an element-only slot. Verify the runtime alias before passing the element with \`children={...}\`.`,
				);
		}
		if (name === 'StrictMode') {
			// Octane's StrictMode is a pass-through wrapper.
			this.count(RULE.strictMode);
			return this.emitChildren(node, ctx);
		}
		if (name === 'Suspense' && ctx.template) return this.rewriteSuspense(node);
		if (ts.isPropertyAccessExpression(tag) && tag.name.text === 'Consumer') {
			if (this.isContext(tag.expression, tag)) return this.rewriteConsumer(node, ctx, tag);
		}
		return null;
	}

	/**
	 * Whether `node` is a React context, by where it comes from: a
	 * `createContext` call here, or an export the project knows is one. Only
	 * a package's export, which the codemod cannot see, is judged by its name.
	 */
	isContext(node: ts.Expression, member?: ts.PropertyAccessExpression) {
		if (!ts.isIdentifier(node)) return false;
		const declaration = this.declarationOf(node);
		if (declaration && ts.isVariableDeclaration(declaration)) {
			return !!declaration.initializer && this.createsContext(declaration.initializer);
		}
		const entry = declaration ? this.imports.get(declaration) : null;
		if (!entry || entry.namespace || entry.typeOnly) return false;
		const name = entry.imported === 'default' ? entry.local : entry.imported;
		const context = (entry.context ??=
			this.options.isContext?.(
				entry.module,
				entry.imported,
				entry.local,
				declaration != null && !!ts.findAncestor(declaration, ts.isImportDeclaration)?.attributes,
			) ?? /Context$/.test(name));
		if (context !== 'review-alias') return context;
		if (member && !ts.isJsxClosingElement(member.parent))
			this.note(
				CONTEXT_ALIAS,
				'error',
				member,
				`TypeScript resolves \`${entry.module}\` to a selected local export. Verify the runtime alias and its ${member.name.text} member before migrating it.`,
			);
		return false;
	}

	/**
	 * Whether `node` evaluates to a `createContext` result on every branch.
	 */
	createsContext(node: ts.Expression): boolean {
		node = skipParens(node);
		if (ts.isConditionalExpression(node)) {
			return this.createsContext(node.whenTrue) && this.createsContext(node.whenFalse);
		}
		return ts.isCallExpression(node) && this.calleeName(node.expression) === 'createContext';
	}

	private localProviderReadChange(context: ts.Identifier, capture: ts.Statement | undefined) {
		if (
			!this.source.includes('defineProperty') &&
			!(capture && this.source.includes('assign')) &&
			!this.source.includes('\\u')
		)
			return;
		const initial = this.constValue(context);
		const factory = initial && skipParens(initial);
		if (
			!factory ||
			!ts.isCallExpression(factory) ||
			this.reactHook(factory.expression) !== 'createContext'
		)
			return;
		let change: 'getter' | 'Provider replacement' = 'getter';
		const declaration = this.declarationOf(context);
		const references = this.localUses(context);
		const found = references.some((reference) => {
			let target: ts.Expression = reference;
			while (isWrapper(target.parent) && target.parent.expression === target)
				target = target.parent;
			const call = target.parent;
			if (
				!ts.isCallExpression(call) ||
				call.arguments[0] !== target ||
				call.questionDotToken ||
				!ts.isExpressionStatement(call.parent) ||
				call.parent.parent !== this.sf ||
				factory.end > call.pos ||
				call.end > context.pos
			)
				return false;
			const method = skipWrappers(call.expression);
			const object = ts.isPropertyAccessExpression(method) && skipWrappers(method.expression);
			if (
				!ts.isPropertyAccessExpression(method) ||
				method.questionDotToken ||
				!object ||
				!ts.isIdentifier(object) ||
				object.text !== 'Object' ||
				this.declarationOf(object)?.getSourceFile().hasNoDefaultLib !== true
			)
				return false;
			const [, keyArgument, descriptorArgument] = call.arguments;
			if (capture && method.name.text === 'assign' && call.arguments.length === 2) {
				if (
					this.sf.statements[this.sf.statements.indexOf(capture) - 1] !== call.parent ||
					hasEval(this.sf) ||
					this.localUses(object).some((use) => !inTypeNode(use)) ||
					references.some(
						(use) =>
							use !== reference &&
							!(declaration && ts.isVariableDeclaration(declaration) && use === declaration.name) &&
							!inTypeNode(use),
					)
				)
					return false;
				const data = skipWrappers(keyArgument);
				if (!ts.isObjectLiteralExpression(data) || data.properties.length !== 1) return false;
				const [property] = data.properties;
				const name = property.name;
				if (
					!name ||
					(!ts.isIdentifier(name) && !ts.isStringLiteral(name)) ||
					name.text !== 'Provider' ||
					!ts.isPropertyAssignment(property)
				)
					return false;
				const value = skipWrappers(property.initializer);
				const binding = ts.isIdentifier(value) && this.declarationOf(value);
				if (
					!ts.isArrowFunction(value) &&
					!ts.isFunctionExpression(value) &&
					!(
						binding &&
						ts.isFunctionDeclaration(binding) &&
						binding.parent === this.sf &&
						binding.body &&
						binding.name &&
						!binding.modifiers?.length &&
						renderUses(this.localUses(binding.name)).every((ref) => ref === value)
					)
				)
					return false;
				change = 'Provider replacement';
				return true;
			}
			const key = keyArgument && skipWrappers(keyArgument);
			const descriptor = descriptorArgument && skipWrappers(descriptorArgument);
			if (
				method.name.text !== 'defineProperty' ||
				!key ||
				!ts.isStringLiteralLike(key) ||
				key.text !== 'Provider' ||
				!descriptor ||
				!ts.isObjectLiteralExpression(descriptor)
			)
				return false;
			let getter = false;
			let setter = false;
			for (const property of descriptor.properties) {
				const name = property.name;
				if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) return false;
				if (name.text === 'configurable' || name.text === 'enumerable') continue;
				if (name.text !== 'get' && name.text !== 'set') return false;
				const value = ts.isPropertyAssignment(property) ? skipWrappers(property.initializer) : null;
				if (
					!ts.isMethodDeclaration(property) &&
					!(value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)))
				)
					return false;
				if (name.text === 'get') {
					if (getter) return false;
					getter = true;
				} else {
					if (setter) return false;
					setter = true;
				}
			}
			return getter;
		});
		return found ? change : undefined;
	}

	/**
	 * `typeof children === 'function'` also holds for a compiled children
	 * block, which renders through Octane rather than being called, so the
	 * check also asks `isChildrenBlock`.
	 */
	rewriteRenderProp(node: ts.BinaryExpression) {
		const op = node.operatorToken.kind;
		if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.EqualsEqualsToken) {
			return null;
		}
		if (!ts.isTypeOfExpression(node.left) || !ts.isStringLiteral(node.right)) return null;
		const operand = skipParens(node.left.expression);
		const name = ts.isIdentifier(operand)
			? operand.text
			: ts.isPropertyAccessExpression(operand)
				? operand.name.text
				: null;
		if (node.right.text !== 'function' || name !== 'children') return null;
		const parent = node.parent;
		if (ts.isBinaryExpression(parent) && /\bisChildrenBlock\(/.test(parent.getText(this.sf))) {
			return null;
		}
		this.count(RULE.renderProp);
		const check = this.require('octane', 'isChildrenBlock', false);
		return `(${this.span(node, node.getStart(this.sf), node.end, PLAIN)} && !${check}(${this.emit(operand, PLAIN)}))`;
	}

	/**
	 * The children of `node` as one renderable: the sole element, or a
	 * fragment around several.
	 */
	emitChildren(node: ts.JsxElement | ts.JsxFragment, ctx: Context) {
		const children = contentOf(node);
		if (children.length === 1 && isJsx(children[0])) return this.emit(children[0], ctx);
		const first = node.children[0];
		const last = node.children[node.children.length - 1];
		if (!first) return '<></>';
		return '<>' + this.span(node, first.pos, last.end, ctx) + '</>';
	}

	/**
	 * `<Ctx.Consumer>{(value) => …}</Ctx.Consumer>` reads the context in a
	 * nested template scope, where a hook is legal.
	 */
	rewriteConsumer(node: ts.JsxElement, ctx: Context, tag: ts.PropertyAccessExpression) {
		const children = contentOf(node);
		const render =
			children.length === 1 && ts.isJsxExpression(children[0]) ? children[0].expression : null;
		const fn = render && skipParens(render);
		if (
			!ctx.template ||
			!fn ||
			!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ||
			fn.parameters.length !== 1 ||
			ts.isBlock(fn.body)
		) {
			this.note(
				RULE.consumer,
				'error',
				node,
				'`Context.Consumer` does not exist in Octane; read the context with `use(Context)`.',
			);
			return null;
		}
		this.count(RULE.consumer);
		const useContext = this.require('octane', 'useContext', false);
		const param = this.emit(fn.parameters[0].name, PLAIN);
		const body = skipParens(fn.body);
		const output = isJsx(body) ? this.emit(body, TEMPLATE) : `<>{${this.emit(body, PLAIN)}}</>`;
		return `@{ const ${param} = ${useContext}(${this.emit(tag.expression, PLAIN)}); ${output} }`;
	}

	private suspenseFallback(node: ts.JsxElement, allowKey = false) {
		const attributes = node.openingElement.attributes.properties.filter(
			(a) =>
				!this.removed.has(a) &&
				!(allowKey && ts.isJsxAttribute(a) && a.name.getText(this.sf) === 'key'),
		);
		const fallback = attributes[0];
		if (
			attributes.length !== 1 ||
			!ts.isJsxAttribute(fallback) ||
			fallback.name.getText(this.sf) !== 'fallback' ||
			!fallback.initializer
		) {
			return null;
		}
		const value = fallback.initializer;
		return ts.isStringLiteral(value) || (ts.isJsxExpression(value) && value.expression)
			? value
			: null;
	}

	/**
	 * `<Suspense fallback={f}>…</Suspense>` is the template boundary
	 * `@try { … } @pending { f }`.
	 */
	rewriteSuspense(node: ts.JsxElement) {
		const value = this.suspenseFallback(node);
		if (!value) return null;
		let pending: string;
		if (ts.isStringLiteral(value)) pending = `<>{${value.getText(this.sf)}}</>`;
		else if (ts.isJsxExpression(value) && value.expression) {
			const expression = skipParens(value.expression);
			if (isJsx(expression)) pending = this.relative(this.emit(expression, TEMPLATE), expression);
			else if (isNullish(expression)) pending = '<></>';
			else pending = `<>{${this.emit(expression, PLAIN)}}</>`;
		} else return null;
		this.count(RULE.try);
		const body = this.relative(this.emitChildren(node, TEMPLATE), node, this.indentUnit);
		return this.absolute(this.block('@try', body) + ' ' + this.block('@pending', pending), node);
	}

	// Directive text is built relative to its first line: line 1 carries no
	// indentation and every later line is indented from that line's level.
	// `absolute` re-anchors it where it lands in the module.

	/**
	 * Source text emitted for `node`, re-based so `node`'s own line is level 0.
	 *
	 * @param deeper how far inside `node`'s line the text's own
	 *   first line sat, such as the children of an element
	 */
	relative(text: string, node: ts.Node, deeper: string = '') {
		const from = this.indentOf(node) + deeper;
		return text
			.split('\n')
			.map((line, i) => {
				if (i === 0) return line;
				if (line.trim() === '') return '';
				return line.startsWith(from) ? line.slice(from.length) : line.trimStart();
			})
			.join('\n');
	}

	/**
	 * @param text relative text
	 * @param node the node it replaces
	 */
	absolute(text: string, node: ts.Node) {
		const indent = this.indentOf(node);
		return text
			.split('\n')
			.map((line, i) => (i === 0 || line === '' ? line : indent + line))
			.join('\n');
	}

	/**
	 * `head { body }` on one line when the body fits on one, else with the body
	 * on its own lines one level in.
	 *
	 * @param body relative text
	 */
	block(head: string, body: string) {
		if (!body.includes('\n') && !body.startsWith('@') && head.length + body.length < 80) {
			return `${head} { ${body} }`;
		}
		const unit = this.indentUnit;
		const lines = body.split('\n').map((line) => (line === '' ? '' : unit + line));
		return `${head} {\n${lines.join('\n')}\n}`;
	}

	/**
	 * The text before `node` on its line.
	 */
	linePrefix(node: ts.Node) {
		const start = node.getStart(this.sf);
		return this.source.slice(this.source.lastIndexOf('\n', start - 1) + 1, start);
	}

	indentOf(node: ts.Node) {
		const prefix = this.linePrefix(node);
		return prefix.slice(0, prefix.length - prefix.trimStart().length);
	}

	/**
	 * Template control flow for a JSX child hole.
	 */
	rewriteHole(node: ts.JsxExpression) {
		if (!node.expression || node.dotDotDotToken) return null;
		const directive = this.directive(node.expression);
		if (directive === null) return this.textHole(node, node.expression);
		// Comments the directive did not carry over sit before it, as JSX
		// comments, since this is a children position.
		const lost = this.lostComments(node.getStart(this.sf) + 1, node.end - 1, directive)
			.map((comment) => `{/* ${commentText(comment)} */}\n`)
			.join('');
		return this.absolute(lost + directive, node);
	}

	/**
	 * A child hole the module's types prove is a string, number, or bigint,
	 * spelled as text so it compiles to a text binding rather than a
	 * renderable hole. React renders those values as text too.
	 */
	textHole(node: ts.JsxExpression, expression: ts.Expression) {
		if (!this.strictTypes || isTextSpelling(expression)) return null;
		const kind = textKind(this.typeOf(expression));
		if (kind === 0) return null;
		this.count(RULE.text);
		const value = this.emit(expression, PLAIN);
		let text: string;
		if (kind === 1) {
			const bare =
				ts.isIdentifier(expression) ||
				ts.isPropertyAccessExpression(expression) ||
				ts.isElementAccessExpression(expression) ||
				ts.isCallExpression(expression) ||
				ts.isParenthesizedExpression(expression) ||
				ts.isNonNullExpression(expression);
			text = `${bare ? value : `(${value})`} as string`;
		} else if (
			this.declaresHere(this.checker.resolveName('String', node, ts.SymbolFlags.Value, false))
		) {
			text = `\`\${${value}}\``;
		} else {
			text = `String(${value})`;
		}
		return (
			this.span(node, node.getStart(this.sf), expression.getStart(this.sf), PLAIN) +
			text +
			this.span(node, expression.end, node.end, PLAIN)
		);
	}

	/**
	 * Whether evaluating `node` can only produce a boolean, so `node && <X />`
	 * renders nothing when it is falsy, exactly as `@if` does. React renders `0`
	 * and `NaN` from a numeric left side, so anything unproven stays a hole.
	 */
	isBoolean(node: ts.Expression, resolving = new Set<ts.Expression>()): boolean {
		node = skipParens(node);
		if (ts.isIdentifier(node)) {
			const value = this.constValue(node);
			if (value === null || resolving.has(value)) return false;
			resolving.add(value);
			const result = this.isBoolean(value, resolving);
			resolving.delete(value);
			return result;
		}
		if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
			return true;
		}
		if (ts.isPrefixUnaryExpression(node)) {
			return node.operator === ts.SyntaxKind.ExclamationToken;
		}
		if (ts.isBinaryExpression(node)) {
			switch (node.operatorToken.kind) {
				case ts.SyntaxKind.EqualsEqualsEqualsToken:
				case ts.SyntaxKind.ExclamationEqualsEqualsToken:
				case ts.SyntaxKind.EqualsEqualsToken:
				case ts.SyntaxKind.ExclamationEqualsToken:
				case ts.SyntaxKind.LessThanToken:
				case ts.SyntaxKind.LessThanEqualsToken:
				case ts.SyntaxKind.GreaterThanToken:
				case ts.SyntaxKind.GreaterThanEqualsToken:
				case ts.SyntaxKind.InstanceOfKeyword:
				case ts.SyntaxKind.InKeyword:
					return true;
				case ts.SyntaxKind.AmpersandAmpersandToken:
				case ts.SyntaxKind.BarBarToken:
					return this.isBoolean(node.left, resolving) && this.isBoolean(node.right, resolving);
			}
			return false;
		}
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
			return (
				node.expression.text === 'Boolean' &&
				this.declarationOf(node.expression)?.getSourceFile() === esLib()
			);
		}
		return false;
	}

	/**
	 * The type of `node` in the project's program, which resolves imports and
	 * packages, or null when the program does not have this module.
	 */
	projectType(node: ts.Node): { type: ts.Type; checker: ts.TypeChecker } | null {
		return projectTypeAt(node, this.options.types);
	}

	/**
	 * The type of `expression`, from the project's program when it has this
	 * module, else from the module's own.
	 */
	typeOf(expression: ts.Node) {
		return this.projectType(expression)?.type ?? this.checker.getTypeAtLocation(expression);
	}

	/**
	 * Comments in `[from, to)` whose text `kept` does not already carry.
	 */
	lostComments(from: number, to: number, kept: string) {
		const scanner = ts.createScanner(
			ts.ScriptTarget.Latest,
			false,
			ts.LanguageVariant.Standard,
			this.source,
			undefined,
			from,
			to - from,
		);
		const lost: string[] = [];
		for (
			let token = scanner.scan();
			token !== ts.SyntaxKind.EndOfFileToken;
			token = scanner.scan()
		) {
			if (
				token !== ts.SyntaxKind.SingleLineCommentTrivia &&
				token !== ts.SyntaxKind.MultiLineCommentTrivia
			) {
				continue;
			}
			const text = scanner.getTokenText();
			if (!kept.includes(text.replaceAll('\n', LITERAL_NEWLINE)) && !kept.includes(text))
				lost.push(text);
		}
		return lost;
	}

	/**
	 * The template directive equivalent to a renderable expression, as
	 * relative text, or null.
	 */
	directive(expression: ts.Expression, componentRoot = false): string | null {
		const node = skipParens(expression);
		if (ts.isConditionalExpression(node)) return this.ifDirective(node, componentRoot);
		const unwrapped = skipWrappers(expression);
		if (
			ts.isBinaryExpression(unwrapped) &&
			unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
		) {
			if (
				node === unwrapped &&
				(this.isBoolean(unwrapped.left) ||
					(this.strictTypes && isBooleanGuardType(this.typeOf(unwrapped.left))))
			) {
				const condition = componentRoot ? literalCondition(unwrapped.left) : undefined;
				const arm = this.arm(
					unwrapped.right,
					componentRoot && (condition === undefined || condition === 'truthy'),
				);
				if (arm !== null && arm !== '') {
					this.count(RULE.if);
					return this.block(`@if (${this.emit(unwrapped.left, PLAIN)})`, arm);
				}
			}
			if (this.strong && this.target === 'tsrx' && containsDirectJsx(unwrapped.right)) {
				let name = 'child';
				while (this.declared.has(name) || this.readsGlobal(name)) name += '_';
				this.declared.add(name);
				const expr = this.relative(this.emit(skipParens(expression), PLAIN), expression);
				return `@{ const ${name} = ${expr}; <>{${name}}</> }`;
			}
			return null;
		}
		if (ts.isCallExpression(node)) return this.forDirective(node, componentRoot);
		return null;
	}

	/**
	 * The relative template text for one directive arm: an element, a nested
	 * directive, or '' for nothing. An arm that is only a value is null; the
	 * caller decides whether it may become a `{value}` hole.
	 */
	arm(expression: ts.Expression, componentRoot = false): string | null {
		const node = skipParens(expression);
		if (isJsx(node)) {
			if (componentRoot) this.checkNativeOutput(node);
			return this.relative(this.emit(node, TEMPLATE), node);
		}
		if (isNullish(node)) return '';
		const directive = this.directive(node, componentRoot);
		// A retained map is a JSX hole, which needs a fragment inside a directive arm.
		return directive?.startsWith('{') ? `<>${directive}</>` : directive;
	}

	/** The same unkeyed input keeps its live value when only its default changes. */
	private conditionalInputDefault(node: ts.ConditionalExpression) {
		const test = skipParens(node.condition);
		if (!ts.isIdentifier(test)) return null;
		const [yes, no] = [node.whenTrue, node.whenFalse].map((arm) => {
			const element = skipParens(arm);
			if (
				!ts.isJsxSelfClosingElement(element) ||
				!ts.isIdentifier(element.tagName) ||
				element.tagName.text !== 'input' ||
				element.typeArguments ||
				element.attributes.properties.length !== 1
			)
				return null;
			const [attribute] = element.attributes.properties;
			if (!ts.isJsxAttribute(attribute) || attribute.name.getText(this.sf) !== 'defaultValue')
				return null;
			const value = attribute.initializer;
			return value && ts.isStringLiteral(value) && !/[&\r\n]/.test(value.text) ? value.text : null;
		});
		if (
			yes === null ||
			no === null ||
			!fixedBinding(this.checker, test, node) ||
			!initializedBefore(this.checker, test, node) ||
			this.lostComments(node.getStart(this.sf), node.end, '').length
		)
			return null;
		this.count(RULE.if);
		const condition = this.emit(test, PLAIN);
		return `<input defaultValue={${condition} ? ${JSON.stringify(yes)} : ${JSON.stringify(no)}} />`;
	}

	ifDirective(node: ts.ConditionalExpression, componentRoot = false) {
		const shared = this.conditionalInputDefault(node);
		if (shared !== null) return shared;
		const literal = componentRoot ? literalCondition(node.condition) : undefined;
		let whenTrue = this.arm(
			node.whenTrue,
			componentRoot && (literal === undefined || literal === 'truthy'),
		);
		let whenFalse = this.arm(node.whenFalse, componentRoot && literal !== 'truthy');
		// A ternary between two values is a value; one with an element on
		// either side is control flow, and a value arm is a hole in a fragment:
		// a bare `{value}` arm is a JavaScript block, not a hole.
		if (whenTrue === null && whenFalse === null) return null;
		if ((whenTrue ?? '') === '' && (whenFalse ?? '') === '') return null;
		whenTrue ??= `<>{${this.emit(skipParens(node.whenTrue), PLAIN)}}</>`;
		whenFalse ??= `<>{${this.emit(skipParens(node.whenFalse), PLAIN)}}</>`;
		this.count(RULE.if);
		const condition = this.emit(node.condition, PLAIN);
		if (whenTrue === '') {
			const negated = /^[\w$.]+$/.test(condition) ? `!${condition}` : `!(${condition})`;
			return this.block(`@if (${negated})`, whenFalse);
		}
		const then = this.block(`@if (${condition})`, whenTrue);
		return whenFalse === '' ? then : then + ' ' + this.block('@else', whenFalse);
	}

	private reportOpaqueMap(node: ts.CallExpression) {
		this.note(
			RULE.for,
			'error',
			node,
			'This receiver can override .map() and inspect the React elements its callback returns. Keep this list in React or verify its map behavior before porting it.',
		);
	}

	/**
	 * `items.map((item, i) => <Row key={item.id} />)` is
	 * `@for (const item of items; index i; key item.id) { <Row /> }`.
	 */
	forDirective(node: ts.CallExpression, componentRoot: boolean) {
		const callee = node.expression;
		if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'map') return null;
		const fn = node.arguments[0];
		if (!fn) return null;
		const callback = skipWrappers(fn);
		// Even a retained arrow can observe the enclosing renderer's invocation.
		if (
			ts.isArrowFunction(callback) &&
			(ts.isBlock(callback.body) ? returnsJsx(callback.body.statements) : hasJsx(callback.body)) &&
			readsFunctionContext(callback, this.checker)
		) {
			this.note(
				MAP_CALLBACK_SCOPE,
				'error',
				node,
				'The migrated component can change this arrow callback’s access to this, arguments, or new.target. Review these reads before porting the map.',
			);
			return null;
		}
		if (node.arguments.length !== 1 || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)))
			return null;
		if (fn.parameters.length === 0 || fn.parameters.length > 2) return null;
		if (fn.parameters.some((p) => p.initializer || p.dotDotDotToken)) return null;
		const [item, index] = fn.parameters;
		if (index && !ts.isIdentifier(index.name)) return null;
		// `@for (const items of items)` would read `items` in its own TDZ.
		const bound = new Set([...bindingNames(item.name), ...(index ? bindingNames(index.name) : [])]);
		const iterable = callee.expression;
		const receiver = skipWrappers(iterable);
		const literal = ts.isArrayLiteralExpression(receiver) ? receiver : null;
		if (literal?.elements.some(ts.isOmittedExpression)) return null;
		if (literal && reads(iterable, (name) => bound.has(name.text))) {
			// Direct eval can observe the callback arguments or the generated loop's bindings.
			if (reads(node, (name) => name.text === 'eval' && !isPropertyName(name))) return null;
			if (
				reads(iterable, (name) => {
					if (!bound.has(name.text) || isPropertyName(name)) return false;
					const decl = this.declarationOf(name);
					return (
						decl?.getSourceFile() !== this.sf || decl.pos < iterable.pos || decl.end > iterable.end
					);
				})
			)
				return null;
		}
		// Retaining an ordinary callback keeps its own function context.
		if (ts.isFunctionExpression(fn) && readsFunctionContext(fn.body, this.checker)) return null;
		// A row that writes an outer variable (`n++`) needs every row to run in
		// order; an `@for` row can be skipped.
		if (this.writesOuter(fn)) return null;

		let setup: ts.Statement[] = [];
		let skipsRow = false;
		let output: ts.Expression;
		if (ts.isBlock(fn.body)) {
			const statements = fn.body.statements;
			const last = statements[statements.length - 1];
			if (
				last &&
				ts.isSwitchStatement(last) &&
				!literal &&
				!isPrimitiveLiteral(last.expression) &&
				!fn.asteriskToken &&
				!fn.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
				last.caseBlock.clauses.some((clause) => clauseReturnsJsx(clause.statements) === true)
			) {
				this.reportOpaqueMap(node);
			}
			if (!last || !ts.isReturnStatement(last) || !last.expression) return null;
			setup = statements.slice(0, -1);
			const exit = this.emptyArmExit(setup);
			if (exit === null) return null;
			skipsRow = exit;
			output = last.expression;
		} else output = fn.body;
		const root = skipParens(output);
		if (!isJsx(root) && !ts.isConditionalExpression(root)) return null;

		const attribute = rowKey(root);
		let key: ts.Expression | null = null;
		if (attribute) {
			// The original callback evaluates its guard before it reads the row key.
			if (skipsRow || ts.isConditionalExpression(root)) return null;
			const value = attribute.initializer;
			key = (value && ts.isJsxExpression(value) ? value.expression : value) ?? null;
			if (!key) return null;
			if (this.readsLocals(key, setup)) {
				this.note(
					RULE.for,
					'warning',
					attribute,
					'This row key reads a value computed in the row, so the list stays a `.map()`.',
				);
				return null;
			}
			if (setup.length && !this.rowKeyCanMove(key, item, iterable, setup)) {
				this.note(
					RULE.for,
					'warning',
					attribute,
					'This row runs setup before reading its key, so the list stays a `.map()`.',
				);
				return null;
			}
		}
		if (!literal) this.reportOpaqueMap(node);
		if (attribute && key && !this.stableRowKey(key, item, iterable)) {
			const open = attribute.parent.parent;
			const children = ts.isJsxElement(root) ? root.children : [];
			const dynamic = (value: ts.JsxAttributeValue | ts.JsxChild | undefined) => {
				if (!value || ts.isJsxText(value) || ts.isStringLiteral(value)) return false;
				if (!ts.isJsxExpression(value)) return true;
				if (!value.expression) return false;
				const expression = skipWrappers(value.expression);
				return !(
					isPrimitiveLiteral(expression) ||
					(ts.isIdentifier(expression) &&
						fixedBinding(this.checker, expression, expression) &&
						initializedBefore(this.checker, expression, expression))
				);
			};
			if (
				!ts.isIdentifier(open.tagName) ||
				open.attributes.properties.some(
					(a) => a !== attribute && (ts.isJsxSpreadAttribute(a) || dynamic(a.initializer)),
				) ||
				children.some(dynamic)
			) {
				const ordered = this.orderedMapRow(node, fn, open, attribute, children);
				if (ordered !== null) return ordered;
				this.note(
					RULE.for,
					'error',
					attribute,
					'This row can evaluate JSX props or children before its key. Keep their original evaluation order before porting the list.',
				);
				return null;
			}
		}
		if (!literal) return null;
		if (fn.asteriskToken || fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
			this.note(
				RULE.for,
				'error',
				node,
				'An @for row would discard this callback’s promise or iterator. Review the retained .map() call for suspension or iteration.',
			);
			return null;
		}
		if (
			ts.isFunctionExpression(fn) &&
			fn.name &&
			(this.localUses(fn.name).length ||
				reads(
					fn,
					(name) =>
						name.text === 'eval' &&
						!isPropertyName(name) &&
						!declaresName(name) &&
						!inTypeNode(name),
				))
		) {
			this.note(
				MAP_CALLBACK_SCOPE,
				'error',
				node,
				'An @for row cannot preserve this map callback’s local function name. Keep the original map callback until these references are migrated explicitly.',
			);
			return null;
		}
		if (fn.parameters.some((parameter) => readsFunctionContext(parameter, this.checker))) {
			this.note(
				MAP_CALLBACK_SCOPE,
				'error',
				node,
				'An @for row cannot preserve this callback’s access to this, arguments, or new.target. Keep the original map callback until these reads are migrated explicitly.',
			);
			return null;
		}
		if (attribute) {
			this.removed.add(attribute);
			const opening = attribute.parent.parent;
			if (
				ts.isJsxOpeningElement(opening) &&
				opening.attributes.properties.length === 1 &&
				this.calleeName(opening.tagName) === 'Fragment'
			)
				this.bare.add(opening.parent);
		}
		if (
			(componentRoot || this.nativeOutputMaps?.has(node)) &&
			literal.elements.some((element) => !ts.isSpreadElement(element)) &&
			(!skipsRow || this.mapRowCanRender(item, literal, setup))
		)
			this.checkNativeOutput(root);
		const arm = ts.isConditionalExpression(root)
			? this.ifDirective(root)
			: this.relative(this.emit(root, TEMPLATE), root);
		if (arm === null) return null;
		if (index && this.patternReadsOrdinal(item.name, index)) {
			this.note(
				MAP_PARAMETER_TDZ,
				'error',
				node,
				'An @for row initializes its index before this parameter pattern can read it. Review the original callback’s initialization order.',
			);
		}
		const mutable = (name: ts.Identifier) =>
			!fixedBinding(this.checker, name, name, undefined, (use) => !isPropertyName(use));
		if (
			(index && ts.isIdentifier(index.name) && mutable(index.name)) ||
			(!ts.isIdentifier(item.name) &&
				reads(
					item.name,
					(name) => ts.isBindingElement(name.parent) && name.parent.name === name && mutable(name),
				))
		) {
			this.note(
				MAP_PARAMETER_WRITE,
				'error',
				node,
				'Cannot prove this map parameter stays unchanged in an @for row. Exclude the source from migration or keep the parameter unchanged.',
			);
		}
		this.count(RULE.for);
		let source = this.emit(callee.expression, PLAIN);
		if (callee.questionDotToken) source = `${source} ?? []`;
		let header = `@for (const ${this.emit(item.name, PLAIN)} of ${source}`;
		if (index) header += `; index ${index.name.getText(this.sf)}`;
		if (key) header += `; key ${this.emit(key, PLAIN)}`;
		else if (this.strong) {
			this.note(
				RULE.for,
				'warning',
				node,
				'Strong mode needs a keyed `@for`; add `key <item id>` to the header.',
			);
		}
		header += ')';
		if (setup.length === 0) return this.block(header, arm);
		const statements = this.relative(
			this.span(fn.body, setup[0].getStart(this.sf), setup[setup.length - 1].end, PLAIN),
			setup[0],
		);
		return this.block(header, statements + '\n' + arm);
	}

	private patternReadsOrdinal(pattern: ts.BindingName, ordinal: ts.ParameterDeclaration): boolean {
		const nonCoercingBinary = (op: ts.SyntaxKind) =>
			op === ts.SyntaxKind.CommaToken ||
			op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
			op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
		const safeObjectSpread = (expression: ts.Expression) => {
			const source = skipWrappers(expression);
			// A fresh record proven below has only own data properties to copy.
			return ts.isObjectLiteralExpression(source) && safePrefix(source);
		};
		const safePrefix = (expr: ts.Expression): boolean => {
			const value = skipWrappers(expr);
			if (isPrimitiveLiteral(value)) return true;
			if (ts.isVoidExpression(value)) return safePrefix(value.expression);
			if (ts.isBinaryExpression(value))
				return (
					nonCoercingBinary(value.operatorToken.kind) &&
					safePrefix(value.left) &&
					safePrefix(value.right)
				);
			if (ts.isArrayLiteralExpression(value))
				return value.elements.every(
					(element) => ts.isOmittedExpression(element) || safePrefix(element),
				);
			return (
				ts.isObjectLiteralExpression(value) &&
				value.properties.every((property) =>
					ts.isSpreadAssignment(property)
						? safeObjectSpread(property.expression)
						: ts.isPropertyAssignment(property) &&
							(!ts.isComputedPropertyName(property.name) ||
								isPrimitiveLiteral(property.name.expression)) &&
							safePrefix(property.initializer),
				)
			);
		};
		const branchCondition = (expression: ts.Expression) => {
			const value = skipWrappers(expression);
			// A fresh array with literal spreads is truthy if its iterators finish.
			// Branch detection can use that result even when iteration can throw.
			if (
				ts.isArrayLiteralExpression(value) &&
				value.elements.every((element) => {
					if (!ts.isSpreadElement(element))
						return ts.isOmittedExpression(element) || safePrefix(element);
					const source = skipWrappers(element.expression);
					return ts.isArrayLiteralExpression(source) && safePrefix(source);
				})
			)
				return 'truthy';
			if (!safePrefix(value)) return undefined;
			// For the allowed unary + and -, the operand has the same truthiness.
			const literal = ts.isPrefixUnaryExpression(value) ? skipWrappers(value.operand) : value;
			if (ts.isBigIntLiteral(literal))
				return /^(?:0[xXoObB])?0+n$/.test(literal.text) ? 'falsy' : 'truthy';
			return literalCondition(literal);
		};
		// Once a value can interrupt evaluation, a later read is no longer proven.
		const readsInOrder = (expressions: readonly ts.Expression[]) => {
			for (const expression of expressions) {
				// The source is evaluated before iteration or property copying.
				if (ts.isSpreadElement(expression)) return readsOrdinal(expression.expression);
				if (readsOrdinal(expression)) return true;
				if (!safePrefix(expression)) return false;
			}
			return false;
		};
		// Whether evaluating `callee` for `read` is proven to finish. A member
		// getter can throw first.
		const reachesCall = (callee: ts.Expression, read: ts.Expression) => {
			if (ts.isArrowFunction(callee)) return true;
			if (!ts.isIdentifier(callee)) return false;
			// A binding in the current parameter list may still be uninitialized.
			const declaration = this.declarationOf(callee);
			if (
				declaration &&
				(ts.isParameter(declaration) || ts.isBindingElement(declaration)) &&
				ts.findAncestor(declaration, ts.isParameter)?.parent === ordinal.parent
			) {
				const element = ts.findAncestor(read, ts.isBindingElement);
				return !!element && declaration.end <= element.pos;
			}
			return true;
		};
		const readsOrdinal = (expr: ts.Expression | undefined): boolean => {
			if (!expr) return false;
			const read = skipWrappers(expr);
			if (ts.isIdentifier(read)) return this.declarationOf(read) === ordinal;
			if (ts.isTypeOfExpression(read) || ts.isVoidExpression(read) || ts.isDeleteExpression(read))
				return readsOrdinal(read.expression);
			if (ts.isPrefixUnaryExpression(read))
				return (
					read.operator !== ts.SyntaxKind.PlusPlusToken &&
					read.operator !== ts.SyntaxKind.MinusMinusToken &&
					readsOrdinal(read.operand)
				);
			if (ts.isPropertyAccessExpression(read)) return readsOrdinal(read.expression);
			if (ts.isConditionalExpression(read)) {
				if (readsOrdinal(read.condition)) return true;
				const condition = branchCondition(read.condition);
				return (
					condition !== undefined &&
					readsOrdinal(condition === 'truthy' ? read.whenTrue : read.whenFalse)
				);
			}
			if (ts.isTemplateExpression(read)) {
				for (const { expression } of read.templateSpans) {
					if (readsOrdinal(expression)) return true;
					// Each interpolation is coerced to text before the next one runs.
					if (!isPrimitiveLiteral(expression)) return false;
				}
				return false;
			}
			if (ts.isTaggedTemplateExpression(read)) {
				const tag = skipWrappers(read.tag);
				if (readsOrdinal(tag)) return true;
				// The tag is evaluated first, then the substitutions, uncoerced.
				return (
					(ts.isFunctionExpression(tag) || reachesCall(tag, read)) &&
					ts.isTemplateExpression(read.template) &&
					readsInOrder(read.template.templateSpans.map(({ expression }) => expression))
				);
			}
			if (ts.isArrayLiteralExpression(read))
				return readsInOrder(read.elements.filter((element) => !ts.isOmittedExpression(element)));
			if (ts.isObjectLiteralExpression(read)) {
				for (const property of read.properties) {
					if (ts.isSpreadAssignment(property)) {
						if (readsOrdinal(property.expression)) return true;
						if (!safeObjectSpread(property.expression)) return false;
						continue;
					}
					if (ts.isComputedPropertyName(property.name)) {
						const key = property.name.expression;
						if (readsOrdinal(key)) return true;
						if (!isPrimitiveLiteral(key)) return false;
					}
					if (ts.isShorthandPropertyAssignment(property)) return readsOrdinal(property.name);
					if (ts.isPropertyAssignment(property)) {
						if (readsOrdinal(property.initializer)) return true;
						if (!safePrefix(property.initializer)) return false;
					}
				}
				return false;
			}
			if (ts.isElementAccessExpression(read)) {
				if (readsOrdinal(read.expression)) return true;
				const receiver = skipWrappers(read.expression);
				// A safe prefix can still produce a nullish receiver.
				return (
					safePrefix(receiver) &&
					(!ts.isOptionalChain(read) ||
						(!ts.isBinaryExpression(receiver) && literalCondition(receiver) !== 'nullish')) &&
					readsOrdinal(read.argumentExpression)
				);
			}
			if (ts.isNewExpression(read)) {
				const constructor = skipWrappers(read.expression);
				// A plain inline class finishes defining itself before the arguments run.
				return (
					ts.isClassExpression(constructor) &&
					!constructor.heritageClauses?.length &&
					!constructor.modifiers?.length &&
					constructor.members.every(
						(member) =>
							ts.isConstructorDeclaration(member) &&
							!member.modifiers?.length &&
							member.parameters.every((parameter) => !ts.getDecorators(parameter)?.length),
					) &&
					readsInOrder(read.arguments ?? [])
				);
			}
			if (ts.isCallExpression(read)) {
				if (readsOrdinal(read.expression)) return true;
				const callee = skipWrappers(read.expression);
				if (
					ts.isArrowFunction(callee) &&
					!callee.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
					callee.parameters.length === 0 &&
					read.arguments.length === 0
				) {
					if (!ts.isBlock(callee.body)) return readsOrdinal(callee.body);
					if (callee.body.statements.length !== 1) return false;
					const [statement] = callee.body.statements;
					return ts.isReturnStatement(statement) && readsOrdinal(statement.expression);
				}
				// Optional calls can skip their arguments, and earlier arguments can
				// interrupt evaluation before the ordinal read.
				if (!ts.isArrowFunction(callee) && ts.isOptionalChain(read)) return false;
				return reachesCall(callee, read) && readsInOrder(read.arguments);
			}
			if (!ts.isBinaryExpression(read)) return false;
			const op = read.operatorToken.kind;
			if (
				op === ts.SyntaxKind.AmpersandAmpersandToken ||
				op === ts.SyntaxKind.BarBarToken ||
				op === ts.SyntaxKind.QuestionQuestionToken
			) {
				if (readsOrdinal(read.left)) return true;
				const condition = branchCondition(read.left);
				if (condition === undefined) return false;
				const reachesRight =
					op === ts.SyntaxKind.AmpersandAmpersandToken
						? condition === 'truthy'
						: op === ts.SyntaxKind.BarBarToken
							? condition !== 'truthy'
							: condition === 'nullish';
				return reachesRight && readsOrdinal(read.right);
			}
			// Ordinary non-assignment operators read operands before coercion.
			// A private brand operand is not a proven prefix, so the scan stops there.
			return (
				(op < ts.SyntaxKind.FirstAssignment || op > ts.SyntaxKind.LastAssignment) &&
				readsInOrder([read.left, read.right])
			);
		};
		return (
			!ts.isIdentifier(pattern) &&
			pattern.elements.some(
				(element) =>
					ts.isBindingElement(element) &&
					(readsOrdinal(element.initializer) ||
						(element.propertyName &&
							ts.isComputedPropertyName(element.propertyName) &&
							readsOrdinal(element.propertyName.expression)) ||
						this.patternReadsOrdinal(element.name, ordinal)),
			)
		);
	}

	/**
	 * Whether `fn` assigns a variable declared outside it.
	 */
	writesOuter(fn: ts.ArrowFunction | ts.FunctionExpression) {
		const visit: (node: ts.Node) => boolean = (node) => {
			let target: ts.Expression | null = null;
			if (
				ts.isBinaryExpression(node) &&
				node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
				node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
			) {
				target = node.left;
			} else if (
				(ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken ||
					node.operator === ts.SyntaxKind.MinusMinusToken)
			) {
				target = node.operand;
			}
			const assigned = target && skipParens(target);
			if (assigned && ts.isIdentifier(assigned)) {
				const declaration = this.declarationOf(assigned);
				if (declaration && (declaration.pos < fn.pos || declaration.end > fn.end)) return true;
			}
			return ts.forEachChild(node, visit) ?? false;
		};
		return visit(fn.body);
	}

	/** True for an early empty exit, null for an early exit with a value. */
	emptyArmExit(statements: ts.Statement[]): boolean | null {
		let exits = false;
		const exitsWithValue = (node: ts.Node): true | undefined => {
			if (isFunctionLike(node)) return;
			if (ts.isReturnStatement(node)) {
				exits = true;
				return node.expression && !isNullish(node.expression) ? true : undefined;
			}
			return node.forEachChild(exitsWithValue);
		};
		return statements.some(exitsWithValue) ? null : exits;
	}

	/** A literal row remains after a single numeric equality guard skips its match. */
	private mapRowCanRender(
		item: ts.ParameterDeclaration,
		literal: ts.ArrayLiteralExpression,
		setup: ts.Statement[],
	) {
		const [guard] = setup;
		if (setup.length !== 1 || !ts.isIfStatement(guard) || guard.elseStatement) return false;
		const branch = guard.thenStatement;
		const exit =
			ts.isBlock(branch) && branch.statements.length === 1 ? branch.statements[0] : branch;
		const test = skipParens(guard.expression);
		if (
			!ts.isReturnStatement(exit) ||
			!ts.isBinaryExpression(test) ||
			test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
		)
			return false;
		const left = skipWrappers(test.left);
		const right = skipWrappers(test.right);
		const compared =
			ts.isIdentifier(left) && this.declarationOf(left) === item
				? right
				: ts.isIdentifier(right) && this.declarationOf(right) === item
					? left
					: null;
		const skipped = compared === null ? undefined : numericConstantValue(compared);
		return (
			skipped !== undefined &&
			literal.elements.some((element) => {
				const value = numericConstantValue(element);
				return value !== undefined && value !== skipped;
			})
		);
	}

	// The automatic JSX runtime receives props (including children) before its
	// separate key argument. Keep a block-body map so the compiler builds every
	// row value before rendering any of them.
	private orderedMapRow(
		call: ts.CallExpression,
		fn: ts.ArrowFunction | ts.FunctionExpression,
		open: ts.JsxOpeningLikeElement,
		key: ts.JsxAttribute,
		children: readonly ts.JsxChild[],
	) {
		const tag = open.tagName;
		const props = open.attributes.properties;
		const declaration = ts.isIdentifier(tag) && this.declarationOf(tag);
		if (
			!ts.isArrowFunction(fn) ||
			ts.isBlock(fn.body) ||
			fn.modifiers?.length ||
			!ts.isIdentifier(tag) ||
			open.typeArguments ||
			!(
				(declaration && ts.isFunctionDeclaration(declaration)) ||
				/^[a-z][a-z0-9]*$/.test(tag.text)
			) ||
			!this.options.automaticReactJsx ||
			this.lostComments(call.getStart(this.sf), call.end, '').length
		)
			return null;
		const names = new Set<string>();
		for (const prop of props) {
			if (
				!ts.isJsxAttribute(prop) ||
				!ts.isIdentifier(prop.name) ||
				names.has(prop.name.text) ||
				(prop.initializer && hasJsx(prop.initializer)) ||
				/^(?:children|ref|dangerouslySetInnerHTML)$|^on[A-Z]/.test(prop.name.text)
			)
				return null;
			names.add(prop.name.text);
		}
		const content = withoutJsxIndentation(children);
		const [child] = content;
		if (
			content.length &&
			!(
				content.length === 1 &&
				ts.isJsxExpression(child) &&
				child.expression &&
				!child.dotDotDotToken &&
				!hasJsx(child.expression)
			)
		)
			return null;
		const fields = props.filter((prop) => prop !== key).map((prop) => this.emit(prop, PLAIN));
		if (child) fields.push('children=' + this.emit(child, DESCRIPTOR));
		fields.push(this.emit(key, PLAIN));
		const row = '<' + this.emit(tag, PLAIN) + ' ' + fields.join(' ') + ' />';
		const head =
			this.span(call, call.getStart(this.sf), fn.getStart(this.sf), PLAIN) +
			this.span(fn, fn.getStart(this.sf), fn.body.getStart(this.sf), PLAIN);
		const tail = this.span(call, fn.end, call.end, PLAIN);
		return '{' + head + '{ return ' + row + '; }' + tail + '}';
	}

	private stableRowKey(key: ts.Expression, item: ts.ParameterDeclaration, iterable: ts.Expression) {
		if (isPrimitiveLiteral(key)) return true;
		key = skipWrappers(key);
		const source = skipWrappers(iterable);
		return (
			ts.isIdentifier(key) &&
			this.declarationOf(key) === item &&
			ts.isArrayLiteralExpression(source) &&
			source.elements.every(isPrimitiveLiteral) &&
			fixedBinding(this.checker, key, key)
		);
	}

	/** An @for header evaluates its key before the row body runs. */
	rowKeyCanMove(
		key: ts.Expression,
		item: ts.ParameterDeclaration,
		iterable: ts.Expression,
		setup: ts.Statement[],
	) {
		if (!ts.isIdentifier(item.name)) return false;
		if (this.stableRowKey(key, item, iterable)) return true;

		// Even an accessor key can precede initialization that reads nothing.
		return (
			setup.every(
				(statement) =>
					ts.isVariableStatement(statement) &&
					(statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const &&
					statement.declarationList.declarations.every(
						({ name, initializer }) =>
							ts.isIdentifier(name) && initializer !== undefined && isPrimitiveLiteral(initializer),
					),
			) && !reads(key, (name) => name.text === 'eval' && !isPropertyName(name))
		);
	}

	readsLocals(expression: ts.Node, statements: ts.Statement[]) {
		const declared = new Set(
			statements
				.filter(ts.isVariableStatement)
				.flatMap((statement) => statement.declarationList.declarations)
				.flatMap((declaration) => bindingNames(declaration.name)),
		);
		return reads(expression, (name) => declared.has(name.text));
	}

	// ---------------------------------------------------------------- components

	/**
	 * Rewrite a component whose last statement returns JSX as a template body:
	 * `function C() { setup; return <div /> }` is `function C() @{ setup; <div /> }`.
	 */
	rewriteComponent(node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) {
		if (!node.body || !this.isComponent(node)) return null;
		if (node.asteriskToken || node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
			return null;
		const body = node.body;

		if (!ts.isBlock(body)) {
			const inner = skipParens(body);
			const output = this.output(inner);
			if (output === null) return null;
			const head = this.head(node, body.getStart(this.sf));
			this.markTemplate();
			if (inner !== body && this.startsLine(inner)) {
				// `=> (\n\t<div />\n)` keeps its layout with the parens as braces.
				return (
					head +
					'@{' +
					this.source.slice(body.getStart(this.sf) + 1, inner.getStart(this.sf)) +
					output +
					this.source.slice(inner.end, body.end - 1).replace(/\)\s*$/, '') +
					'}'
				);
			}
			return head + '@{ ' + output + ' }';
		}

		const statements = body.statements;
		const last = statements[statements.length - 1];
		if (!last || !ts.isReturnStatement(last) || !last.expression) return null;
		const guard = statements.findIndex((s, i) => i < statements.length - 1 && guardReturn(s));
		if (guard !== -1) {
			const output = this.rewriteGuards(node, body, guard);
			if (output !== null) return output;
		}
		const inner = skipParens(last.expression);
		// A template body has one output; any other early `return <A />` would
		// render through runtime descriptors, so the plain function stays.
		const setupStatements = statements.slice(0, -1);
		if (guard !== -1 || returnsJsx(setupStatements)) {
			if (
				this.options.localReactClass &&
				isJsx(inner) &&
				this.moduleComponent(node) &&
				setupStatements.every(
					(statement) =>
						ts.isVariableStatement(statement) ||
						(ts.isIfStatement(statement) &&
							!statement.elseStatement &&
							literalCondition(statement.expression) !== 'truthy'),
				) &&
				this.options.automaticReactJsx
			)
				this.checkNativeOutput(inner, false, true);
			return null;
		}
		let output = this.output(inner);
		if (output === null) return null;
		this.checkIntlFactoryResources(setupStatements);
		const head = this.head(node, body.getStart(this.sf));
		this.markTemplate();

		if (this.startsLine(inner)) {
			// `return (\n\t\t<div>…` sits one level deeper than the statements.
			output = this.absolute(this.relative(output, inner), last);
		}
		// A comment inside `return ( … )` becomes a setup comment.
		const indent = this.indentOf(last);
		const lost = [
			...this.lostComments(last.getStart(this.sf), inner.getStart(this.sf), output),
			...this.lostComments(inner.end, last.end, output),
		];
		output =
			lost.map((comment) => comment.replaceAll('\n', '\n' + indent) + '\n' + indent).join('') +
			output;
		const previous = statements[statements.length - 2];
		const setup = previous ? this.span(body, body.getStart(this.sf) + 1, previous.end, PLAIN) : '';
		const gap = this.source.slice(
			previous ? previous.end : body.getStart(this.sf) + 1,
			last.getStart(this.sf),
		);
		return head + '@{' + setup + gap + output + this.source.slice(last.end, body.end - 1) + '}';
	}

	/**
	 * A component with `if (c) return <A />;` guards: each becomes
	 * `@if (c) { <A /> } @else { …the rest }`, since a template body has one
	 * output. The setup before the first guard stays as it was.
	 *
	 * @param first the index of the first guard
	 */
	rewriteGuards(
		node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction,
		body: ts.Block,
		first: number,
	) {
		const statements = body.statements;
		const last = statements[statements.length - 1] as ts.ReturnStatement;
		// Setup before the first guard stays in the body, which may return a
		// value early; the rest moves into arms, which may only return nothing.
		const rest = statements.slice(first + 1, -1).filter((statement) => !guardReturn(statement));
		if (returnsJsx(statements.slice(0, first)) || this.emptyArmExit(rest) === null) return null;
		const checkRoot =
			this.options.localReactClass !== undefined || this.options.localReactContext !== undefined;
		const terminal = checkRoot
			? statements.findIndex(
					(statement, index) =>
						index >= first &&
						ts.isIfStatement(statement) &&
						guardReturn(statement) &&
						literalCondition(statement.expression) === 'truthy',
				)
			: -1;
		const output = this.arm(last.expression as ts.Expression, checkRoot && terminal === -1);
		if (output === null) return null;
		this.checkIntlFactoryResources(statements.slice(0, first));
		const chain: (from: number) => string = (from) => {
			let at = from;
			while (at < statements.length - 1 && !guardReturn(statements[at])) at++;
			// Comments before the first guard stay in the body's own text.
			const lead =
				from > first
					? this.lostComments(statements[from - 1].end, statements[from].getStart(this.sf), '')
					: [];
			const prefix =
				lead.map((comment) => comment + '\n').join('') +
				(at > from
					? this.relative(
							this.span(body, statements[from].getStart(this.sf), statements[at - 1].end, PLAIN),
							statements[from],
						) + '\n'
					: '');
			if (at === statements.length - 1) return prefix + output;
			const guard = statements[at] as ts.IfStatement;
			const condition = checkRoot ? literalCondition(guard.expression) : undefined;
			this.count(RULE.if);
			const then = this.block(
				`@if (${this.emit(guard.expression, PLAIN)})`,
				this.arm(
					guardReturn(guard) as ts.Expression,
					checkRoot &&
						(terminal === -1 || at <= terminal) &&
						(condition === undefined || condition === 'truthy'),
				) as string,
			);
			const rest = chain(at + 1);
			return prefix + (rest === '' ? then : then + ' ' + this.block('@else', rest));
		};
		const directive = this.absolute(chain(first), statements[first]);
		const head = this.head(node, body.getStart(this.sf));
		this.markTemplate();
		const previous = statements[first - 1];
		const before = previous ? this.span(body, body.getStart(this.sf) + 1, previous.end, PLAIN) : '';
		const gap = this.source.slice(
			previous ? previous.end : body.getStart(this.sf) + 1,
			statements[first].getStart(this.sf),
		);
		return head + '@{' + before + gap + directive + this.source.slice(last.end, body.end - 1) + '}';
	}

	markTemplate() {
		this.template = true;
		this.count(RULE.component);
	}

	/**
	 * A component's returned expression as template output, at the position
	 * and indentation `node` had, or null when it is not a single renderable.
	 */
	output(node: ts.Expression) {
		if (isJsx(node)) {
			this.checkNativeOutput(node);
			return this.emit(node, TEMPLATE);
		}
		if (ts.isConditionalExpression(node) || ts.isCallExpression(node)) {
			const directive = this.directive(
				node,
				this.options.localReactClass !== undefined || this.options.localReactContext !== undefined,
			);
			return directive === null ? null : this.absolute(directive, node);
		}
		return null;
	}

	/** Possible values if the expression completes, grouped by short-circuit behavior. */
	private logicalResult(expression: ts.Expression): number {
		const node = skipWrappers(expression);
		if (isJsx(node)) return TRUTHY;
		switch (literalCondition(node)) {
			case 'truthy':
				return TRUTHY;
			case 'falsy':
				return FALSY;
			case 'nullish':
				return NULLISH;
		}
		if (ts.isBinaryExpression(node)) {
			const rightCases = logicalRightCases(node.operatorToken.kind);
			if (rightCases) {
				// Left-associated chains are also visited as possible template outputs.
				const cached = this.logicalResults?.get(node);
				if (cached !== undefined) return cached;
				const left = this.logicalResult(node.left);
				let result = left & ~rightCases;
				if (left & rightCases) result |= this.logicalResult(node.right);
				(this.logicalResults ??= new WeakMap()).set(node, result);
				return result;
			}
		}
		return TRUTHY | FALSY | NULLISH;
	}

	private checkNativeOutput(
		node: ts.Expression,
		conditional: boolean | 'map' = false,
		retained = false,
		descriptorValue = false,
	) {
		if (!this.options.localReactClass && !this.options.localReactContext) return;
		if (!retained) {
			while (isWrapper(node)) {
				// String assertions select text in template holes. Descriptor values erase them.
				if (
					!descriptorValue &&
					(ts.isAsExpression(node) ||
						ts.isSatisfiesExpression(node) ||
						ts.isTypeAssertionExpression(node)) &&
					node.type.kind === ts.SyntaxKind.StringKeyword
				)
					return;
				node = node.expression;
			}
			if (ts.isConditionalExpression(node)) {
				const condition = literalCondition(node.condition);
				if (condition === undefined || condition === 'truthy')
					this.checkNativeOutput(node.whenTrue, conditional, false, descriptorValue);
				if (condition !== 'truthy')
					this.checkNativeOutput(node.whenFalse, conditional, false, descriptorValue);
				return;
			}
			if (ts.isBinaryExpression(node)) {
				const operator = node.operatorToken.kind;
				const rightCases = logicalRightCases(operator);
				if (!rightCases) return;
				const left = this.logicalResult(node.left);
				// The left result of && is falsy and cannot render JSX.
				if (operator !== ts.SyntaxKind.AmpersandAmpersandToken && left & ~rightCases)
					this.checkNativeOutput(node.left, conditional, false, descriptorValue);
				if (left & rightCases)
					this.checkNativeOutput(node.right, conditional, false, descriptorValue);
				return;
			}
			if (ts.isArrayLiteralExpression(node)) {
				for (const element of node.elements)
					this.checkNativeOutput(element, conditional, false, true);
				return;
			}
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'map') return;
				if (descriptorValue) {
					if (this.options.localReactClass)
						this.checkDescriptorMapClassOutput(node, callee.expression);
				} else if (!conditional) (this.nativeOutputMaps ??= new WeakSet()).add(node);
				return;
			}
		}
		if (!isJsx(node)) return;
		if (!ts.isJsxFragment(node)) {
			if (this.retainedReactOutput(node)) return;
			if (!retained && !descriptorValue) {
				this.checkRetainedReactContext(node);
				this.checkRetainedReactTemplateComponent(node);
			}
			if (ts.isJsxSelfClosingElement(node))
				return this.checkReactClassRoot(node, conditional, retained);
			if (!retained && rendersOrdinaryHtmlChildren(node.openingElement)) {
				this.checkNativeChildren(node, conditional, false, descriptorValue);
				return;
			}
			const tag = node.openingElement.tagName;
			const callee = this.callee(tag);
			if (callee?.module !== 'react' && callee?.module !== 'octane') {
				this.checkReactClassRoot(node, conditional, retained);
				if (
					!retained &&
					this.options.localReactClass &&
					ts.isIdentifier(tag) &&
					isComponentName(tag.text)
				) {
					for (const child of node.children) {
						const output = isJsx(child)
							? child
							: ts.isJsxExpression(child) && !child.dotDotDotToken
								? child.expression
								: undefined;
						if (
							output &&
							nativeOutputOwner(
								output,
								(tag, prop) => {
									const binding = this.directImportedValue(tag)?.entry;
									return !!(
										prop === 'children' &&
										binding &&
										this.options.forwardedClassChild?.(binding.module, binding.imported)
									);
								},
								{
									typeOf: (node) => this.typeOf(node),
									text: (node) => textKind(this.typeOf(node)) !== 0,
								},
							)
						)
							this.checkNativeOutput(
								output,
								conditional === 'map' ? 'map' : true,
								false,
								descriptorValue,
							);
					}
				}
				return;
			}
			if (callee.name === 'Fragment' || callee.name === 'Suspense') {
				const member = ts.isPropertyAccessExpression(tag);
				const reference = member ? tag.expression : tag;
				const declaration = ts.isIdentifier(reference) && this.declarationOf(reference);
				if (
					!declaration ||
					this.imports.get(declaration)?.typeOnly !== false ||
					(member && callee.module === 'octane' && !ts.isNamespaceImport(declaration))
				)
					return this.checkReactClassRoot(node, conditional, retained);
				const imp = ts.findAncestor(declaration, ts.isImportDeclaration);
				if (!imp || imp.attributes) return this.checkReactClassRoot(node, conditional, retained);
				if (callee.name === 'Suspense') {
					const fallback = !retained && this.suspenseFallback(node, true);
					if (!fallback) return this.checkReactClassRoot(node, conditional, retained);
					if (ts.isJsxExpression(fallback) && fallback.expression) {
						const expression = skipParens(fallback.expression);
						if (isJsx(expression))
							this.checkNativeOutput(
								expression,
								conditional === 'map' ? 'map' : true,
								false,
								descriptorValue,
							);
					}
				}
			} else if (callee.name !== 'StrictMode') {
				return this.checkReactClassRoot(node, conditional, retained);
			}
		}
		this.checkNativeChildren(node, conditional, retained, descriptorValue);
	}

	private checkDescriptorMapClassOutput(call: ts.CallExpression, receiver: ts.Expression) {
		const array = skipWrappers(receiver);
		const [argument] = call.arguments;
		if (
			!ts.isArrayLiteralExpression(array) ||
			!array.elements.some(
				(element) => !ts.isSpreadElement(element) && !ts.isOmittedExpression(element),
			) ||
			call.arguments.length !== 1
		)
			return;
		const fn = skipWrappers(argument);
		if (
			(!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) ||
			fn.modifiers?.length ||
			fn.asteriskToken
		)
			return;
		const output = singleCallbackExpression(fn.body);
		// The retained map can be overridden and discard its callback's result.
		if (output) this.checkNativeOutput(output, 'map', false, true);
	}

	private checkNativeChildren(
		node: ts.JsxElement | ts.JsxFragment,
		conditional: boolean | 'map',
		retained: boolean,
		descriptorValue: boolean,
	) {
		for (const child of node.children) {
			if (isJsx(child)) this.checkNativeOutput(child, conditional, retained, descriptorValue);
			else if (!retained && ts.isJsxExpression(child) && child.expression && !child.dotDotDotToken)
				this.checkNativeOutput(child.expression, conditional, false, descriptorValue);
		}
	}

	private retainedReactOutput(node: ts.JsxElement | ts.JsxSelfClosingElement) {
		return (
			this.islands.has(node) || this.unrenderable.has(node) || this.reactRendererBodies.has(node)
		);
	}

	private directImportedValue(tag: ts.Node) {
		if (!ts.isIdentifier(tag)) return;
		const entry = this.importOf(tag);
		if (!entry || entry.namespace || entry.typeOnly) return;
		const declaration = ts.findAncestor(this.declarationOf(tag)!, ts.isImportDeclaration);
		if (declaration && !declaration.attributes) return { tag, entry };
	}

	private checkRetainedReactTemplateComponent(node: ts.JsxElement | ts.JsxSelfClosingElement) {
		const check = this.options.localReactTemplateComponent;
		if (!check) return;
		const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
		if (!ts.isIdentifier(tag) || !isComponentName(tag.text)) return;
		const binding = this.directImportedValue(tag);
		if (!binding || !check(binding.entry.module, binding.entry.imported)) return;
		this.note(
			'retained-react-component',
			'warning',
			tag,
			`This native template can render ${tag.text} from the unchanged ${binding.entry.module} module. Its JSX returns a React element under the project's React JSX settings. Migrate the component too or keep its render under React.`,
		);
	}

	private checkRetainedReactContext(node: ts.JsxElement | ts.JsxSelfClosingElement) {
		const check = this.options.localReactContext;
		if (!check) return;
		const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
		const provider = ts.isPropertyAccessExpression(tag) && tag.name.text === 'Provider';
		if (!provider && (!ts.isIdentifier(tag) || !isComponentName(tag.text))) return;
		const binding = this.directImportedValue(provider ? tag.expression : tag);
		if (!binding) return;
		const { tag: context, entry } = binding;
		if (!check(entry.module, entry.imported, false)) return;
		const retainedMember = provider && !this.isContext(context);
		if (
			retainedMember &&
			(!check(entry.module, entry.imported, true) || !this.hasUnchangedProviderUse(context))
		)
			return;
		this.note(
			'retained-react-context',
			'warning',
			tag,
			retainedMember
				? `If \`${context.text}.Provider\` from \`${entry.module}\` still exposes the React provider, this native template cannot render it. Verify the runtime import and keep this render in React or migrate the context producer.`
				: `If this native template resolves \`${entry.module}\` to the retained React context \`${context.text}\`, Octane cannot render it as a provider. Verify the runtime import and keep this render in React or migrate the context producer.`,
		);
	}

	private hasUnchangedProviderUse(context: ts.Identifier) {
		let originalReact: boolean | undefined;
		const readContext = (callee: ts.Expression) => {
			if (!ts.isIdentifier(callee)) return false;
			const hook = this.directImportedValue(callee)?.entry;
			return (
				hook?.module === 'react' &&
				hook.imported === 'useContext' &&
				(originalReact ??= this.options.originalReact === true)
			);
		};
		return (
			(!/eval|\\/.test(this.source) || !hasEval(this.sf)) &&
			this.localUses(context).every(
				(ref) => declaresName(ref) || unchangedContextProviderUse(ref, readContext),
			)
		);
	}

	private checkReactClassRoot(
		node: ts.JsxElement | ts.JsxSelfClosingElement,
		conditional: boolean | 'map',
		retained: boolean,
	) {
		const check = this.options.localReactClass;
		if (!check) return;
		const tagName = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
		if (!ts.isIdentifier(tagName) || !isComponentName(tagName.text)) return;
		const binding = this.directImportedValue(tagName);
		if (!binding) return;
		const { tag, entry } = binding;
		const proof = check(entry.module, entry.imported);
		if (!proof) return;
		const severity = conditional === 'map' ? 'warning' : proof;
		this.note(
			RULE.classComponent,
			severity,
			tag,
			severity === 'error'
				? `The migration resolves \`${entry.module}\` to the imported React class \`${tag.text}\`, ${retained ? 'which fails if Octane renders this output' : `which this native template ${conditional ? 'can render' : 'renders'}`}. Keep this render in React or replace the class with an Octane function component.`
				: `If ${retained ? 'Octane' : 'this native template'} renders the imported React class \`${tag.text}\` resolved from \`${entry.module}\`, the call will fail. Verify the runtime import, keep the render in React, or replace the class with an Octane function component.`,
		);
	}

	startsLine(node: ts.Node) {
		return this.linePrefix(node).trim() === '';
	}

	/** A direct module component, without going through an arbitrary wrapper or callback. */
	private moduleComponent(node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) {
		const parent = node.parent;
		if (ts.isExportAssignment(parent)) return !parent.isExportEquals && parent.parent === this.sf;
		let statement: ts.FunctionDeclaration | ts.VariableStatement;
		let name: ts.Identifier | undefined;
		if (ts.isFunctionDeclaration(node)) {
			statement = node;
			name = node.name;
		} else {
			if (
				!ts.isVariableDeclaration(parent) ||
				parent.initializer !== node ||
				!ts.isIdentifier(parent.name) ||
				!isComponentName(parent.name.text) ||
				(ts.getCombinedNodeFlags(parent) & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const ||
				!ts.isVariableStatement(parent.parent.parent)
			)
				return false;
			statement = parent.parent.parent;
			name = parent.name;
		}
		if (statement.parent !== this.sf) return false;
		if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
			return true;
		if (!name) return false;
		const refs = renderUses(this.localUses(name));
		return (
			refs.some((ref) =>
				ts.isExportSpecifier(ref.parent)
					? !ref.parent.parent.parent.moduleSpecifier
					: ts.isExportAssignment(ref.parent) && !ref.parent.isExportEquals,
			) ||
			(refs.length > 0 &&
				refs.every(
					(ref) =>
						!ts.isExportAssignment(ref.parent) &&
						!ts.isExportSpecifier(ref.parent) &&
						componentTagOrExport(ref),
				))
		);
	}

	/**
	 * Whether `node` is a component definition: a capitalized function, or the
	 * function passed to `memo` / `forwardRef`, or a default-exported one.
	 */
	isComponent(node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) {
		if (node.name && isComponentName(node.name.text)) return true;
		const parent = node.parent;
		if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
			return isComponentName(parent.name.text);
		}
		if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
			const name = this.calleeName(parent.expression);
			if (name === 'memo' || name === 'forwardRef') return true;
		}
		if (ts.isExportAssignment(parent)) return true;
		if (ts.isFunctionDeclaration(node) && !node.name) return true;
		return false;
	}
}
