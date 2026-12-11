/**
 * Phase 0 corpus survey for #3479: find the loops and known-heavy calls that
 * event handlers, effects and `useMemo` bodies run, classify each by the work
 * shapes the `breakEven` suite measures, and record whether the loop touches
 * anything that exists only on the page. A prototype of the check, not the
 * check: names resolve by text within one module, and imports stay opaque.
 *
 *   node benchmarks/worker-modules/corpus.mjs [--json=<file>] [--all] <dir|file>...
 *
 * Prints hint candidates (the shapes that beat the copy in `breakEven`) with a
 * snippet each, for labelling by hand; `--all` prints every finding.
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseModule } from '../../packages/octane/src/compiler/parser.node.js';

const args = process.argv.slice(2);
const json = args.find((arg) => arg.startsWith('--json='))?.slice(7);
const printAll = args.includes('--all');
const labelsFile = args.find((arg) => arg.startsWith('--labels='))?.slice(9);
const roots = args.filter((arg) => !arg.startsWith('--'));

const SOURCE = /\.(tsrx|tsx|ts|jsx|js|mjs)$/;
const SKIP_FILE =
	/\.(test|spec|bench|stories|story|d)\.|(^|\/)(vite|vitest|rspack|rsbuild|playwright)\.config\./;
const SKIP_DIR = new Set([
	'node_modules',
	'dist',
	'build',
	'out',
	'coverage',
	'public',
	'.vite',
	'.output',
	'.svelte-kit',
	'test',
	'tests',
	'__tests__',
	'e2e',
	'upstream',
	'upstream-artifact',
	'fixtures',
	'__fixtures__',
	'benchmarks',
]);
const AST_SKIP = new Set([
	'loc',
	'start',
	'end',
	'range',
	'metadata',
	'parent',
	'comments',
	'tokens',
	'typeAnnotation',
	'returnType',
	'typeParameters',
	'typeArguments',
]);

const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const LOOP_STATEMENT = new Set([
	'ForStatement',
	'ForOfStatement',
	'ForInStatement',
	'WhileStatement',
	'DoWhileStatement',
]);
const ITERATORS = new Set([
	'map',
	'filter',
	'forEach',
	'reduce',
	'reduceRight',
	'some',
	'every',
	'find',
	'findIndex',
	'findLast',
	'findLastIndex',
	'flatMap',
	'sort',
	'toSorted',
]);
const NATIVE_SCANS = new Set(['includes', 'indexOf', 'lastIndexOf']);
const SORTS = new Set(['sort', 'toSorted']);
// A loop walks text when its collection comes from `split` or `matchAll`, when
// its test runs a regex `exec`, or when it reads its collection's characters.
const TEXT_SOURCES = new Set(['split', 'matchAll']);
const COPIES = new Set(['slice', 'reverse', 'toReversed']);
// Nodes that pass their `expression` through unchanged at runtime.
const WRAPPERS = new Set([
	'TSAsExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
	'ChainExpression',
]);
const CHARACTER_READS = new Set(['charCodeAt', 'codePointAt', 'charAt']);
const BYTES =
	/^(Uint8|Uint8Clamped|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64|BigInt64|BigUint64)Array$|^(ArrayBuffer|DataView|ImageData)$|^getImageData$/;
const PAGE_GLOBALS = new Set([
	'document',
	'window',
	'localStorage',
	'sessionStorage',
	'navigator',
	'location',
	'history',
	'getComputedStyle',
	'requestAnimationFrame',
]);
const PAGE_MEMBERS = new Set([
	'current',
	'style',
	'classList',
	'dataset',
	'innerHTML',
	'textContent',
	'appendChild',
	'removeChild',
	'insertBefore',
	'setAttribute',
	'removeAttribute',
	'querySelector',
	'querySelectorAll',
	'getBoundingClientRect',
	'focus',
	'blur',
	'scrollTo',
	'scrollIntoView',
	'getContext',
	'putImageData',
	'drawImage',
	'offsetWidth',
	'offsetHeight',
	'clientWidth',
	'clientHeight',
	'scrollTop',
	'scrollLeft',
	'contains',
	'closest',
	'dispatchEvent',
]);
const EFFECT_HOOKS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
const CALLBACK_HOOKS = new Set(['useCallback', 'useEffectEvent', 'useStableCallback']);
// Synchronous CPU work on the input in every call; matched by import source prefix.
const HEAVY_PACKAGES = [
	'marked',
	'markdown-it',
	'micromark',
	'remark',
	'rehype',
	'unified',
	'highlight.js',
	'shiki',
	'prismjs',
	'papaparse',
	'xlsx',
	'exceljs',
	'fflate',
	'pako',
	'jszip',
	'diff',
	'fast-diff',
	'fuse.js',
	'flexsearch',
	'minisearch',
	'lunr',
	'yaml',
	'js-yaml',
	'@babel/standalone',
	'prettier',
	'typescript',
	'crypto-js',
	'pdf-lib',
	'katex',
	'mathjs',
	'sql.js',
	'dompurify',
];

function* children(node) {
	for (const key in node) {
		if (AST_SKIP.has(key)) continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) if (item && typeof item.type === 'string') yield item;
		} else if (value && typeof value.type === 'string') yield value;
	}
}

function walk(node, visit, parent = null) {
	if (visit(node, parent) === false) return;
	for (const child of children(node)) walk(child, visit, node);
}

const propertyName = (member) =>
	member.type === 'MemberExpression' && !member.computed && member.property.type === 'Identifier'
		? member.property.name
		: null;
const calleeName = (callee) => (callee.type === 'Identifier' ? callee.name : propertyName(callee));
// A fixed list such as `['a', 'b']`; `[...rows]` is a copy of a collection.
const isLiteralArray = (node) =>
	node?.type === 'ArrayExpression' && node.elements.every((item) => item?.type !== 'SpreadElement');
const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**']);
// A number literal such as `3` or `-1`.
const isLiteralNumber = (node) =>
	(node?.type === 'Literal' && typeof node.value === 'number') ||
	(node?.type === 'UnaryExpression' && node.operator === '-' && isLiteralNumber(node.argument));
// A number the source fixes: a literal, or arithmetic on literals such as `24 * 60`.
const isNumber = (node) =>
	isLiteralNumber(node) ||
	(node?.type === 'UnaryExpression' && node.operator === '-' && isNumber(node.argument)) ||
	(node?.type === 'BinaryExpression' &&
		ARITHMETIC.has(node.operator) &&
		isNumber(node.left) &&
		isNumber(node.right));
// `i + 2`, `2 + i` or `i - 2`: a step by a number, written out.
const isStep = (node, name) =>
	node?.type === 'BinaryExpression' &&
	(((node.operator === '+' || node.operator === '-') &&
		node.left.name === name &&
		isNumber(node.right)) ||
		(node.operator === '+' && isNumber(node.left) && node.right.name === name));

/** Every write to `name` under a `for` loop's `init` or `update`, however deep. */
function writesOf(node, name) {
	const writes = [];
	if (node) {
		walk(node, (child) => {
			const target =
				child.type === 'VariableDeclarator'
					? child.id
					: child.type === 'AssignmentExpression'
						? child.left
						: child.type === 'UpdateExpression'
							? child.argument
							: null;
			if (target?.type === 'Identifier' && target.name === name) writes.push(child);
		});
	}
	return writes;
}

/**
 * A loop whose trip count the source fixes, such as `for (let d = -1; d <= 1; d++)`:
 * the counter starts at a number, stops at a literal and steps by a number.
 * `for (let i = rows.length - 1; i >= 0; i--)` stops at a literal but runs once per row.
 */
function isConstantLoop(node) {
	if (node.type === 'ForStatement') {
		const { init, test, update } = node;
		if (
			test?.type !== 'BinaryExpression' ||
			!/[<>]/.test(test.operator) ||
			!isLiteralNumber(test.right) ||
			test.left.type !== 'Identifier'
		)
			return false;
		const name = test.left.name;
		const starts = writesOf(init, name);
		const steps = writesOf(update, name);
		return (
			starts.length > 0 &&
			starts.every((item) =>
				item.type === 'VariableDeclarator'
					? isNumber(item.init)
					: item.type === 'AssignmentExpression' && item.operator === '=' && isNumber(item.right),
			) &&
			steps.length > 0 &&
			steps.every(
				(item) =>
					item.type === 'UpdateExpression' ||
					(item.type === 'AssignmentExpression' &&
						(item.operator === '=' ? isStep(item.right, name) : isNumber(item.right))),
			)
		);
	}
	if (node.type === 'ForOfStatement') return isLiteralArray(node.right);
	return false;
}

/** The function an iterator call runs per element, or the loop statement's body. */
function loopLevel(node) {
	if (LOOP_STATEMENT.has(node.type)) {
		return isConstantLoop(node) ? null : { kind: 'loop', body: node.body, node };
	}
	if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
	const name = propertyName(node.callee);
	if (name === null || isLiteralArray(node.callee.object)) return null;
	if (ITERATORS.has(name)) {
		const fn = node.arguments.find((arg) => FUNCTION.has(arg.type));
		if (fn || SORTS.has(name))
			return { kind: SORTS.has(name) ? 'sort' : 'loop', body: fn ?? null, node };
	}
	if (NATIVE_SCANS.has(name) && node.callee.object.type !== 'Literal') {
		return { kind: 'native', body: null, node };
	}
	return null;
}

async function* files(entry) {
	const info = await stat(entry);
	if (info.isFile()) {
		if (SOURCE.test(entry) && !SKIP_FILE.test(entry)) yield entry;
		return;
	}
	for (const item of await readdir(entry, { withFileTypes: true })) {
		if (item.name.startsWith('.') || SKIP_DIR.has(item.name)) continue;
		yield* files(path.join(entry, item.name));
	}
}

function analyzeModule(file, source) {
	const ast = parseModule(source, file);
	const lines = source.split('\n');
	const functions = new Map();
	const imports = new Map();
	const addFunction = (name, fn) => functions.set(name, [...(functions.get(name) ?? []), fn]);
	const asFunction = (node) => {
		if (node && FUNCTION.has(node.type)) return node;
		if (node?.type === 'CallExpression' && CALLBACK_HOOKS.has(calleeName(node.callee))) {
			return asFunction(node.arguments[0]);
		}
		return null;
	};
	walk(ast, (node) => {
		if (node.type === 'ImportDeclaration') {
			for (const specifier of node.specifiers) imports.set(specifier.local.name, node.source.value);
		} else if (node.type === 'FunctionDeclaration' && node.id) {
			addFunction(node.id.name, node);
		} else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
			const fn = asFunction(node.init);
			if (fn) addFunction(node.id.name, fn);
		}
	});
	const resolve = (node) =>
		node?.type === 'Identifier'
			? (functions.get(node.name) ?? [])
			: [asFunction(node)].filter(Boolean);

	const entries = [];
	walk(ast, (node) => {
		if (
			node.type === 'JSXAttribute' &&
			node.name.type === 'JSXIdentifier' &&
			/^on[A-Z]/.test(node.name.name) &&
			node.value?.type === 'JSXExpressionContainer'
		) {
			for (const fn of resolve(node.value.expression)) entries.push({ fn, phase: 'event' });
		} else if (node.type === 'CallExpression') {
			const name = calleeName(node.callee);
			const phase = EFFECT_HOOKS.has(name)
				? 'effect'
				: name === 'useMemo'
					? 'memo'
					: CALLBACK_HOOKS.has(name) || name === 'addEventListener'
						? 'event'
						: null;
			const target = name === 'addEventListener' ? node.arguments[1] : node.arguments[0];
			if (phase !== null) for (const fn of resolve(target)) entries.push({ fn, phase });
		}
	});

	const heavyImport = (callee) => {
		const local = callee.type === 'Identifier' ? callee.name : callee.object?.name;
		const from = local === undefined ? undefined : imports.get(local);
		return from !== undefined &&
			HEAVY_PACKAGES.some((name) => from === name || from.startsWith(`${name}/`))
			? from
			: null;
	};

	/** Page-only references and byte work anywhere under `node`, following same-module calls. */
	function scanRegion(node, seen = new Set()) {
		const region = { page: new Set(), bytes: false };
		const merge = (other) => {
			for (const reason of other.page) region.page.add(reason);
			region.bytes ||= other.bytes;
		};
		walk(node, (child, parent) => {
			if (child.type === 'Identifier') {
				const isKey =
					parent?.type === 'MemberExpression' && parent.property === child && !parent.computed;
				if (!isKey && PAGE_GLOBALS.has(child.name)) region.page.add(child.name);
				if (BYTES.test(child.name)) region.bytes = true;
			} else if (child.type === 'MemberExpression') {
				const name = propertyName(child);
				if (PAGE_MEMBERS.has(name)) region.page.add(`.${name}`);
			} else if (child.type === 'JSXElement' || child.type === 'JSXFragment') {
				region.page.add('JSX'); // elements can't be cloned to a worker
				return false;
			} else if (child.type === 'CallExpression') {
				const name = calleeName(child.callee);
				if (
					child.callee.type === 'Identifier' &&
					/^(set(?!Timeout|Interval)[A-Z]|dispatch$)/.test(name)
				) {
					region.page.add(`${name}()`);
				}
				if (name === 'set' && /\$$/.test(child.callee.object?.name ?? ''))
					region.page.add('signal.set()');
				if (child.callee.type === 'Identifier' && !seen.has(name)) {
					for (const fn of functions.get(name) ?? []) {
						seen.add(name);
						merge(scanRegion(fn.body, seen));
					}
				}
			}
		});
		return region;
	}

	/** Whether `node` makes a call that passes `test`, outside the functions it defines. */
	const makesCall = (node, test) => {
		let found = false;
		walk(node, (child) => {
			if (child !== node && FUNCTION.has(child.type)) return false;
			if (child.type === 'CallExpression' && test(child)) found = true;
		});
		return found;
	};
	const unwrap = (node) => (WRAPPERS.has(node?.type) ? unwrap(node.expression) : node);
	const pathOf = (wrapped) => {
		const node = unwrap(wrapped);
		return node.type === 'Identifier'
			? node.name
			: propertyName(node) !== null && pathOf(node.object) !== null
				? `${pathOf(node.object)}.${propertyName(node)}`
				: null;
	};

	/**
	 * Whether `node` evaluates to a `split` or `matchAll` result, or to a copy
	 * of or pass over one, directly or through a name `scope` declares once and
	 * never reassigns. Either branch of a conditional counts.
	 */
	function isText(wrapped, scope, seen = new Set()) {
		const node = unwrap(wrapped);
		if (node?.type === 'Identifier' && !seen.has(node.name)) {
			seen.add(node.name);
			const inits = [];
			walk(scope, (child) => {
				if (child.type === 'VariableDeclarator' && child.id.name === node.name)
					inits.push(child.init);
				else if (child.type === 'AssignmentExpression' && child.left.name === node.name)
					inits.push(null);
			});
			return inits.length === 1 && isText(inits[0], scope, seen);
		}
		if (node?.type === 'ConditionalExpression') {
			return isText(node.consequent, scope, seen) || isText(node.alternate, scope, seen);
		}
		if (node?.type === 'LogicalExpression') {
			return isText(node.left, scope, seen) || isText(node.right, scope, seen);
		}
		if (node?.type === 'ArrayExpression' && node.elements.length === 1) {
			return (
				node.elements[0]?.type === 'SpreadElement' && isText(node.elements[0].argument, scope, seen)
			);
		}
		if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return false;
		const name = propertyName(node.callee);
		if (TEXT_SOURCES.has(name)) return true;
		if (COPIES.has(name) || ITERATORS.has(name)) return isText(node.callee.object, scope, seen);
		return (
			name === 'from' &&
			node.callee.object.name === 'Array' &&
			isText(node.arguments[0], scope, seen)
		);
	}

	/**
	 * Whether `loop` walks text: a `split` or `matchAll` result, a regex `exec`
	 * in its test, or its collection's characters read by index. Text work on
	 * the elements of a loop over objects does not count.
	 */
	function iteratesText(loop, scope) {
		if (loop.test && makesCall(loop.test, (call) => calleeName(call.callee) === 'exec'))
			return true;
		let collection = loop.type === 'ForOfStatement' ? loop.right : loop.callee?.object;
		if (loop.test) {
			walk(loop.test, (child) => {
				if (propertyName(child) === 'length') collection ??= child.object;
			});
		}
		if (!collection) return false;
		if (isText(collection, scope)) return true;
		const path = pathOf(collection);
		return (
			path !== null &&
			makesCall(
				loop,
				(call) =>
					CHARACTER_READS.has(propertyName(call.callee)) && pathOf(call.callee.object) === path,
			)
		);
	}

	/** Loop nesting under `node`, counting levels through same-module calls. */
	function nesting(node, seen = new Set()) {
		let best = { depth: 0, inner: null, sort: false };
		const consider = (candidate) => {
			if (candidate.depth > best.depth) best = { ...candidate, sort: best.sort || candidate.sort };
			else best.sort ||= candidate.sort;
		};
		walk(node, (child) => {
			const level = loopLevel(child);
			if (level !== null) {
				const below = level.body
					? nesting(level.body, seen)
					: { depth: 0, inner: null, sort: false };
				// The receiver and arguments run once, outside the per-element body.
				for (const part of children(child)) if (part !== level.body) consider(nesting(part, seen));
				consider({
					depth: 1 + below.depth,
					inner: below.depth > 0 ? below.inner : level.kind,
					sort: below.sort || level.kind === 'sort',
				});
				return false;
			}
			if (child.type === 'CallExpression' && child.callee.type === 'Identifier') {
				const name = child.callee.name;
				if (!seen.has(name)) {
					seen.add(name);
					for (const fn of functions.get(name) ?? []) consider(nesting(fn.body, seen));
				}
			}
		});
		return best;
	}

	const findings = [];
	const reported = new Set();
	const report = (node, entry, via, fields) => {
		if (reported.has(node)) return;
		reported.add(node);
		const line = node.loc.start.line;
		const lastLine = Math.min(node.loc.end.line, line + 7);
		findings.push({
			file,
			line,
			phase: entry.phase,
			entryLine: entry.fn.loc.start.line,
			via,
			...fields,
			snippet: lines.slice(line - 1, lastLine).join('\n'),
		});
	};

	function visitFunction(fn, entry, via, depth, visited) {
		if (visited.has(fn)) return;
		visited.add(fn);
		walk(fn.body, (node) => {
			if (
				node !== fn.body &&
				FUNCTION.has(node.type) &&
				entries.some((other) => other.fn === node)
			) {
				return false; // reported as its own entry
			}
			const level = loopLevel(node);
			if (level !== null && level.kind !== 'native') {
				// A call back into the enclosing function is a tree walk, not another loop level.
				const enclosing = [...functions]
					.filter(([, fns]) => fns.includes(fn))
					.map(([name]) => name);
				const shape = nesting(node, new Set(enclosing));
				const region = scanRegion(node);
				const input = region.bytes ? 'bytes' : iteratesText(node, fn.body) ? 'string' : 'objects';
				const kind =
					shape.depth >= 2
						? shape.inner === 'native'
							? 'n·m native scan'
							: 'nested'
						: shape.sort
							? 'sort'
							: '1 pass';
				const movable = region.page.size === 0;
				report(node, entry, via, {
					kind,
					input,
					depth: shape.depth,
					movable,
					page: [...region.page],
					// The shapes that beat the copy in `breakEven`.
					candidate: movable && (kind === 'nested' || input !== 'objects'),
				});
				return false;
			}
			if (node.type === 'CallExpression') {
				const from = heavyImport(node.callee);
				if (from !== null) {
					const region = scanRegion(node);
					report(node, entry, via, {
						kind: `library ${from}`,
						input: 'unknown',
						depth: 0,
						movable: region.page.size === 0,
						page: [...region.page],
						candidate: region.page.size === 0,
					});
				} else if (
					node.callee.type === 'MemberExpression' &&
					node.callee.object.type === 'Identifier' &&
					node.callee.object.name === 'JSON'
				) {
					report(node, entry, via, {
						kind: `JSON.${propertyName(node.callee)}`,
						input: 'string',
						depth: 0,
						movable: true,
						page: [],
						candidate: false,
					});
				} else if (node.callee.type === 'Identifier' && depth < 3) {
					for (const callee of functions.get(node.callee.name) ?? []) {
						visitFunction(callee, entry, [...via, node.callee.name], depth + 1, visited);
					}
				}
			}
		});
	}

	for (const entry of entries) visitFunction(entry.fn, entry, [], 0, new Set());
	return findings;
}

const findings = [];
let modules = 0;
const failures = [];
for (const root of roots) {
	for await (const file of files(root)) {
		modules++;
		try {
			findings.push(...analyzeModule(file, await readFile(file, 'utf8')));
		} catch (error) {
			failures.push({ file, message: String(error.message).split('\n')[0] });
		}
	}
}

const tally = new Map();
for (const finding of findings) {
	const key = `${finding.phase} | ${finding.kind.startsWith('library') ? 'library' : finding.kind} | ${finding.input} | ${finding.movable ? 'movable' : 'page-bound'}${finding.candidate ? ' | CANDIDATE' : ''}`;
	tally.set(key, (tally.get(key) ?? 0) + 1);
}
const candidates = findings.filter((finding) => finding.candidate);
const regionOf = (finding) => `${finding.file}:${finding.entryLine}`;
console.log(
	`${modules} modules, ${findings.length} findings, ${candidates.length} candidates in ${new Set(candidates.map(regionOf)).size} handler, effect or memo bodies, ${failures.length} parse failures`,
);
console.table(
	[...tally].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ finding: key, count })),
);
if (labelsFile) {
	const { labels } = JSON.parse(await readFile(labelsFile, 'utf8'));
	const score = (keyOf) => {
		const byKey = new Map();
		for (const finding of candidates) {
			const key = keyOf(finding);
			// A body is worth acting on when any of its loops is.
			if (byKey.get(key) !== 'worth')
				byKey.set(key, labels[`${finding.file}:${finding.line}`] ?? 'unlabelled');
		}
		const counts = {};
		for (const label of byKey.values()) counts[label] = (counts[label] ?? 0) + 1;
		const precision = `${Math.round(((counts.worth ?? 0) / Math.max(byKey.size, 1)) * 100)}%`;
		return { total: byKey.size, ...counts, precision };
	};
	console.log('Hand labels of the candidates; precision is the share worth acting on');
	console.table({
		loops: score((finding) => `${finding.file}:${finding.line}`),
		bodies: score(regionOf),
	});
}
for (const finding of findings) {
	if (!printAll && !finding.candidate) continue;
	const via = finding.via.length ? ` via ${finding.via.join(' → ')}` : '';
	console.log(
		`\n### ${finding.file}:${finding.line} (${finding.phase} at line ${finding.entryLine}${via}): ${finding.kind}, ${finding.input}, depth ${finding.depth}${finding.movable ? '' : `, touches ${finding.page.join(' ')}`}`,
	);
	console.log(finding.snippet);
}
if (json) await writeFile(json, JSON.stringify({ modules, findings, failures }, null, '\t') + '\n');
