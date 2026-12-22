import {
	hasModifier,
	hasParseErrors,
	is,
	isReparsed,
	parseSourceFile,
	ScriptKind,
	SyntaxKind,
} from '../../../scripts/octane-tsc/native-syntax.mjs';

// Node evaluates the published runtime unbundled, so nothing substitutes
// process.env.NODE_ENV: every guard crosses into the host environment
// interceptor (~100 ns, against ~1 ns for a local), and a guard evaluated after
// the process global disappears throws a ReferenceError that replaces the
// diagnostic it was formatting. In the trees Node loads (build-runtime.mjs), each
// module therefore reads the environment once, while it evaluates, into
// module-local booleans: whether it runs in development and, for diagnostics a
// test runner should not report, whether it runs under test.
//
// A bundler can still substitute the one remaining expression. terser, swc,
// rollup, and rolldown then fold the flag and drop the guarded branches; esbuild
// does not inline a top-level const in a module with imports, which is why the
// bundler tree keeps its literal guards.
export const DEVELOPMENT_FLAG = '__octaneDev';
export const DEVELOPMENT_FLAG_DECLARATION = `const ${DEVELOPMENT_FLAG} = process.env.NODE_ENV !== 'production';`;
export const TEST_FLAG = '__octaneTest';
export const TEST_FLAG_DECLARATION = `const ${TEST_FLAG} = process.env.NODE_ENV === 'test';`;

// Data inspection can include raw application values. A Node bundler that
// defines __DEV__ as false must be able to discard these branches even when
// it cannot inline the environment flag. Keep Node's own flag first so the
// extra guard cannot enable inspection or add a lookup in production.
const inspectionModules = new Set([
	'data/owner.ts',
	'data/store.ts',
	'data/feeds.ts',
	'data/transport.ts',
	'data/inspection.ts',
]);
const inspectionFlag = '(__octaneDev && (typeof __DEV__ === "undefined" || __DEV__))';

const EQUALITY = new Map([
	[SyntaxKind.EqualsEqualsEqualsToken, false],
	[SyntaxKind.EqualsEqualsToken, false],
	[SyntaxKind.ExclamationEqualsEqualsToken, true],
	[SyntaxKind.ExclamationEqualsToken, true],
]);

function isEnvironmentRead(node) {
	return (
		is.isPropertyAccessExpression(node) &&
		!node.questionDotToken &&
		node.name.text === 'NODE_ENV' &&
		is.isPropertyAccessExpression(node.expression) &&
		!node.expression.questionDotToken &&
		node.expression.name.text === 'env' &&
		is.isIdentifier(node.expression.expression) &&
		node.expression.expression.text === 'process'
	);
}

function comparedMode(node) {
	return is.isStringLiteral(node) || is.isNoSubstitutionTemplateLiteral(node)
		? node.text
		: undefined;
}

// A module-local `process` would change what both the bundler and this module
// resolve. Ambient declarations (`declare const process`) only type the global.
function declaresProcess(node) {
	const parent = node.parent;
	if (!parent || parent.name !== node) return false;
	if (is.isVariableDeclaration(parent)) {
		// Only a `declare` on the enclosing variable statement makes a variable ambient.
		const statement = is.isVariableDeclarationList(parent.parent)
			? parent.parent.parent
			: undefined;
		return !(
			statement &&
			is.isVariableStatement(statement) &&
			hasModifier(statement, SyntaxKind.DeclareKeyword)
		);
	}
	return (
		is.isParameterDeclaration(parent) ||
		is.isBindingElement(parent) ||
		is.isFunctionDeclaration(parent) ||
		is.isFunctionExpression(parent) ||
		is.isClassDeclaration(parent) ||
		is.isClassExpression(parent) ||
		is.isImportClause(parent) ||
		is.isImportSpecifier(parent) ||
		is.isNamespaceImport(parent) ||
		is.isImportEqualsDeclaration(parent) ||
		is.isEnumDeclaration(parent)
	);
}

// Rewrites every `process.env.NODE_ENV === 'production'` or `=== 'test'`
// comparison (either operand order, strict or loose, negated or not) to its
// module flag. Any other shape of environment read would keep a live lookup, so
// it fails the build rather than shipping one.
export function compileNodeEnvReads(source, filename) {
	if (!source.includes('NODE_ENV')) return source;
	const sourceFile = parseSourceFile(
		filename,
		source,
		/\.[cm]?js$/.test(filename) ? ScriptKind.JS : ScriptKind.TS,
	);
	if (hasParseErrors(sourceFile)) {
		throw new Error(`${filename}: cannot compile environment reads in a module with parse errors`);
	}
	const fail = (node, reason) => {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		throw new Error(`${filename}:${line + 1}:${character + 1}: ${reason}`);
	};

	const development = inspectionModules.has(filename) ? inspectionFlag : DEVELOPMENT_FLAG;
	const edits = [];
	const flags = new Set();
	let shadowed;
	function visit(node) {
		if (isReparsed(node)) return;
		// Types never evaluate, including the ambient `process` declaration's.
		if (is.isTypeNode(node) || is.isInterfaceDeclaration(node) || is.isTypeAliasDeclaration(node)) {
			return;
		}
		if (is.isIdentifier(node)) {
			if (node.text === DEVELOPMENT_FLAG || node.text === TEST_FLAG) {
				fail(node, `${node.text} is reserved`);
			}
			if (node.text === 'process' && declaresProcess(node)) shadowed ??= node;
			if (node.text === 'NODE_ENV') {
				const read = node.parent;
				const comparison = read.parent;
				const mode =
					is.isBinaryExpression(comparison) && EQUALITY.has(comparison.operatorToken.kind)
						? comparedMode(comparison.left === read ? comparison.right : comparison.left)
						: undefined;
				if (
					!isEnvironmentRead(read) ||
					read.name !== node ||
					(mode !== 'production' && mode !== 'test')
				) {
					fail(node, "compare process.env.NODE_ENV directly with 'production' or 'test'");
				}
				// The development flag is true when NODE_ENV is not 'production', the
				// test flag when it is 'test'.
				const test = mode === 'test';
				const flag = test ? TEST_FLAG : development;
				flags.add(test ? TEST_FLAG : DEVELOPMENT_FLAG);
				edits.push({
					start: comparison.getStart(sourceFile),
					end: comparison.end,
					text: EQUALITY.get(comparison.operatorToken.kind) === test ? `!${flag}` : flag,
				});
			}
		} else if (
			is.isElementAccessExpression(node) &&
			is.isStringLiteralLikeNode(node.argumentExpression) &&
			node.argumentExpression.text === 'NODE_ENV'
		) {
			fail(node, 'read NODE_ENV as process.env.NODE_ENV');
		}
		node.forEachChild(visit);
	}
	visit(sourceFile);
	if (edits.length === 0) return source;
	if (shadowed) fail(shadowed, 'a module that reads NODE_ENV cannot declare its own process');

	// The flag precedes every other statement, including the leading comments of
	// the first one, so annotations such as @__NO_SIDE_EFFECTS__ stay attached.
	const statements = sourceFile.statements.filter((statement) => !isReparsed(statement));
	let index = 0;
	while (
		index < statements.length &&
		is.isExpressionStatement(statements[index]) &&
		is.isStringLiteral(statements[index].expression)
	) {
		index++;
	}
	const insertAt = index === 0 ? 0 : statements[index - 1].end;
	const declarations = [
		flags.has(DEVELOPMENT_FLAG) && DEVELOPMENT_FLAG_DECLARATION,
		flags.has(TEST_FLAG) && TEST_FLAG_DECLARATION,
	]
		.filter(Boolean)
		.join('\n');
	edits.push({
		start: insertAt,
		end: insertAt,
		text: index === 0 ? `${declarations}\n` : `\n${declarations}`,
	});

	let output = source;
	for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
		output = output.slice(0, start) + text + output.slice(end);
	}
	return output;
}
