/**
 * Bundler-neutral Octane source integration.
 *
 * This module owns every decision shared by Vite, Rspack, and future bundlers:
 * source eligibility, package-manifest rules, canonical compiler IDs, compiler
 * target/HMR options, raw-source dependency discovery, and runtime requests.
 * Bundler adapters are responsible only for translating their own lifecycle and
 * watch APIs to this small surface.
 */
// Namespace imports of node builtins — same browser-evaluation contract as
// vite.js: keep `octane/compiler`'s pure `compile` entry loadable in
// browser dev servers, where these resolve to an externalized shim.
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodeModule from 'node:module';
import * as nodePath from 'node:path';
import { parseModule } from '@tsrx/core';
export { DOM_BINDING_COMPILER_ABI_VERSION } from './dom-bindings.js';
import {
	compile,
	compileBlockExports,
	compileForBundler,
	compileWorkerChunk,
	createJsxReturnBranchClassifier,
	hasOnlyLowerableNullishExits,
	isVoidJsxCodeBlockFunction,
} from './compile.js';
import { validateRendererModuleSource } from './compile-universal.js';
import { collectReassignedBindings } from './hook-deps.js';
import { HYDRATE_QUERY_PARAM, hydrateBoundaryPathFromId } from './hydrate-boundaries.js';
import {
	formatDomBindingIslandRequest,
	formatDomBindingRequest,
	HYDRATE_ISLAND_RENDERER_QUERY,
	isHydrateIslandRendererRequest,
	parseDomBindingIslandRequest,
	parseDomBindingRequest,
} from './dom-binding-request.js';
import {
	DOM_RENDERER_MODULE,
	normalizeRendererConfig,
	resolveRendererForFile,
} from './renderers.js';
import { findLeadingJsxImportSourcePragma } from './pragma.js';
import { findPropSlotExports, reexportedContract } from './prop-slots.js';
import { normalizeUniversalRuntime } from './universal-runtime.js';
import { formatCompileDiagnostic } from './native-change-diagnostics.js';
import {
	findVoidComponentImports,
	findVoidRootImports,
	parseHookSource,
	slotHooks,
} from './slot-hooks.js';
import { parseModule as parseAuthoredModule } from '#octane/compiler-parser';
import { analyzeStrongMode, declaresStrongMode } from './strong-mode.js';
import {
	createImportedCallCheck,
	findBuiltinHookImports,
	findStrongDependencies,
	resolveFile,
	resolveRequest,
	runtimeRequests,
} from './strong-dependencies.js';
import { lexStaticImportRequests, rewriteServerRuntimeRequests } from './runtime-requests.js';
import { SERVER_RUNTIME_REQUESTS } from './server-runtime-requests.js';
import { assertNativeReadOptions } from './native-read-diagnostics.js';
import { readCompilerSettings, tsconfigPaths } from './project-config.js';
import { findCssModuleImportRequests } from './css-module-imports.js';
import {
	assertNoLiveClientOnlyImports,
	createClientOnlyServerStub,
	createClientReference,
	findStaticRuntimeImportRequests,
} from './client-only-server.js';

export { findVoidComponentImports, findVoidRootImports };
// Tooling that decides module ownership the way `transform` does (the CLI's
// Strong coverage check) reads the pragma with the same scanner.
export { findLeadingJsxImportSourcePragma };
export {
	isPlainCssModuleId,
	readCssModuleExports,
	validateCssModuleConstants,
} from './css-module-imports.js';
export { reexportedContract };
export { tsconfigPaths };
export { HYDRATE_QUERY_PARAM } from './hydrate-boundaries.js';
export { DATA_WORKER_PATH } from '../data/worker-path.js';
export { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../worker-path.js';
export { createDataProgram, DATA_MANIFEST_MODULE, formatDataDiagnostic } from './data-contracts.js';
export { ROUTE_FILES_DEFAULTS, routeTreeSource, writeRouteTree } from './router-files.js';
export { createServerImportTypes } from './server-imports.js';
export { DATA_CLIENT_MODULE, dataClientModule, dataClientWorker } from './data-client.js';
import {
	dataImplementationWarnings,
	dataServerRanges,
	stripDataImplementations,
} from './data-contracts.js';
import { blankServerSource, serverBlockRanges } from './server-source.js';
export { analyzeIslandsShell } from './islands-shell.js';
export {
	CLIENT_REFERENCE_MANIFEST_FILENAME,
	CLIENT_REFERENCE_MANIFEST_VERSION,
	createClientReferenceManifest,
} from './client-only-server.js';
export const INDEPENDENT_HYDRATION_MANIFEST_FILENAME = 'octane-independent-hydration.json';
export {
	DOM_RENDERER_ID,
	DOM_RENDERER_MODULE,
	RENDERER_CONFIG_VERSION,
	normalizeRendererConfig,
	resolveRendererForFile,
} from './renderers.js';

const OCTANE_DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
];

export const OCTANE_RUNTIME_REQUESTS = Object.freeze({
	client: 'octane',
	server: SERVER_RUNTIME_REQUESTS.octane,
});

// Vite can classify descriptor exports from its transform-local preflight AST,
// but the neutral compiler must never trust caller-supplied facts or a naked
// authored AST. Only opaque objects registered here can bypass the established
// string classifier. An analysis receipt records this compiler's classification
// of one exact source digest and id, so the authority may reuse it across
// environments without retaining the source or AST. Each transform still gets a
// fresh proof, consumed once for its exact source/id.
const descriptorChildrenExportAnalyses = new WeakMap();
const descriptorChildrenExportProofs = new WeakMap();
const descriptorChildrenExportAuthorities = new WeakMap();

function descriptorSourceDigest(source) {
	return nodeCrypto.createHash('sha256').update(source).digest('base64url');
}

function consumeDescriptorChildrenExportProof(proof, source, id) {
	if (proof === null || typeof proof !== 'object') return null;
	const prepared = descriptorChildrenExportProofs.get(proof);
	descriptorChildrenExportProofs.delete(proof);
	if (prepared?.source !== source || prepared.id !== id) return null;
	return prepared.exports;
}

/** Strip bundler query/hash suffixes without changing the underlying path. */
export function cleanModuleId(id) {
	const query = id.indexOf('?');
	// A leading `#` is a Node package-import alias, not a URL fragment.
	const hash = id.indexOf('#', id.startsWith('#') ? 1 : 0);
	let end = id.length;
	if (query !== -1) end = query;
	if (hash !== -1 && hash < end) end = hash;
	return id.slice(0, end);
}

const MODULE_BLOCK_REQUESTS = [
	['server', 'server'],
	['octane-worker', 'worker'],
	['octane-worker-chunk', 'worker-chunk'],
	['octane-worker-url', 'worker-url'],
	['octane-shared-worker', 'sharedWorker'],
	['octane-shared-worker-chunk', 'shared-worker-chunk'],
	['octane-shared-worker-url', 'shared-worker-url'],
];

/**
 * Which part of a `.tsrx`/`.tsx` file `id` requests, if only one of its
 * blocks: `'server'` or `'worker'` for the exports of its `module server` or
 * `module worker` block (`x.tsrx?server`, `x.tsrx?octane-worker`), which other
 * modules import to call the block without loading the component;
 * `'worker-chunk'` for the worker block's own code, which the worker imports;
 * or `'worker-url'` for that code's URL, which the bundler plugin answers. A
 * `module sharedWorker` block's are `'sharedWorker'`,
 * `'shared-worker-chunk'` and `'shared-worker-url'`, under
 * `?octane-shared-worker`.
 */
export function moduleBlockRequest(id) {
	const file = cleanModuleId(id);
	if (id[file.length] !== '?' || !/\.(?:tsrx|tsx)$/.test(file)) return null;
	const hash = id.indexOf('#', file.length);
	const query = new URLSearchParams(id.slice(file.length + 1, hash === -1 ? id.length : hash));
	// A bare flag, as Vite reads `?raw`: `?server=1` is some other query.
	for (const [flag, request] of MODULE_BLOCK_REQUESTS) if (query.get(flag) === '') return request;
	return null;
}

/** Does `id` request only the `module server` exports of a `.tsrx`/`.tsx` file? */
export function isServerExportsRequest(id) {
	return moduleBlockRequest(id) === 'server';
}

function isPathInside(root, file) {
	const relativeFile = nodePath.relative(root, file);
	return (
		relativeFile !== '..' &&
		!relativeFile.startsWith('..' + nodePath.sep) &&
		!nodePath.isAbsolute(relativeFile)
	);
}

function normalizeModulePath(file) {
	return file.split(/[\\/]/).join('/');
}

/**
 * Return the stable ID embedded in hook keys and dev source metadata. Files
 * inside the project root use a root-relative POSIX path; files outside it use
 * a `../`-relative path, so builds do not depend on the checkout location.
 * Bundler query suffixes never enter compiler output or cache keys.
 */
export function canonicalModuleId(id, projectRoot) {
	const file = cleanModuleId(id);
	if (!projectRoot || !nodePath.isAbsolute(file)) return normalizeModulePath(file);
	const root = nodePath.resolve(projectRoot);
	const relativeFile = nodePath.relative(root, file);
	if (nodePath.isAbsolute(relativeFile)) return normalizeModulePath(file); // another Windows drive
	return (isPathInside(root, file) ? '/' : '') + normalizeModulePath(relativeFile);
}

export function resolveOctaneRuntimeRequest(request, environment) {
	if (!Object.hasOwn(SERVER_RUNTIME_REQUESTS, request)) return null;
	if (environment !== 'client' && environment !== 'server') {
		throw new Error(
			`Unknown Octane environment ${JSON.stringify(environment)} — expected 'client' or 'server'.`,
		);
	}
	return environment === 'server' ? SERVER_RUNTIME_REQUESTS[request] : request;
}

function packageDeclaresOctane(pkg) {
	return (
		pkg.name === 'octane' ||
		['dependencies', 'optionalDependencies', 'peerDependencies'].some(
			(field) => typeof pkg[field]?.octane === 'string',
		)
	);
}

/**
 * Does this package compile as Octane source?
 *
 * A declared `octane` dependency is the fast path and the only signal accepted
 * for an installed package, whose real path lies under `node_modules`, where a
 * hoisted copy of Octane says nothing about the package's own intent.
 *
 * A workspace or linked package outside `node_modules` may instead set
 * `octane.source` in its manifest. Such a repository pins Octane once in a
 * shared toolkit manifest and receives it transitively, so a version range in
 * every consumer was a compiler marker for a dependency the consumer does not
 * own the version of. The marker carries no version and stays an explicit
 * per-package decision, which is what exempts these packages from the
 * requireDirective ownership gate.
 */
function packageUsesOctane(pkg, dir) {
	if (packageDeclaresOctane(pkg)) return true;
	if (pkg.octane?.source !== true) return false;
	return !/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(realPathOrSelf(dir));
}

function packageViteOptimizeDepsExclusions(pkg) {
	const configured = pkg.octane?.vite?.optimizeDeps?.exclude;
	if (!Array.isArray(configured)) return [];
	return [
		...new Set(
			configured.filter(
				(dependency) =>
					typeof dependency === 'string' &&
					dependency.length > 0 &&
					dependency.trim() === dependency,
			),
		),
	];
}

// Vite does not expand globs in optimizeDeps.exclude. Resolve a terminal family
// rule against dependency names declared by the app and raw source packages so
// the adapter emits the exact package IDs Vite's resolver requires.
function expandViteOptimizeDepsExclusions(configured, dependencyNames) {
	const exclusions = new Set();
	for (const request of configured) {
		if (!request.endsWith('/*')) {
			exclusions.add(request);
			continue;
		}
		const prefix = request.slice(0, -1);
		for (const dependency of dependencyNames) {
			if (dependency.startsWith(prefix)) exclusions.add(dependency);
		}
	}
	return exclusions;
}

/**
 * Locate an installed package's manifest when `require.resolve` cannot open the
 * package entry. Workspace/source packages may advertise a `require` condition
 * that points at a prepack-only CommonJS build; discovery still needs the
 * package root so Vite can compile their authored source.
 */
function resolveInstalledPackageManifest(name, issuerRoot, collected) {
	let candidateRoot = nodePath.resolve(issuerRoot);
	for (;;) {
		const manifestPath = nodePath.join(candidateRoot, 'node_modules', name, 'package.json');
		if (nodeFs.existsSync(manifestPath)) {
			collected.dependencies.add(manifestPath);
			return manifestPath;
		}
		collected.missingDependencies.add(manifestPath);
		const parent = nodePath.dirname(candidateRoot);
		if (parent === candidateRoot) return null;
		candidateRoot = parent;
	}
}

function realPathOrSelf(dir) {
	try {
		return nodeFs.realpathSync(dir);
	} catch {
		return nodePath.resolve(dir);
	}
}

/**
 * Whether Vite would serve this package as CommonJS: its entry is a `.js` or
 * `.cjs` file outside a `"type": "module"` scope, and neither a `module` field
 * nor an `import` condition offers ESM.
 */
function servesCommonJs(pkg) {
	if (pkg.type === 'module' || typeof pkg.module === 'string') return false;
	const exports = JSON.stringify(pkg.exports ?? null);
	if (/"(?:import|module)":|\.mjs"/.test(exports)) return false;
	return (
		/\.c?js"/.test(exports) ||
		(typeof pkg.main === 'string' && /(?:^|\/)[^./]+$|\.c?js$/.test(pkg.main))
	);
}

/**
 * Whether the installed package at `root` depends, through packages other than
 * Octane source packages, on one Vite would serve as CommonJS. Reads manifests
 * only: the package's dependencies and peers, then their dependencies.
 */
export function packageReachesCommonJs(root) {
	const unwatched = { dependencies: new Set(), missingDependencies: new Set() };
	const seen = new Set();
	const pending = [root];
	while (pending.length > 0) {
		const dir = pending.pop();
		if (seen.has(dir)) continue;
		seen.add(dir);
		let pkg;
		try {
			pkg = JSON.parse(nodeFs.readFileSync(nodePath.join(dir, 'package.json'), 'utf8'));
		} catch {
			continue;
		}
		if (dir !== root) {
			if (packageUsesOctane(pkg, dir)) continue;
			if (servesCommonJs(pkg)) return true;
		}
		for (const name of Object.keys({
			...(dir === root ? pkg.peerDependencies : null),
			...pkg.dependencies,
			...pkg.optionalDependencies,
		})) {
			if (name.startsWith('@types/')) continue;
			const manifest = resolveInstalledPackageManifest(name, dir, unwatched);
			if (manifest !== null) pending.push(realPathOrSelf(nodePath.dirname(manifest)));
		}
	}
	return false;
}

function metadata(dependencies = [], missingDependencies = []) {
	return { dependencies, missingDependencies };
}

function normalizeOutput(output = 'js') {
	if (output !== 'js' && output !== 'ts')
		throw new TypeError("Octane compiler output must be 'js' or 'ts'.");
	return output;
}

const OCTANE_NO_SLOT = /\/\/\s*octane-no-slot\b/;

function isPlainHelperSource(file) {
	return (file.endsWith('.ts') || file.endsWith('.js')) && !file.endsWith('.d.ts');
}

/** A module's authored AST, read with the parser its extension takes. */
function parseAnyModule(code, file) {
	return /\.(?:tsrx|tsx|jsx)$/.test(file)
		? parseAuthoredModule(code, file)
		: parseHookSource(code, file).ast;
}

function importsHookRuntime(code) {
	return (
		/from\s*['"]octane['"]/.test(code) ||
		/from\s*['"]octane\/server['"]/.test(code) ||
		/from\s*['"]octane\/signals\/(?:client|server)['"]/.test(code) ||
		/from\s*['"]octane\/signals['"]/.test(code)
	);
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `compiler.strongDependencies`, validated: `{ require?: boolean, allow?: string[] }`. */
function normalizeStrongDependencies(value) {
	if (value === undefined) return { require: false, allow: new Set() };
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('Octane compiler `strongDependencies` must be an object when provided.');
	}
	if (value.require !== undefined && typeof value.require !== 'boolean') {
		throw new TypeError('Octane compiler `strongDependencies.require` must be a boolean.');
	}
	if (
		value.allow !== undefined &&
		(!Array.isArray(value.allow) || value.allow.some((name) => typeof name !== 'string'))
	) {
		throw new TypeError(
			'Octane compiler `strongDependencies.allow` must be an array of package names.',
		);
	}
	return { require: value.require === true, allow: new Set(value.allow ?? []) };
}

function addMetadata(target, source) {
	for (const file of source.dependencies) target.dependencies.add(file);
	for (const file of source.missingDependencies) target.missingDependencies.add(file);
}

function finishMetadata(value) {
	return {
		dependencies: [...value.dependencies].sort(),
		missingDependencies: [...value.missingDependencies].sort(),
	};
}

function normalizeHmrDialect(value) {
	// Backwards compatibility: compile(..., { hmr: true }) has always meant the
	// Vite import.meta.hot dialect.
	if (value === true) return 'vite';
	if (value === false || value == null) return false;
	if (value === 'vite' || value === 'webpack') return value;
	throw new Error(
		`Unknown Octane HMR dialect ${JSON.stringify(value)} — expected false, 'vite', or 'webpack'.`,
	);
}

/**
 * Classify direct function exports whose production TSRX body has no renderable
 * JavaScript return. A direct `memo(LocalComponent)` export preserves that
 * contract, as does a default export of such a binding, and so do null-only
 * early-return guards that compile to template control flow. Bundler adapters
 * attach this fact after compiling the exact source they loaded. Indirect
 * bindings remain deliberately unknown here; adapters follow exact re-exports
 * through {@link findNamedReexports} on the re-exporting module's final code.
 */
export function findVoidComponentExports(source, id) {
	let ast;
	if (source && typeof source === 'object' && source.type === 'Program') {
		ast = source;
	} else {
		try {
			ast = parseModule(source, id);
		} catch {
			return [];
		}
	}
	// A live function export can change its return ABI through an authored write
	// or direct eval even without HMR. Share the lexical write proof used by memo
	// inference instead of treating a declaration's initial body as permanent.
	const reassigned = collectReassignedBindings(ast);
	const memoLocals = new Set();
	const declarations = [];
	for (const node of ast.body || []) {
		if (node.type === 'ImportDeclaration' && node.source?.value === 'octane') {
			for (const specifier of node.specifiers || []) {
				if (
					specifier.type === 'ImportSpecifier' &&
					(specifier.imported?.name ?? specifier.imported?.value) === 'memo' &&
					specifier.local?.name
				) {
					memoLocals.add(specifier.local.name);
				}
			}
		}
		const declaration =
			node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration'
				? node.declaration
				: node;
		if (declaration) declarations.push(declaration);
	}

	// The local a direct `memo(Local)` call wraps, or null. The imported memo
	// identity is lexical proof; method calls, comparators, and arbitrary
	// wrappers stay unknown.
	const memoTarget = (node) =>
		node?.type === 'CallExpression' &&
		node.callee?.type === 'Identifier' &&
		memoLocals.has(node.callee.name) &&
		node.arguments?.length === 1 &&
		node.arguments[0]?.type === 'Identifier'
			? node.arguments[0].name
			: null;
	const voidBindings = new Set();
	const memoDependents = new Map();
	const hasLowerableJsxReturnBranches = createJsxReturnBranchClassifier(ast);
	// Mirrors the compile-time lowering decisions exactly (nullish-guard @{}
	// bodies AND React-style conditional JSX returns), so cross-module call-site
	// classification agrees with what each module actually compiled to.
	const isVoidFunction = (node) =>
		isVoidJsxCodeBlockFunction(node) ||
		hasOnlyLowerableNullishExits(node) ||
		hasLowerableJsxReturnBranches(node);
	for (const declaration of declarations) {
		if (declaration.type === 'FunctionDeclaration' && declaration.id?.name) {
			if (!reassigned.has(declaration.id) && isVoidFunction(declaration)) {
				voidBindings.add(declaration.id.name);
			}
			continue;
		}
		if (declaration.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		// Resolve only the exact, immutable `const Export = memo(Local)` form.
		// Index the reverse edges once so a chain declared outermost-first does
		// not rescan every declaration per link.
		for (const item of declaration.declarations || []) {
			const init = item.init;
			if (
				item.id?.type === 'Identifier' &&
				!reassigned.has(item.id) &&
				(init?.type === 'FunctionExpression' || init?.type === 'ArrowFunctionExpression') &&
				isVoidFunction(init)
			) {
				voidBindings.add(item.id.name);
			}
			const target =
				item.id?.type === 'Identifier' && !reassigned.has(item.id) ? memoTarget(init) : null;
			if (target === null) continue;
			let dependents = memoDependents.get(target);
			if (dependents === undefined) memoDependents.set(target, (dependents = []));
			dependents.push(item.id.name);
		}
	}
	const pending = [...voidBindings];
	for (let index = 0; index < pending.length; index++) {
		for (const dependent of memoDependents.get(pending[index]) ?? []) {
			if (voidBindings.has(dependent)) continue;
			voidBindings.add(dependent);
			pending.push(dependent);
		}
	}

	const exports = [];
	for (const node of ast.body || []) {
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = node.declaration;
			// React's `export default Local` and `export default memo(Local)` export
			// a local binding's value, so they carry that binding's proof.
			if (
				((declaration?.type === 'FunctionDeclaration' ||
					declaration?.type === 'FunctionExpression' ||
					declaration?.type === 'ArrowFunctionExpression') &&
					(declaration.id == null || !reassigned.has(declaration.id)) &&
					isVoidFunction(declaration)) ||
				voidBindings.has(
					declaration?.type === 'Identifier' ? declaration.name : memoTarget(declaration),
				)
			) {
				exports.push('default');
			}
			continue;
		}
		if (node.type !== 'ExportNamedDeclaration') continue;
		const declaration = node.declaration;
		if (
			declaration?.type === 'FunctionDeclaration' &&
			declaration.id?.name &&
			voidBindings.has(declaration.id.name)
		) {
			exports.push(declaration.id.name);
			continue;
		}
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const item of declaration.declarations || []) {
			if (item.id?.type === 'Identifier' && voidBindings.has(item.id.name)) {
				exports.push(item.id.name);
			}
		}
	}
	return exports;
}

// Runtime wrappers that return a component with their first argument's render
// ABI, by arity: the compiled single-root, warm-plan, presentation-view and
// memo-proof stamps, and a comparator-free `memo`. Compiled output imports them
// from the client runtime entry or its internal re-export.
const VOID_PRESERVING_WRAPPERS = new Map([
	['__s', 1],
	['bindPresentationView', 2],
	['markCompilerMemo', 2],
	['markWarm', 2],
	['memo', 1],
]);
const VOID_WRAPPER_REQUESTS = new Set(['octane', 'octane/internal/client']);

function voidPreservingWrapperCall(wrapper, args) {
	const arity = VOID_PRESERVING_WRAPPERS.get(wrapper);
	return (
		arity !== undefined &&
		(args?.length === arity ||
			// Fixed presentation views retain the component ABI while inheriting
			// the caller's range. Admit only the compiler-emitted literal flag.
			(wrapper === 'bindPresentationView' &&
				args?.length === 3 &&
				args[2]?.type === 'Literal' &&
				args[2].value === false))
	);
}

// The value a parameterless IIFE evaluates to: compiled initializers run setup
// (style injection, event delegation) as `(() => (setup, Component))()`, which
// transpilers lower to `(function () { return setup, Component; })()`.
function immediateResult(call) {
	const callee = call.callee;
	if (
		call.optional === true ||
		call.arguments?.length !== 0 ||
		(callee?.type !== 'ArrowFunctionExpression' && callee?.type !== 'FunctionExpression') ||
		callee.async ||
		callee.generator ||
		callee.params?.length !== 0 ||
		// A named function expression can rebind its own name inside the body.
		callee.id != null
	)
		return null;
	if (callee.body?.type !== 'BlockStatement') return callee.body;
	const [statement, ...rest] = callee.body.body;
	return rest.length === 0 && statement?.type === 'ReturnStatement' ? statement.argument : null;
}

// Whether a function body can complete with a value. Nested functions and
// classes own their own returns.
function hasValueReturn(node) {
	if (!node || typeof node !== 'object') return false;
	if (Array.isArray(node)) return node.some(hasValueReturn);
	switch (node.type) {
		case 'ReturnStatement':
			return node.argument != null;
		case 'FunctionDeclaration':
		case 'FunctionExpression':
		case 'ArrowFunctionExpression':
		case 'ClassDeclaration':
		case 'ClassExpression':
			return false;
	}
	for (const key in node) {
		if (key === 'loc' || key === 'start' || key === 'end' || key === 'range' || key === 'parent')
			continue;
		const value = node[key];
		if (value && typeof value === 'object' && hasValueReturn(value)) return true;
	}
	return false;
}

// The exports of a module's final JavaScript whose value is still a function
// that never returns a value: a synchronous function with no value `return`,
// directly, through a runtime wrapper above, or as a setup IIFE's result, and
// bound by a lexical binding nothing reassigns. Re-exports, namespace objects
// and every other shape stay unknown.
function compiledVoidExports(ast) {
	const reassigned = collectReassignedBindings(ast);
	const wrappers = new Map();
	// Top-level value bindings with a statically known value. Imports and other
	// declarations stay absent, so a reference to them is never void.
	const values = new Map();
	for (const node of ast.body || []) {
		if (node.type === 'ImportDeclaration') {
			if (!VOID_WRAPPER_REQUESTS.has(node.source?.value) || node.importKind === 'type') continue;
			for (const specifier of node.specifiers || []) {
				const imported = specifier.imported?.name ?? specifier.imported?.value;
				if (
					specifier.type === 'ImportSpecifier' &&
					specifier.importKind !== 'type' &&
					VOID_PRESERVING_WRAPPERS.has(imported)
				)
					wrappers.set(specifier.local.name, imported);
			}
			continue;
		}
		const declaration =
			node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration'
				? node.declaration
				: node;
		if (declaration?.type === 'FunctionDeclaration' && declaration.id?.name) {
			if (!reassigned.has(declaration.id)) values.set(declaration.id.name, declaration);
		} else if (declaration?.type === 'VariableDeclaration') {
			for (const item of declaration.declarations || []) {
				if (item.id?.type === 'Identifier' && item.init != null && !reassigned.has(item.id))
					values.set(item.id.name, item.init);
			}
		}
	}

	const isVoid = (node, seen) => {
		switch (node?.type) {
			case 'FunctionDeclaration':
			case 'FunctionExpression':
				return !node.async && !node.generator && !hasValueReturn(node.body);
			case 'ArrowFunctionExpression':
				return !node.async && node.body?.type === 'BlockStatement' && !hasValueReturn(node.body);
			case 'Identifier': {
				if (seen.has(node.name)) return false;
				seen.add(node.name);
				return isVoid(values.get(node.name), seen);
			}
			case 'SequenceExpression':
				return isVoid(node.expressions?.at(-1), seen);
			case 'CallExpression': {
				if (node.optional === true) return false;
				if (node.callee?.type === 'Identifier') {
					return (
						voidPreservingWrapperCall(wrappers.get(node.callee.name), node.arguments) &&
						node.arguments[0].type !== 'SpreadElement' &&
						isVoid(node.arguments[0], seen)
					);
				}
				const result = immediateResult(node);
				return result != null && isVoid(result, seen);
			}
		}
		return false;
	};

	const exports = [];
	for (const node of ast.body || []) {
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = node.declaration;
			// A named default function is a binding like any other.
			const value =
				declaration?.type === 'FunctionDeclaration' && declaration.id?.name
					? values.get(declaration.id.name)
					: declaration;
			if (isVoid(value, new Set())) exports.push('default');
			continue;
		}
		if (node.type !== 'ExportNamedDeclaration' || node.source != null || node.exportKind === 'type')
			continue;
		const declaration = node.declaration;
		if (declaration?.type === 'FunctionDeclaration' && declaration.id?.name) {
			if (isVoid(values.get(declaration.id.name), new Set())) exports.push(declaration.id.name);
		} else if (declaration?.type === 'VariableDeclaration') {
			for (const item of declaration.declarations || []) {
				if (item.id?.type === 'Identifier' && isVoid(values.get(item.id.name), new Set()))
					exports.push(item.id.name);
			}
		} else if (declaration == null) {
			for (const specifier of node.specifiers || []) {
				const local = specifier.local?.name ?? specifier.local?.value;
				const exported = specifier.exported?.name ?? specifier.exported?.value;
				if (
					specifier.exportKind !== 'type' &&
					typeof exported === 'string' &&
					isVoid(values.get(local), new Set())
				)
					exports.push(exported);
			}
		}
	}
	return exports;
}

// The value bindings a module's static import declarations create.
function moduleImportBindings(ast) {
	const bindings = [];
	for (const node of ast.body || []) {
		if (
			node.type !== 'ImportDeclaration' ||
			node.importKind === 'type' ||
			typeof node.source?.value !== 'string'
		)
			continue;
		for (const specifier of node.specifiers || []) {
			if (specifier.importKind === 'type' || !specifier.local?.name) continue;
			const imported =
				specifier.type === 'ImportDefaultSpecifier'
					? 'default'
					: specifier.type === 'ImportNamespaceSpecifier'
						? '*'
						: (specifier.imported?.name ?? specifier.imported?.value);
			if (typeof imported === 'string')
				bindings.push({ local: specifier.local.name, request: node.source.value, imported });
		}
	}
	return bindings;
}

/**
 * Facts about a module's final JavaScript, after every bundler transform that
 * ran over Octane's output, or null when it does not parse:
 *
 * - `voidComponentExports`: exports that still cannot return a value. That is
 *   the whole runtime contract of a void root or void component call, which
 *   discards a return value such a function cannot produce. An adapter whose
 *   transforms can rewrite compiled output (transpiler lowering, other
 *   loaders) pairs {@link findVoidComponentExports}, the authored contract,
 *   with this check of the code that actually runs.
 * - `reexports`: exact named value re-exports, as {@link findNamedReexports}.
 * - `importBindings`: each value import binding as `{ local, request,
 *   imported }` (`imported` is `default` or `*` for those forms). Comparing
 *   the bindings Octane's output read a proof through with the final code's
 *   keeps a transform that rebinds an import from redirecting a specialized
 *   call.
 */
export function analyzeCompiledModule(source, id) {
	let ast;
	try {
		ast = parseModule(source, id);
	} catch {
		return null;
	}
	return {
		voidComponentExports: compiledVoidExports(ast),
		importBindings: moduleImportBindings(ast),
		reexports: findNamedReexports(ast),
	};
}

/**
 * Each exact value re-export `export { imported as exported } from 'request'`
 * as `{ request, imported, exported }`, the `reexports` shape descriptor-children
 * analysis follows. An ESM re-export is a live binding the re-exporting module
 * cannot reassign, so it carries the target export's proofs unchanged. Local
 * `import`-then-`export` forms, namespace re-exports, and `export *` stay
 * unknown.
 */
export function findNamedReexports(source, id) {
	let ast;
	try {
		ast = source && typeof source === 'object' ? source : parseModule(source, id);
	} catch {
		return [];
	}
	const reexports = [];
	for (const node of ast.body || []) {
		if (
			node.type !== 'ExportNamedDeclaration' ||
			node.exportKind === 'type' ||
			typeof node.source?.value !== 'string'
		)
			continue;
		for (const specifier of node.specifiers || []) {
			if (specifier.type !== 'ExportSpecifier' || specifier.exportKind === 'type') continue;
			const imported = specifier.local?.name ?? specifier.local?.value;
			const exported = specifier.exported?.name ?? specifier.exported?.value;
			if (typeof imported === 'string' && typeof exported === 'string')
				reexports.push({ request: node.source.value, imported, exported });
		}
	}
	return reexports;
}

export function findDescriptorChildrenExports(source, id) {
	let ast;
	try {
		ast = source && typeof source === 'object' ? source : parseModule(source, id);
	} catch {
		return [];
	}
	const markers = new Set();
	const bindings = new Set();
	for (const node of ast.body || []) {
		if (node.type !== 'ImportDeclaration' || node.source?.value !== 'octane') continue;
		for (const specifier of node.specifiers || []) {
			if ((specifier.imported?.name ?? specifier.imported?.value) === 'descriptorChildren') {
				markers.add(specifier.local.name);
			}
		}
	}
	for (const node of ast.body || []) {
		const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const item of declaration.declarations || []) {
			if (
				item.id?.type === 'Identifier' &&
				item.init?.type === 'CallExpression' &&
				item.init.callee?.type === 'Identifier' &&
				markers.has(item.init.callee.name) &&
				item.init.arguments?.length === 1
			)
				bindings.add(item.id.name);
		}
	}
	const exports = [];
	for (const node of ast.body || []) {
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = node.declaration;
			if (
				(declaration?.type === 'Identifier' && bindings.has(declaration.name)) ||
				(declaration?.type === 'CallExpression' &&
					declaration.callee?.type === 'Identifier' &&
					markers.has(declaration.callee.name) &&
					declaration.arguments?.length === 1)
			) {
				exports.push('default');
			}
			continue;
		}
		if (node.type !== 'ExportNamedDeclaration') continue;
		if (node.declaration?.type === 'VariableDeclaration') {
			for (const item of node.declaration.declarations || []) {
				if (item.id?.type === 'Identifier' && bindings.has(item.id.name))
					exports.push(item.id.name);
			}
		}
		for (const specifier of node.specifiers || []) {
			if (bindings.has(specifier.local?.name))
				exports.push(specifier.exported?.name ?? specifier.exported?.value);
		}
	}
	return exports;
}

export function findDescriptorChildrenImports(source, id) {
	let ast;
	try {
		ast = source && typeof source === 'object' ? source : parseModule(source, id);
	} catch {
		return [];
	}
	const importedBindings = new Map();
	for (const node of ast.body || []) {
		if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
		for (const specifier of node.specifiers || []) {
			if (specifier.type === 'ImportSpecifier') {
				importedBindings.set(specifier.local.name, {
					request: node.source.value,
					imported: specifier.imported?.name ?? specifier.imported?.value,
				});
			} else if (specifier.type === 'ImportDefaultSpecifier') {
				importedBindings.set(specifier.local.name, {
					request: node.source.value,
					imported: 'default',
				});
			}
		}
	}
	const jsxBindings = new Set();
	const visited = new WeakSet();
	const pending = [ast];
	while (pending.length > 0) {
		const value = pending.pop();
		if (value === null || typeof value !== 'object' || visited.has(value)) continue;
		visited.add(value);
		// Match void-import discovery: JSX tags use openingElement.name
		// (JSXIdentifier), while TSRX Element nodes expose the tag as id/name
		// (Identifier). Only JSXOpeningElement/JSXIdentifier missed the latter.
		if (value.type === 'JSXElement' || value.type === 'Element') {
			const tag = value.openingElement?.name || value.id || value.name;
			if (tag?.type === 'Identifier' || tag?.type === 'JSXIdentifier') {
				jsxBindings.add(tag.name);
			}
		}
		for (const [key, child] of Object.entries(value)) {
			if (key === 'loc' || key === 'metadata') continue;
			if (Array.isArray(child)) pending.push(...child);
			else pending.push(child);
		}
	}
	const candidates = [];
	for (const [local, imported] of importedBindings) {
		if (jsxBindings.has(local)) candidates.push({ ...imported, local });
	}
	for (const node of ast.body || []) {
		if (node.type === 'ExportDefaultDeclaration') {
			if (node.declaration?.type === 'Identifier') {
				const imported = importedBindings.get(node.declaration.name);
				if (imported !== undefined) candidates.push({ ...imported, exported: 'default' });
			}
			continue;
		}
		if (node.type !== 'ExportNamedDeclaration') continue;
		for (const specifier of node.specifiers || []) {
			const exported = specifier.exported?.name ?? specifier.exported?.value;
			if (node.source?.value) {
				candidates.push({
					request: node.source.value,
					imported: specifier.local?.name ?? specifier.local?.value,
					exported,
				});
				continue;
			}
			const imported = importedBindings.get(specifier.local?.name);
			if (imported !== undefined) candidates.push({ ...imported, exported });
		}
	}
	return candidates;
}

/**
 * How each component a module declares asks importers to compile the JSX inside
 * it, by export name, and the re-exports a host follows to find the others.
 */
export function findComponentContracts(source, id) {
	const contracts = new Map();
	let ast;
	try {
		ast = parseModule(source, id);
	} catch {
		return { contracts, reexports: [] };
	}
	const { declared, extended } = findPropSlotExports(ast);
	for (const [name, propSlots] of declared)
		contracts.set(name, { descriptorChildren: false, propSlots });
	for (const name of findDescriptorChildrenExports(ast, id))
		contracts.set(name, { propSlots: contracts.get(name)?.propSlots, descriptorChildren: true });
	return {
		contracts,
		reexports: [
			...extended,
			...findDescriptorChildrenImports(ast, id).filter(
				({ exported }) =>
					exported !== undefined && !extended.some((entry) => entry.exported === exported),
			),
		],
	};
}

/**
 * The module the host loads for `request` from `importer`, or `null`.
 *
 * @typedef {(request: string, importer: string) => string | null} ResolveImport
 */

/** Whether a bundler's configuration may decide what the import walks load. */
const isHostRequest = (request) => !/^(?:\.|node:|octane(?:\/|$))/.test(request);

class OctaneBundlerCompiler {
	constructor(options) {
		assertNativeReadOptions(options);
		if (options.strong !== undefined && typeof options.strong !== 'boolean') {
			throw new TypeError('Octane compiler `strong` must be a boolean when provided.');
		}
		if (options.strongImports !== undefined && typeof options.strongImports !== 'boolean') {
			throw new TypeError('Octane compiler `strongImports` must be a boolean when provided.');
		}
		const strongDependencies = normalizeStrongDependencies(options.strongDependencies);
		if (strongDependencies.require && options.strong !== true) {
			throw new TypeError(
				'Octane compiler `strongDependencies.require` needs `strong: true`, so that every application re-export is itself checked.',
			);
		}
		this.root = nodePath.resolve(options.root ?? process.cwd());
		try {
			this.realRoot = nodeFs.realpathSync(this.root);
		} catch {
			this.realRoot = this.root;
		}
		this.exclude = [...(options.exclude ?? [])];
		this.defaults = {
			output: normalizeOutput(options.output),
			environment: options.environment ?? 'client',
			hmr: normalizeHmrDialect(options.hmr),
			dev: options.dev,
			profile: options.profile === true,
			inlineHookMemo: options.inlineHookMemo !== false,
			strong: options.strong === true,
			strongImports: options.strongImports === true,
			knownAttributeSpreads: options.knownAttributeSpreads,
			domBindingFixedProps: options.domBindingFixedProps,
			opaqueSignalHandles: options.opaqueSignalHandles === true,
			universalRuntime: normalizeUniversalRuntime(options.universalRuntime),
		};
		this.renderers = normalizeRendererConfig(options.renderers);
		// Ownership gate for mixed-toolchain projects (e.g. a React app hosting
		// Octane islands): when enabled, a project `.tsrx` is Octane's by
		// extension (nothing else compiles the syntax), and a project
		// `.tsx`/`.ts`/`.js` is Octane's only if it opens with a leading
		// `/** @jsxImportSource octane */` pragma (the `octane/strong` type
		// surface and registered renderer intrinsics also count) — full
		// compilation for `.tsx`, hook slotting for plain `.ts`/`.js`. A leading
		// pragma naming a foreign source (`react`, …) does NOT claim the file. Unmarked project
		// modules pass through to the host toolchain. Installed/linked
		// packages keep their manifest `usesOctane` decision unless a .tsx
		// file explicitly names React as a foreign JSX source. The pragma
		// always ships unchanged — it is meaningful to TypeScript and
		// downstream tools (in a JSX-less `.ts`/`.js` module TypeScript
		// ignores it, so there it acts purely as the ownership marker).
		this.requireDirective = options.requireDirective === true;
		this.pragmaOwnedModules = new Set([DOM_RENDERER_MODULE, 'octane/strong']);
		for (const renderer of Object.values(this.renderers.registry)) {
			if (renderer.intrinsics !== undefined) this.pragmaOwnedModules.add(renderer.intrinsics);
		}
		this.warn = typeof options.warn === 'function' ? options.warn : null;
		descriptorChildrenExportAuthorities.set(this, options._descriptorPreflightAuthority ?? null);
		this.warnedOwnership = new Set();
		this.warnedCompileDiagnostics = new Set();
		// Deliberately instance-scoped: separate projects/build environments must
		// never share nearest-manifest decisions.
		this.manifestRuleCache = new Map();
		this.discoveryCache = null;
		this.strongDependencies = strongDependencies;
		// Modules the dependency walk has read, and the application modules whose
		// walk passed, both reset by `invalidate`.
		this.strongDependencyModules = new Map();
		this.strongDependencyPassed = new Map();
		// What each module the import walks parsed passes on, by its text.
		this.exportModules = new Map();
	}

	/** Clear cached manifest/discovery decisions after a watched path changes. */
	invalidate(path) {
		// Invalidation starts a new watch generation. Diagnostics are deduped
		// across client/server and hydrate-query transforms within one generation,
		// but a fixed and later reintroduced warning must be visible again.
		this.warnedCompileDiagnostics.clear();
		// Any edit can change what a passed walk reaches.
		this.strongDependencyPassed.clear();
		if (path == null) {
			this.manifestRuleCache.clear();
			this.discoveryCache = null;
			this.strongDependencyModules.clear();
			return;
		}
		const changed = nodePath.resolve(cleanModuleId(path));
		this.strongDependencyModules.delete(changed);
		// A manifest decides `exports`, `octane.strong`, and Octane ownership.
		if (nodePath.basename(changed) === 'package.json') this.strongDependencyModules.clear();
		// Both cache families retain only present or missing package manifests.
		// Ordinary source edits still start a diagnostic generation above, but
		// cannot invalidate either cache.
		if (nodePath.basename(changed) !== 'package.json') return;
		for (const [directory, entry] of this.manifestRuleCache) {
			if (entry.dependencies.includes(changed) || entry.missingDependencies.includes(changed)) {
				this.manifestRuleCache.delete(directory);
			}
		}
		if (
			this.discoveryCache?.dependencies.includes(changed) ||
			this.discoveryCache?.missingDependencies.includes(changed)
		) {
			this.discoveryCache = null;
		}
	}

	_nearestOctanePackageRule(fileDir) {
		const dir = nodePath.resolve(fileDir);
		const cached = this.manifestRuleCache.get(dir);
		if (cached !== undefined) return cached;

		// Node's package scope lookup stops at a `node_modules` directory, so a
		// file that reaches one without a manifest belongs to no package. That
		// covers build caches such as `node_modules/.vite`, `.nitro`, and
		// `.cache`, whose already-compiled output must not inherit the
		// application manifest that installed them.
		if (nodePath.basename(dir) === 'node_modules') {
			const result = { rule: null, ...metadata() };
			this.manifestRuleCache.set(dir, result);
			return result;
		}

		const manifest = nodePath.join(dir, 'package.json');
		let pkg = null;
		try {
			pkg = JSON.parse(nodeFs.readFileSync(manifest, 'utf8'));
		} catch {
			// An absent/unreadable/invalid manifest does not own the file. Continue
			// upward, while retaining the path as watch/cache metadata.
		}

		let result;
		if (pkg !== null) {
			const manual = pkg.octane?.hookSlots?.manual;
			const strong = pkg.octane?.strong;
			const usesOctane = packageUsesOctane(pkg, dir);
			result = {
				rule: {
					name: typeof pkg.name === 'string' ? pkg.name : null,
					root: dir,
					dirs: Array.isArray(manual) ? manual : [],
					// `"strong": true` covers the package; a list covers those paths.
					strong: strong === true ? [''] : Array.isArray(strong) ? strong : [],
					runtimeDependencies: [
						...Object.keys(pkg.dependencies ?? {}),
						...Object.keys(pkg.optionalDependencies ?? {}),
					],
					viteOptimizeDepsExclusions: packageViteOptimizeDepsExclusions(pkg),
					usesOctane,
				},
				...metadata([manifest]),
			};
		} else {
			const parent = nodePath.dirname(dir);
			const inherited =
				parent === dir ? { rule: null, ...metadata() } : this._nearestOctanePackageRule(parent);
			result = {
				rule: inherited.rule,
				dependencies: nodeFs.existsSync(manifest)
					? [manifest, ...inherited.dependencies]
					: inherited.dependencies,
				missingDependencies: nodeFs.existsSync(manifest)
					? inherited.missingDependencies
					: [manifest, ...inherited.missingDependencies],
			};
		}

		this.manifestRuleCache.set(dir, result);
		return result;
	}

	_hasManualHookSlots(file, collected) {
		return this._inPackagePaths(file, collected, 'dirs');
	}

	/**
	 * Whether the owning package's `octane.strong` declaration covers the file.
	 * Only a package that declares something has its manifest watched here, so
	 * every other module keeps the metadata it had before declarations.
	 */
	_packageDeclaresStrong(file, collected) {
		const scratch = { dependencies: new Set(), missingDependencies: new Set() };
		const declared = this._inPackagePaths(file, scratch, 'strong');
		if (this._nearestOctanePackageRule(nodePath.dirname(file)).rule?.strong.length) {
			addMetadata(collected, finishMetadata(scratch));
		}
		return declared;
	}

	_inPackagePaths(file, collected, key) {
		const lookup = this._nearestOctanePackageRule(nodePath.dirname(file));
		addMetadata(collected, lookup);
		if (lookup.rule === null) return false;
		const relativeFile = nodePath.relative(lookup.rule.root, file);
		return lookup.rule[key].some((directory) => {
			const relativeDirectory = directory
				.replace(/[\\/]+$/, '')
				.split(/[\\/]/)
				.join(nodePath.sep);
			// Only `"strong": true` maps to the package root itself.
			if (relativeDirectory === '') return key === 'strong';
			return (
				relativeFile === relativeDirectory ||
				relativeFile.startsWith(relativeDirectory + nodePath.sep)
			);
		});
	}

	_isProjectOwnedSource(file) {
		const absoluteFile = nodePath.isAbsolute(file)
			? nodePath.resolve(file)
			: nodePath.resolve(this.root, file);
		if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(absoluteFile)) return false;
		return isPathInside(this.root, absoluteFile) || isPathInside(this.realRoot, absoluteFile);
	}

	_isApplicationSource(file, collected) {
		if (!this._isProjectOwnedSource(file)) return false;
		const absoluteFile = nodePath.isAbsolute(file)
			? nodePath.resolve(file)
			: nodePath.resolve(this.root, file);
		const application = this._nearestOctanePackageRule(this.root);
		const source = this._nearestOctanePackageRule(nodePath.dirname(absoluteFile));
		addMetadata(collected, application);
		addMetadata(collected, source);
		return (
			application.rule === null ||
			source.rule === null ||
			application.rule.root === source.rule.root
		);
	}

	/**
	 * How Strong mode reaches one module that Octane compiles: through its own
	 * `"use strong"` directive, through this compiler's application `strong`
	 * policy, through its package's `octane.strong` declaration, or none.
	 * `transform` makes the same decision inline; tooling reads it here (`octane analyze` builds its Strong coverage check
	 * on it) so the policy is never re-derived outside the compiler. Whether
	 * Octane compiles the module at all (`exclude`, `requireDirective`) is a
	 * separate question this does not answer.
	 *
	 * @param {string} code
	 * @param {string} id
	 * @returns {{ strong: boolean, directive: boolean, config: boolean, package: boolean }}
	 */
	strongModuleStatus(code, id) {
		const file = nodePath.resolve(this.root, cleanModuleId(id));
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		const config = this.defaults.strong === true && this._isApplicationSource(file, collected);
		const declared = this._packageDeclaresStrong(file, collected);
		const directive = code.includes('use strong') && declaresStrongMode(parseAnyModule(code, file));
		return { strong: config || declared || directive, directive, config, package: declared };
	}

	/**
	 * What the given Strong modules reach in other packages that does not
	 * compile under Strong mode, and the `octane/react` boundaries on the way,
	 * as this compiler decides each module's mode. `octane analyze
	 * --strong-dependencies` reports it; `strongDependencies.require` rejects it.
	 *
	 * @param {{ roots: string[], display?: (absolute: string) => string, files?: Set<string>, trace?: boolean, source?: string }} input
	 */
	findStrongDependencies({ roots, display, files, trace, source }) {
		return findStrongDependencies({
			roots,
			status: (source, absolute) => this.strongModuleStatus(source, absolute),
			modulePackage: (source, absolute) => this.modulePackage(source, absolute),
			read: (absolute) => nodeFs.readFileSync(absolute, 'utf8'),
			display: display ?? ((absolute) => nodePath.relative(this.root, absolute)),
			cache: this.strongDependencyModules,
			files,
			trace,
			source,
		});
	}

	/**
	 * The module's imports that are Octane built-in hooks under another name,
	 * which Strong diagnostics check as those built-ins (see
	 * findBuiltinHookImports). `files` collects every module the walk read, and
	 * `resolveImport` is the host's resolver (see `_importResolver`).
	 *
	 * @param {string} code
	 * @param {string} id
	 * @param {{ add: (absolute: string) => void }} [files]
	 * @param {ResolveImport} [resolveImport]
	 */
	builtinHookImports(code, id, files, resolveImport) {
		return findBuiltinHookImports({
			root: nodePath.resolve(this.root, cleanModuleId(id)),
			source: code,
			read: (absolute) => nodeFs.readFileSync(absolute, 'utf8'),
			parse: parseAnyModule,
			cache: this.exportModules,
			files,
			resolve: this._importResolver(resolveImport, files),
		});
	}

	/**
	 * What the module's render calls reach in the modules it imports from, which
	 * Strong diagnostics report at the call, or `null` without `strongImports` or
	 * outside application source. It follows application source, whether or not
	 * it is Strong, and trusts packages: an application cannot fix what a
	 * package's function reads. `files` collects every module the check reads,
	 * as the calls are made, and `resolveImport` is the host's resolver (see
	 * `_importResolver`).
	 *
	 * @param {string} id
	 * @param {{ add: (absolute: string) => void }} [files]
	 * @param {ResolveImport} [resolveImport]
	 */
	importedCallCheck(id, files, resolveImport) {
		const root = nodePath.resolve(this.root, cleanModuleId(id));
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		if (!this.defaults.strongImports || !this._isApplicationSource(root, collected)) return null;
		return createImportedCallCheck({
			root,
			read: (absolute) => nodeFs.readFileSync(absolute, 'utf8'),
			parse: parseAnyModule,
			analyze: (source, absolute, importedCall) =>
				analyzeStrongMode(
					parseAnyModule(source, absolute),
					source,
					nodePath.relative(this.realRoot, absolute).split(nodePath.sep).join('/'),
					{ strong: true, exportedCalls: true, importedCall },
				).checkExportedCall,
			follows: (absolute) => this._isApplicationFile(absolute, collected),
			cache: this.exportModules,
			files,
			resolve: this._importResolver(resolveImport, files),
		});
	}

	/** `_isApplicationSource` for a real path, when the root may itself be a link. */
	_isApplicationFile(absolute, collected) {
		return this._isApplicationSource(
			nodePath.resolve(this.root, nodePath.relative(this.realRoot, absolute)),
			collected,
		);
	}

	/**
	 * How the import walks resolve under `strongImports` when the host can
	 * answer for its aliases. Its answer counts only from application source to
	 * application source, which is all the checks follow. Every other import
	 * resolves as it does without a host. `files` also collects an answer inside
	 * the project that a package owns, since a manifest edit can change its owner.
	 *
	 * @param {ResolveImport} [resolveImport]
	 * @param {{ add: (absolute: string) => void }} [files]
	 */
	_importResolver(resolveImport, files) {
		if (resolveImport === undefined || !this.defaults.strongImports) return undefined;
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		return (request, importer) => {
			if (isHostRequest(request) && this._isApplicationFile(importer, collected)) {
				const answer = cleanModuleId(resolveImport(request, importer) ?? '');
				const file = nodePath.isAbsolute(answer) ? resolveFile(answer) : null;
				if (file !== null) {
					if (this._isApplicationFile(file, collected)) return file;
					if (this._isProjectOwnedSource(file)) files?.add(file);
				}
			}
			return resolveRequest(request, importer);
		};
	}

	/**
	 * Runs `compile`, which passes the `resolveImport` it is given on to
	 * `transform`, for a host whose own `resolve` is asynchronous. The module's
	 * own imports are resolved first. The checks may then reach an import of
	 * another module, which is resolved before compiling again. `answers` keeps
	 * what was resolved, so a host that shares it between modules rarely
	 * compiles one twice. With no import checks to make, `compile` runs at once
	 * and its result is returned as it is.
	 *
	 * @template T
	 * @param {string} code
	 * @param {string} id
	 * @param {(request: string, importer: string) => Promise<string | null | undefined>} resolve
	 * @param {(resolveImport?: ResolveImport) => T} compile
	 * @param {Map<string, string | null>} [answers]
	 * @returns {T | Promise<T>}
	 */
	resolvingImports(code, id, resolve, compile, answers = new Map()) {
		const file = nodePath.resolve(this.root, cleanModuleId(id));
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		if (
			!this.defaults.strongImports ||
			!(this.defaults.strong || code.includes('use strong')) ||
			!this._isApplicationSource(file, collected)
		) {
			return compile();
		}
		/** @type {Map<string, [string, string]>} */
		const unanswered = new Map();
		const resolveImport = (request, importer) => {
			const key = `${importer}\0${request}`;
			const answer = answers.get(key);
			if (answer === undefined) unanswered.set(key, [request, importer]);
			return answer ?? null;
		};
		const importer = realPathOrSelf(file);
		for (const { request, reexport } of runtimeRequests(code)) {
			if (!reexport && isHostRequest(request)) resolveImport(request, importer);
		}
		const attempt = async () => {
			const asked = [...unanswered];
			unanswered.clear();
			await Promise.all(
				asked.map(async ([key, [request, from]]) => {
					// The bundler reports an import it cannot resolve.
					const answer = await resolve(request, from).catch(() => null);
					answers.set(key, answer ?? null);
				}),
			);
			let result;
			try {
				result = compile(resolveImport);
			} catch (error) {
				if (unanswered.size === 0) throw error;
			}
			return unanswered.size === 0 ? result : attempt();
		};
		return attempt();
	}

	/**
	 * What `strongDependencies.require` rejects in one application module: each
	 * module in another package it reaches that does not compile under Strong
	 * mode, and each `octane/react` boundary, unless `allow` names it. Each
	 * entry points at the module's own import that leads there. `files`
	 * collects every module the walk read.
	 *
	 * @param {string} code
	 * @param {string} id
	 * @param {Set<string>} [files]
	 * @returns {{ code: 'OCTANE_STRONG_DEPENDENCY', request: string, line: number, column: number, message: string }[]}
	 */
	strongDependencyViolations(code, id, files) {
		const file = nodePath.resolve(this.root, cleanModuleId(id));
		const { packages, reactCompat } = this.findStrongDependencies({
			roots: [file],
			files,
			trace: true,
			source: code,
		});
		const { allow } = this.strongDependencies;
		const rejected = [
			...packages
				.filter((entry) => !allow.has(entry.name))
				.map((entry) => ({
					requests: entry.requests ?? [],
					message: `reaches ${entry.name} (${entry.modules.join(', ')}), which does not compile under Strong mode. Declare \`"octane": { "strong": … }\` in ${entry.name}'s package.json once it is Strong, or add ${JSON.stringify(entry.name)} to compiler.strongDependencies.allow.`,
				})),
			...(allow.has('octane/react')
				? []
				: reactCompat.map((entry) => ({
						requests: entry.requests ?? [],
						message: `reaches the octane/react (ReactCompat) boundary in ${entry.package} (${entry.module}), which no Strong rule checks. Add "octane/react" to compiler.strongDependencies.allow to keep it.`,
					}))),
		];
		return rejected.flatMap(({ requests, message }) =>
			requests.map((request) => {
				const offset =
					request === '' ? -1 : code.search(new RegExp(`['"]${escapeRegExp(request)}['"]`));
				const before = offset === -1 ? '' : code.slice(0, offset);
				return {
					code: /** @type {const} */ ('OCTANE_STRONG_DEPENDENCY'),
					request,
					line: before.split('\n').length,
					column: offset === -1 ? 0 : offset - before.lastIndexOf('\n') - 1,
					message: `${request === '' ? 'This module' : `Import ${JSON.stringify(request)}`} ${message}`,
				};
			}),
		);
	}

	/**
	 * Every module a cross-module walk read, and its package manifest, decides
	 * the walk's answer, so each one is watched.
	 */
	_watchWalk(files, file, collected) {
		for (const dependency of files) {
			if (dependency === file) continue;
			collected.dependencies.add(dependency);
			addMetadata(collected, this._nearestOctanePackageRule(nodePath.dirname(dependency)));
		}
	}

	/** Throws the first of `strongDependencyViolations`, and watches what the walk read. */
	_assertStrongDependencies(code, file, collected) {
		if (this.strongDependencyPassed.get(file) === code) return;
		let files = new Set();
		let violations = this.strongDependencyViolations(code, file, files);
		if (violations.length > 0) {
			// A failed transform registers no watch files, so the fix (a manifest
			// declaration, a directive) may not have reached the caches. Confirm
			// from disk before failing.
			this.strongDependencyModules.clear();
			this.manifestRuleCache.clear();
			files = new Set();
			violations = this.strongDependencyViolations(code, file, files);
		}
		this._watchWalk(files, file, collected);
		if (violations.length === 0) {
			this.strongDependencyPassed.set(file, code);
			return;
		}
		const [first] = violations;
		const filename = this._canonicalModuleId(file);
		const error = new Error(
			`OCTANE_STRONG_DEPENDENCY: ${filename}:${first.line}:${first.column + 1}: ${first.message}${
				violations.length > 1 ? ` (${violations.length - 1} more)` : ''
			}`,
		);
		error.code = first.code;
		error.filename = filename;
		error.loc = { file, line: first.line, column: first.column };
		throw error;
	}

	/**
	 * The package that owns a module by its nearest manifest (`null` outside
	 * any package), and whether `transform` may compile the module or slot its
	 * hooks, decided as its parse-free gates decide it. `octane analyze` reads
	 * it to group the dependency modules a Strong module imports by package.
	 *
	 * @param {string} code
	 * @param {string} id
	 * @returns {{ name: string | null, root: string | null, compiled: boolean }}
	 */
	modulePackage(code, id) {
		const file = nodePath.resolve(this.root, cleanModuleId(id));
		const { rule } = this._nearestOctanePackageRule(nodePath.dirname(file));
		return {
			name: rule?.name ?? null,
			root: rule?.root ?? null,
			compiled: this._preflightScope(code, file) !== 'none',
		};
	}

	_isInstalledOctaneSource(file, collected) {
		// Project-owned TS/JS/TSX is always eligible. A linked package is commonly
		// handed to bundlers as its real path, without a node_modules segment, so
		// external files must make the same manifest-declared Octane decision as an
		// installed package instead of being mistaken for application source.
		if (this._isProjectOwnedSource(file)) return true;
		const absoluteFile = nodePath.isAbsolute(file)
			? nodePath.resolve(file)
			: nodePath.resolve(this.root, file);
		const lookup = this._nearestOctanePackageRule(nodePath.dirname(absoluteFile));
		addMetadata(collected, lookup);
		return lookup.rule?.usesOctane === true;
	}

	_isFullCompileSource(file, collected) {
		return (
			file.endsWith('.tsrx') ||
			(file.endsWith('.tsx') && this._isInstalledOctaneSource(file, collected))
		);
	}

	/**
	 * Does a leading `@jsxImportSource` pragma claim this module for Octane?
	 * `octane`, its Strong type surface, and registered renderer intrinsics count;
	 * a pragma naming a FOREIGN source (`react`, `@emotion/react`, …) does not
	 * claim the file — under the requireDirective gate the module behaves
	 * exactly like an unmarked one.
	 */
	_pragmaClaimsOwnership(code) {
		const pragmaModule = findLeadingJsxImportSourcePragma(code);
		return pragmaModule !== null && this.pragmaOwnedModules.has(pragmaModule);
	}

	_isReactJsxSource(code, file) {
		return (
			this.requireDirective &&
			file.endsWith('.tsx') &&
			!this.pragmaOwnedModules.has('react') &&
			!this._isProjectOwnedSource(file) &&
			findLeadingJsxImportSourcePragma(code) === 'react'
		);
	}

	/**
	 * The requireDirective ownership gate for one project-owned module.
	 * A project `.tsrx` is Octane's by extension — in an Octane pipeline
	 * nothing else compiles the syntax, so there is nothing to opt into;
	 * every other project module is Octane's only when `pragmaOwned` (its
	 * leading `@jsxImportSource` pragma names octane, octane/strong, or a
	 * registered renderer's intrinsics module). This gate covers full compilation;
	 * the plain `.ts`/`.js` hook-slotting branch of `transform` applies the same
	 * pragma rule inline.
	 * Two carve-outs: installed and linked packages are exempt (their
	 * manifest `usesOctane` rule — a declared `octane` dependency, or
	 * `octane.source` for a package outside `node_modules` — is already the
	 * explicit per-package decision). An explicit React .tsx is checked
	 * separately, and `exclude` path fragments are never
	 * Octane's — tsrx
	 * syntax can target other renderers (e.g. `@tsrx/react`), so a project
	 * routing part of its `.tsrx` through a different tsrx compiler lists
	 * those paths in `exclude`, and the exclusion wins even over an
	 * ownership pragma.
	 */
	_passesOwnershipGate(file, filename, pragmaOwned) {
		if (!this.requireDirective) return true;
		if (!this._isProjectOwnedSource(file)) return true;
		if (this.exclude.some((path) => file.includes(path))) {
			this._warnExcludedPragmaConflict(file, filename, pragmaOwned);
			return false;
		}
		return file.endsWith('.tsrx') || pragmaOwned;
	}

	/**
	 * requireDirective diagnostic: an exclusion beats an ownership pragma,
	 * and the module stays with its excluded-path owner. Warn once so the
	 * conflicting signals never resolve as a silent no-op. Shared by the
	 * full-compile gate and the `.ts`/`.js` hook-slot exclusion. An excluded
	 * `.tsrx` is NOT a conflict — pairing extension ownership with `exclude`
	 * is exactly how a project routes `.tsrx` to another tsrx compiler.
	 */
	_warnExcludedPragmaConflict(file, filename, pragmaOwned) {
		if (!pragmaOwned || this.warn === null) return;
		if (!this._isProjectOwnedSource(file) || this.warnedOwnership.has(filename)) return;
		this.warnedOwnership.add(filename);
		this.warn(
			`${filename} declares Octane ownership with a leading @jsxImportSource pragma but matches an excluded path — the exclusion wins and Octane will not compile it.`,
		);
	}

	/**
	 * requireDirective diagnostic: a project-owned module (`.tsx`, `.ts`, or
	 * `.js`) imports from 'octane' but declared no ownership, so Octane
	 * leaves it to the host toolchain untouched — no compilation, no hook
	 * slotting. Usually a forgotten pragma; occasionally an intentional
	 * type-only or hook-free import — hence a warning, never an error.
	 */
	_warnUnmarkedOctaneImport(code, filename) {
		if (this.warn === null || this.warnedOwnership.has(filename)) return;
		if (!/from\s*['"]octane(?:\/signals\/(?:client|server))?['"]/.test(code)) return;
		this.warnedOwnership.add(filename);
		this.warn(
			`${filename} imports from 'octane' but has no leading /** @jsxImportSource octane */ pragma — with requireDirective enabled, Octane will not compile or transform it. Add the pragma at the top of the module if Octane should own it.`,
		);
	}

	_forwardCompileDiagnostics(diagnostics) {
		if (this.warn === null) return;
		for (const diagnostic of diagnostics ?? []) {
			const key = `${diagnostic.code}\0${diagnostic.filename}\0${diagnostic.start.offset}\0${diagnostic.end.offset}`;
			if (this.warnedCompileDiagnostics.has(key)) continue;
			this.warnedCompileDiagnostics.add(key);
			this.warn(formatCompileDiagnostic(diagnostic));
		}
	}

	/** Only a `*.data.ts` module loses the functions that serve its contracts. */
	_warnDataImplementations(code, file) {
		// Vitest compiles for the client too, and may serve the contracts of a test there.
		if (this.warn === null || process.env.VITEST) return;
		for (const message of dataImplementationWarnings(code, file)) {
			if (this.warnedCompileDiagnostics.has(message)) continue;
			this.warnedCompileDiagnostics.add(message);
			this.warn(message);
		}
	}

	_assertClientOnlySourceSupported(file, filename, renderer, collected) {
		if (renderer.server !== 'client-only' || this._isFullCompileSource(file, collected)) return;
		const error = new Error(
			`Renderer rule ${JSON.stringify(renderer.id)} selects ${JSON.stringify(filename)} as server: "client-only", but export-preserving server stubs currently require an Octane-compiled .tsrx file or eligible raw .tsx source. Narrow the renderer rule so it cannot match ${JSON.stringify(filename)}.`,
		);
		error.code = 'OCTANE_CLIENT_ONLY_SOURCE_UNSUPPORTED';
		error.filename = filename;
		throw error;
	}

	_profileModuleId(file, collected) {
		const absoluteFile = nodePath.isAbsolute(file)
			? nodePath.resolve(file)
			: nodePath.resolve(this.root, file);
		const isInstalledPath = /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(absoluteFile);
		let containingRoot = null;
		if (!isInstalledPath) {
			if (isPathInside(this.root, absoluteFile)) containingRoot = this.root;
			else if (isPathInside(this.realRoot, absoluteFile)) containingRoot = this.realRoot;
		}
		if (containingRoot !== null) return canonicalModuleId(absoluteFile, containingRoot);

		// Linked and installed source packages need an ID portable across package
		// managers and machines. Their nearest package manifest supplies both the
		// public package name and the package-relative source path.
		const lookup = this._nearestOctanePackageRule(nodePath.dirname(absoluteFile));
		addMetadata(collected, lookup);
		if (lookup.rule?.name) {
			const packagePath = normalizeModulePath(nodePath.relative(lookup.rule.root, absoluteFile));
			return `/@package/${encodeURIComponent(lookup.rule.name)}/${packagePath}`;
		}

		// Never embed an arbitrary absolute host path in profiling metadata. The
		// basename fallback may collide, but remains useful and deliberately makes
		// that limitation visible through the reserved external namespace.
		return `/@external/${nodePath.basename(absoluteFile)}`;
	}

	/**
	 * Resolve the privacy-safe source identity used by profiling metadata.
	 *
	 * Kept on the shared compiler instance so non-TSRX transforms (notably MDX)
	 * reuse the same real-root, package-manifest cache, and invalidation rules as
	 * the core compiler. Callers may register the returned manifest dependencies
	 * with their bundler watcher.
	 */
	resolveProfileModuleId(id) {
		const collected = {
			dependencies: new Set(),
			missingDependencies: new Set(),
		};
		return {
			id: this._profileModuleId(cleanModuleId(id), collected),
			...finishMetadata(collected),
		};
	}

	/**
	 * Discover installed source packages which consume Octane, recursively
	 * following runtime dependencies between those packages.
	 */
	discoverSourceDependencies() {
		if (this.discoveryCache !== null) return this.discoveryCache;
		const collected = {
			dependencies: new Set(),
			missingDependencies: new Set(),
		};
		// Vite's root is the directory containing index.html, not necessarily the
		// package root. Multi-entry examples commonly keep one package.json above
		// sibling roots (for example `jsx/` and `tsrx/`). Walk upward to the nearest
		// owning manifest while watching every missing nearer path: creating a new
		// nested package boundary must invalidate discovery on the next rebuild.
		let projectManifestPath = null;
		let projectManifestRoot = null;
		let projectManifest = null;
		let candidateRoot = this.root;
		for (;;) {
			const candidate = nodePath.join(candidateRoot, 'package.json');
			if (nodeFs.existsSync(candidate)) {
				collected.dependencies.add(candidate);
				projectManifestPath = candidate;
				projectManifestRoot = candidateRoot;
				try {
					projectManifest = JSON.parse(nodeFs.readFileSync(candidate, 'utf8'));
				} catch {
					// The nearest manifest owns this root even when it is temporarily
					// unreadable or invalid. Do not silently inherit a parent package.
				}
				break;
			}
			collected.missingDependencies.add(candidate);
			const parent = nodePath.dirname(candidateRoot);
			if (parent === candidateRoot) break;
			candidateRoot = parent;
		}
		if (projectManifestPath === null || projectManifestRoot === null || projectManifest === null) {
			this.discoveryCache = {
				packages: [],
				viteOptimizeDepsExclusions: [],
				...finishMetadata(collected),
			};
			return this.discoveryCache;
		}

		const dependencyNames = new Set();
		for (const field of OCTANE_DEPENDENCY_FIELDS) {
			for (const name of Object.keys(projectManifest[field] ?? {})) dependencyNames.add(name);
		}
		const sourceDependencies = new Set();
		const viteOptimizeDepsExclusionRules = new Set();
		const viteOptimizeDepsCandidates = new Set(dependencyNames);
		const visitedPackageRoots = new Set();
		const visit = (name, issuerRoot) => {
			const packageRequire = nodeModule.createRequire(nodePath.join(issuerRoot, 'package.json'));
			let entry;
			try {
				entry = packageRequire.resolve(name);
			} catch {
				// Match Node's upward node_modules search: package managers commonly
				// satisfy a nested raw-source dependency by hoisting it to the project
				// root. Prefer the installed manifest when the package entry itself is
				// unresolvable (for example a require condition targeting a missing
				// prepack-only CommonJS build).
				entry = resolveInstalledPackageManifest(name, issuerRoot, collected);
				if (entry === null) return;
			}
			const lookup = this._nearestOctanePackageRule(nodePath.dirname(entry));
			addMetadata(collected, lookup);
			if (!lookup.rule?.usesOctane) return;
			sourceDependencies.add(name);
			for (const dependency of lookup.rule.viteOptimizeDepsExclusions) {
				viteOptimizeDepsExclusionRules.add(dependency);
			}
			for (const dependency of lookup.rule.runtimeDependencies) {
				viteOptimizeDepsCandidates.add(dependency);
			}
			let packageRoot = lookup.rule.root;
			try {
				packageRoot = nodeFs.realpathSync(packageRoot);
			} catch {
				// Keep the resolved/symlink path as the cycle key.
			}
			if (visitedPackageRoots.has(packageRoot)) return;
			visitedPackageRoots.add(packageRoot);
			for (const dependency of lookup.rule.runtimeDependencies) {
				visit(dependency, lookup.rule.root);
			}
		};
		for (const name of dependencyNames) visit(name, projectManifestRoot);
		const viteOptimizeDepsExclusions = expandViteOptimizeDepsExclusions(
			viteOptimizeDepsExclusionRules,
			viteOptimizeDepsCandidates,
		);

		this.discoveryCache = {
			packages: [...sourceDependencies].sort(),
			viteOptimizeDepsExclusions: [...viteOptimizeDepsExclusions].sort(),
			...finishMetadata(collected),
		};
		return this.discoveryCache;
	}

	resolveRuntimeRequest(request, environment = this.defaults.environment) {
		return resolveOctaneRuntimeRequest(request, environment);
	}

	_canonicalModuleId(id) {
		const file = cleanModuleId(id);
		if (
			nodePath.isAbsolute(file) &&
			!isPathInside(this.root, file) &&
			isPathInside(this.realRoot, file)
		) {
			return canonicalModuleId(file, this.realRoot);
		}
		return canonicalModuleId(file, this.root);
	}

	/** Static requests adapters resolve before a server transform. */
	findServerImportRequests(code, id) {
		const filename = this._canonicalModuleId(id);
		// Plain JavaScript spells every runtime request as module syntax, so the
		// lexer reads them without a full parse. It can also report a Flow
		// `import type`, which the client-only live-use check already skips.
		if (typeof code === 'string' && /\.[cm]?js$/.test(filename)) {
			const requests = lexStaticImportRequests(code, filename);
			if (requests !== null) return requests;
		}
		return findStaticRuntimeImportRequests(code, filename);
	}

	/**
	 * @internal How much of a module an adapter preflight must classify, decided
	 * from its id, manifests, and text without parsing it. `'compile'`: Octane
	 * may compile it, and compilation reads every authored fact. `'slots'`: a
	 * plain module that may be hook-slotted, which reads only its void-component
	 * imports. `'none'`: `transform` passes it through without reading any of
	 * them. Server client-only classification and a virtual barrel's descriptor
	 * re-exports apply to every module whatever its scope.
	 */
	_preflightScope(code, id) {
		const file = cleanModuleId(id);
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		if (this._isFullCompileSource(file, collected) && !this._isReactJsxSource(code, file))
			return 'compile';
		return isPlainHelperSource(file) && this._mayHookSlot(code, file, collected) ? 'slots' : 'none';
	}

	/**
	 * The parse-free gates in front of plain `.ts`/`.js` hook slotting, in the
	 * order `transform` applies them. A module failing one always passes
	 * through; one passing them all can still be declined by the ownership,
	 * manual-slot, and pragma checks that follow.
	 */
	_mayHookSlot(code, file, collected) {
		return (
			!OCTANE_NO_SLOT.test(code) &&
			!this.exclude.some((path) => file.includes(path)) &&
			// Manual factories can import only other binding helpers, so their
			// escaping hooks still need a provider boundary. Unrelated helpers keep
			// their cheap pass-through without collecting unused manifest watches.
			(importsHookRuntime(code) || /(?:\b|_)use[A-Z]/.test(code)) &&
			this._isInstalledOctaneSource(file, collected)
		);
	}

	/** @internal Classify descriptor exports from a read-only AST into a reusable receipt. */
	_analyzeDescriptorChildrenExports(authority, source, id, ast) {
		if (
			authority === null ||
			authority !== descriptorChildrenExportAuthorities.get(this) ||
			typeof source !== 'string' ||
			typeof id !== 'string' ||
			ast === null ||
			typeof ast !== 'object' ||
			ast.type !== 'Program'
		) {
			throw new TypeError('Invalid descriptor-children preflight input.');
		}
		const exports = findDescriptorChildrenExports(ast, id);
		const receipt = Object.freeze({});
		descriptorChildrenExportAnalyses.set(receipt, {
			compiler: this,
			digest: descriptorSourceDigest(source),
			id,
			// Parser names can be V8 slices of the whole source; copy them so a
			// cached receipt never keeps that source alive.
			exports: Object.freeze(exports.length === 0 ? exports : structuredClone(exports)),
		});
		return receipt;
	}

	/** @internal Mint a one-transform proof from a receipt for this exact source/id. */
	_prepareDescriptorChildrenExports(authority, receipt, source, id) {
		if (
			authority === null ||
			authority !== descriptorChildrenExportAuthorities.get(this) ||
			typeof source !== 'string' ||
			typeof id !== 'string'
		) {
			throw new TypeError('Invalid descriptor-children preflight input.');
		}
		const analysis = descriptorChildrenExportAnalyses.get(receipt);
		// A receipt from another compiler, module query, or source falls back to
		// the compiler's own string classifier rather than transferring facts.
		if (
			analysis?.compiler !== this ||
			analysis.id !== id ||
			analysis.digest !== descriptorSourceDigest(source)
		) {
			return null;
		}
		const proof = Object.freeze({});
		descriptorChildrenExportProofs.set(proof, { source, id, exports: analysis.exports });
		return proof;
	}

	/** CSS proof discovery uses the same ownership gate as the eventual compile. */
	findCssModuleImportRequests(code, id, environment = 'client', parsedAst = null) {
		if (typeof code !== 'string' || !code.includes('.module.')) return [];
		// The live-read witness currently follows DOM host ownership only. Even
		// a DOM-owned module can delegate a JSX-valued prop to another renderer.
		if (Object.keys(this.renderers.boundaries).length > 0) return [];
		const file = cleanModuleId(id);
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		if (!this._isFullCompileSource(file, collected) || this._isReactJsxSource(code, file))
			return [];
		const filename = this._canonicalModuleId(file);
		const pragmaOwned =
			this.requireDirective &&
			file.endsWith('.tsx') &&
			this._isProjectOwnedSource(file) &&
			this._pragmaClaimsOwnership(code);
		if (!this._passesOwnershipGate(file, filename, pragmaOwned)) return [];
		const renderer = resolveRendererForFile(this.renderers, filename);
		if (
			renderer.target !== 'dom' ||
			(environment === 'server' && renderer.server === 'client-only')
		) {
			return [];
		}
		return findCssModuleImportRequests(parsedAst ?? code, filename);
	}

	/**
	 * requireDirective ownership for code-less classification: a project
	 * `.tsrx` is Octane's by extension; any other project module needs its
	 * leading @jsxImportSource pragma read from disk. An eligible package
	 * `.tsx` can explicitly choose React. Preserve the manifest decision
	 * for virtual external files, while a project module needs a positive
	 * Octane claim to expose a client reference.
	 */
	_ownershipForFile(file, collected) {
		if (!this.requireDirective) return true;
		const projectOwned = this._isProjectOwnedSource(file);
		if (projectOwned && this.exclude.some((path) => file.includes(path))) return false;
		if (file.endsWith('.tsrx')) return true;
		if (
			!projectOwned &&
			(!file.endsWith('.tsx') ||
				this.pragmaOwnedModules.has('react') ||
				!this._isFullCompileSource(file, collected))
		) {
			return true;
		}
		let code;
		try {
			code = nodeFs.readFileSync(
				nodePath.isAbsolute(file) ? nodePath.resolve(file) : nodePath.resolve(this.root, file),
				'utf8',
			);
		} catch {
			// Unreadable project files need a positive Octane claim. Preserve
			// the existing manifest classification for external virtual files.
			return !projectOwned;
		}
		return projectOwned ? this._pragmaClaimsOwnership(code) : !this._isReactJsxSource(code, file);
	}

	/** Classify a bundler-resolved module without loading or evaluating it. */
	clientReferenceForFile(id) {
		const file = cleanModuleId(id);
		const filename = this._canonicalModuleId(file);
		const renderer = resolveRendererForFile(this.renderers, filename);
		// A renderer rule can only claim modules Octane owns. Under the
		// requireDirective gate an unmarked project module belongs to the
		// host toolchain: no client reference, matching its pass-through
		// transform (server-graph identity must not split from output).
		const collected = { dependencies: new Set(), missingDependencies: new Set() };
		if (renderer.server === 'client-only' && !this._ownershipForFile(file, collected)) return null;
		this._assertClientOnlySourceSupported(file, filename, renderer, collected);
		return renderer.server === 'client-only' ? createClientReference(renderer.id, filename) : null;
	}

	_passThrough(code, collected) {
		if (collected.dependencies.size === 0 && collected.missingDependencies.size === 0) {
			return null;
		}
		return {
			code,
			map: null,
			kind: 'none',
			...finishMetadata(collected),
		};
	}

	transform(code, id, options = {}) {
		const result = this._transform(code, id, options);
		if ((options.environment ?? this.defaults.environment) === 'client')
			blankServerSourceInMap(result?.map);
		return result;
	}

	_transform(code, id, options) {
		assertNativeReadOptions(options);
		const preparedDescriptorChildrenExports = consumeDescriptorChildrenExportProof(
			options._descriptorChildrenExportsProof,
			code,
			id,
		);
		const file = cleanModuleId(id);
		const hydrateBoundaryPath = hydrateBoundaryPathFromId(id);
		const bindingRequest = parseDomBindingRequest(id);
		const islandRequest = parseDomBindingIslandRequest(id);
		if ((bindingRequest !== null || islandRequest !== null) && hydrateBoundaryPath !== null) {
			throw new Error('Octane DOM binding and Hydrate queries cannot be combined.');
		}
		const collected = {
			dependencies: new Set(),
			missingDependencies: new Set(),
		};
		const environment = options.environment ?? this.defaults.environment;
		const output = normalizeOutput(options.output ?? this.defaults.output);
		if (environment !== 'client' && environment !== 'server') {
			throw new Error(
				`Unknown Octane environment ${JSON.stringify(environment)} — expected 'client' or 'server'.`,
			);
		}
		const requestedHmr = normalizeHmrDialect(options.hmr ?? this.defaults.hmr);
		const hmr = environment === 'server' ? false : requestedHmr;
		// Server HMR stays disabled, but integrations may explicitly request DEV
		// server diagnostics (Vite does this for `serve`). With no explicit value,
		// server transforms retain their established production default.
		const dev = options.dev ?? this.defaults.dev ?? (environment === 'client' && !!hmr);
		// Profiling is a client-runtime build specialization, deliberately independent
		// of both HMR and dev hydration diagnostics. Server transforms stay byte-for-
		// byte identical even when a shared client/server bundler configuration opts in.
		const profile = environment === 'client' && (options.profile ?? this.defaults.profile) === true;
		const inlineHookMemo = (options.inlineHookMemo ?? this.defaults.inlineHookMemo) !== false;
		// An application's global policy never leaks into installed or linked
		// compatibility packages, including workspace packages nested inside the
		// project root. Modules may still opt themselves in with their own
		// directive, which the authored-source compiler resolves separately.
		const strong =
			((options.strong ?? this.defaults.strong) === true &&
				this._isApplicationSource(file, collected)) ||
			this._packageDeclaresStrong(file, collected);
		if (strong && this.strongDependencies.require && this._isApplicationSource(file, collected)) {
			this._assertStrongDependencies(code, nodePath.resolve(this.root, file), collected);
		}
		// What Strong diagnostics know about the module's imports: which only
		// rename a built-in hook, and what a render call to one reaches. The
		// compiler asks the second as it finds the calls. Compiled output does
		// not change.
		const strongImportFacts = () => {
			if (!strong && !code.includes('use strong')) return null;
			const absolute = nodePath.resolve(this.root, file);
			const files = { add: (read) => this._watchWalk([read], absolute, collected) };
			const found = this.builtinHookImports(code, absolute, files, options.resolveImport);
			const importedCall = this.importedCallCheck(absolute, files, options.resolveImport);
			return {
				...(found.length === 0 ? null : { builtinHookImports: found }),
				...(importedCall === null ? null : { importedCall }),
			};
		};
		const universalRuntime = normalizeUniversalRuntime(
			options.universalRuntime ?? this.defaults.universalRuntime,
		);
		const filename = this._canonicalModuleId(file);
		const targetRuntimeRequests = (source, kind, streamedSignals = false) => {
			if (environment !== 'server' || options.explicitRuntimeRequests !== true) return null;
			const runtimeResult = rewriteServerRuntimeRequests(source, filename);
			if (runtimeResult === null) return null;
			return {
				code: runtimeResult.code,
				map: runtimeResult.map,
				kind,
				...(streamedSignals ? { streamedSignals: true } : null),
				...finishMetadata(collected),
			};
		};
		const passThrough = () => {
			return targetRuntimeRequests(code, 'runtime-requests') ?? this._passThrough(code, collected);
		};
		const blockRequest = moduleBlockRequest(id);
		if (blockRequest === 'worker-url' || blockRequest === 'shared-worker-url') {
			throw new Error(`Octane \`?octane-${blockRequest}\` modules come from the bundler plugin.`);
		}
		if (blockRequest !== null) {
			if (hydrateBoundaryPath !== null || bindingRequest !== null || islandRequest !== null) {
				throw new Error(
					'Octane `?server`, `?octane-worker` and `?octane-shared-worker` imports cannot be combined with other Octane queries.',
				);
			}
			const out =
				blockRequest === 'worker-chunk' || blockRequest === 'shared-worker-chunk'
					? compileWorkerChunk(
							code,
							filename,
							blockRequest === 'worker-chunk' ? 'worker' : 'sharedWorker',
						)
					: compileBlockExports(code, filename, environment, blockRequest);
			const kind =
				blockRequest === 'server'
					? 'server-stubs'
					: blockRequest === 'worker' || blockRequest === 'sharedWorker'
						? 'worker-stubs'
						: 'worker-chunk';
			return { code: out.code, map: out.map, kind, ...finishMetadata(collected) };
		}
		// The browser's copy of a contract module keeps its contracts, never the functions serving them.
		const dataClient = environment === 'client' ? stripDataImplementations(code, file) : null;
		if (dataClient !== null)
			return { ...dataClient, kind: 'data-client', ...finishMetadata(collected) };
		if (environment === 'client') this._warnDataImplementations(code, file);
		const clientOnlyImports =
			environment === 'server' && Array.isArray(options.clientOnlyImports)
				? options.clientOnlyImports
				: [];

		const renderer = resolveRendererForFile(this.renderers, filename);
		const plainHelperSource = isPlainHelperSource(file);
		// Ownership is checked only where it can matter: outside the
		// requireDirective gate every eligible module already compiles, and a
		// project `.tsrx` is Octane's by extension — so only project `.tsx`
		// and plain `.ts`/`.js` are scanned for the leading pragma.
		const pragmaOwned =
			this.requireDirective &&
			(file.endsWith('.tsx') || plainHelperSource) &&
			this._isProjectOwnedSource(file) &&
			this._pragmaClaimsOwnership(code);
		const octaneMarked = file.endsWith('.tsrx') || pragmaOwned;
		const eligible = this._isFullCompileSource(file, collected);
		const reactOwned = eligible && this._isReactJsxSource(code, file);
		const fullCompile =
			eligible && !reactOwned && this._passesOwnershipGate(file, filename, pragmaOwned);
		if ((bindingRequest !== null || islandRequest !== null) && !fullCompile) {
			throw new Error('Octane DOM binding queries require a compiler-owned .tsrx/.tsx view.');
		}
		// The narrow-the-rule config error concerns modules Octane owns. Under
		// the ownership gate a host-owned project module (unmarked, or in an
		// excluded path) may legitimately sit inside a client-only include in a
		// mixed repo — it passes through here, and clientReferenceForFile
		// returns no reference for it, so classification and transform agree.
		const hostOwned =
			reactOwned ||
			(this.requireDirective &&
				this._isProjectOwnedSource(file) &&
				(!octaneMarked || this.exclude.some((path) => file.includes(path))));
		if (!hostOwned) this._assertClientOnlySourceSupported(file, filename, renderer, collected);
		if (
			plainHelperSource &&
			(renderer.target === 'universal' || renderer.target === 'valdi') &&
			renderer.validation !== undefined &&
			this._isProjectOwnedSource(file) &&
			!this.exclude.some((path) => file.includes(path)) &&
			!hostOwned
		) {
			// Renderer rules also own the runtime assumptions of their project-local
			// helper modules. Validate those assumptions without claiming their output:
			// the existing hook-slot/pass-through branch below remains authoritative.
			validateRendererModuleSource(code, filename, renderer);
		}
		const compileModule = () => {
			const profileFilename = profile ? this._profileModuleId(file, collected) : undefined;
			const clientReference =
				renderer.server === 'client-only' ? createClientReference(renderer.id, filename) : null;
			if (environment === 'server' && clientReference !== null) {
				const stub = createClientOnlyServerStub(code, filename, renderer.id);
				return {
					ast: stub.ast,
					code: stub.code,
					map: stub.map,
					kind: 'client-only-stub',
					renderer,
					clientReference,
					clientOnlyExports: stub.exports,
					...finishMetadata(collected),
				};
			}
			const hasRendererBoundaries = Object.keys(this.renderers.boundaries).length > 0;
			const collectCssModuleConstants =
				renderer.target === 'dom' &&
				!hasRendererBoundaries &&
				typeof options.resolveCssModuleConstant === 'function';
			const compileFilename =
				islandRequest !== null
					? formatDomBindingIslandRequest(filename, islandRequest)
					: bindingRequest !== null
						? formatDomBindingRequest(filename, bindingRequest)
						: hydrateBoundaryPath === null
							? filename
							: `${filename}?${HYDRATE_QUERY_PARAM}=${encodeURIComponent(hydrateBoundaryPath)}${
									isHydrateIslandRendererRequest(id) ? `&${HYDRATE_ISLAND_RENDERER_QUERY}=1` : ''
								}`;
			const compileOptions = {
				...(output === 'ts' ? { output } : null),
				hmr,
				mode: environment,
				dev,
				...(renderer.target === 'dom' &&
				(options.knownAttributeSpreads ?? this.defaults.knownAttributeSpreads) !== undefined
					? {
							knownAttributeSpreads:
								options.knownAttributeSpreads ?? this.defaults.knownAttributeSpreads,
						}
					: null),
				...(renderer.target === 'dom' && options.textTypeFacts !== undefined
					? { textTypeFacts: options.textTypeFacts }
					: null),
				...(renderer.target === 'dom' &&
				(options.domBindingFixedProps ?? this.defaults.domBindingFixedProps) !== undefined
					? {
							domBindingFixedProps:
								options.domBindingFixedProps ?? this.defaults.domBindingFixedProps,
						}
					: null),
				...(renderer.target === 'dom' &&
				(options.opaqueSignalHandles ?? this.defaults.opaqueSignalHandles) === true
					? { opaqueSignalHandles: true }
					: null),
				profile,
				profileFilename,
				...(inlineHookMemo ? null : { inlineHookMemo: false }),
				...(strong ? { strong: true } : null),
				...strongImportFacts(),
				...(universalRuntime === undefined ? null : { universalRuntime }),
				// Keep the established DOM compiler call byte-for-byte equivalent. A
				// renderer descriptor is an orthogonal compiler input only for the
				// universal branch selected at this template boundary.
				...(renderer.target === 'dom' ? null : { renderer }),
				// Boundary metadata is a lexical compiler input even in a DOM-owned
				// module: a matching imported component can delegate one prop region to
				// another renderer. Keep the option absent for the normal empty-config
				// DOM path so its compiler invocation and output remain unchanged.
				...(hasRendererBoundaries ? { rendererBoundaries: this.renderers.boundaries } : null),
				...(hasRendererBoundaries ? { rendererRegistry: this.renderers.registry } : null),
				...(clientOnlyImports.length > 0 ? { clientOnlyImports } : null),
				...(environment === 'client' && typeof options.isVoidComponentImport === 'function'
					? { isVoidComponentImport: options.isVoidComponentImport }
					: null),
				...(environment === 'client' && typeof options.isLiteComponentImport === 'function'
					? { isLiteComponentImport: options.isLiteComponentImport }
					: null),
				...(environment === 'client' && typeof options.isStrongLiteComponentImport === 'function'
					? { isStrongLiteComponentImport: options.isStrongLiteComponentImport }
					: null),
				...(environment === 'client' && typeof options.isAnchorlessComponentImport === 'function'
					? { isAnchorlessComponentImport: options.isAnchorlessComponentImport }
					: null),
				...(environment === 'client' && typeof options.isCompilerMemoImport === 'function'
					? { isCompilerMemoImport: options.isCompilerMemoImport }
					: null),
				...(environment === 'client' &&
				typeof options.compilerMemoImportRenderedProps === 'function'
					? { compilerMemoImportRenderedProps: options.compilerMemoImportRenderedProps }
					: null),
				...(typeof options.isDescriptorChildrenImport === 'function'
					? { isDescriptorChildrenImport: options.isDescriptorChildrenImport }
					: null),
				...(typeof options.propSlotsForImport === 'function'
					? { propSlotsForImport: options.propSlotsForImport }
					: null),
				...(collectCssModuleConstants
					? {
							resolveCssModuleConstant: options.resolveCssModuleConstant,
							...(options.preserveCssModuleReferences === undefined
								? null
								: { preserveCssModuleReferences: options.preserveCssModuleReferences }),
						}
					: null),
			};
			const collectVoidComponentExports =
				environment === 'client' && options.collectVoidComponentExports === true;
			let out;
			let voidComponentAst = null;
			let cssModuleConstantImports;
			let independentWidgets;
			const collectIndependentWidgets = code.includes('Hydrate') && code.includes('independent');
			if (collectVoidComponentExports || collectCssModuleConstants || collectIndependentWidgets) {
				const compilation = compileForBundler(code, compileFilename, compileOptions);
				out = compilation.result;
				if (collectIndependentWidgets) independentWidgets = compilation.independentWidgets;
				if (collectVoidComponentExports) voidComponentAst = compilation.hydrateAst;
				if (collectCssModuleConstants) {
					cssModuleConstantImports = compilation.cssModuleConstantImports;
				}
			} else {
				out = compile(code, compileFilename, compileOptions);
			}
			this._forwardCompileDiagnostics(out.diagnostics);
			return {
				code: out.code,
				map: out.map,
				diagnostics: out.diagnostics,
				kind: 'compile',
				...(out.lang === undefined ? null : { lang: out.lang }),
				...(out.streamedSignals === true ? { streamedSignals: true } : null),
				...(out.bindingConstants === undefined ? null : { bindingConstants: out.bindingConstants }),
				renderer,
				...(out.universalRuntime === undefined ? null : { universalRuntime: out.universalRuntime }),
				...(clientReference === null ? null : { clientReference }),
				...(voidComponentAst === null
					? null
					: {
							voidComponentExports: findVoidComponentExports(voidComponentAst, filename),
						}),
				...(out.compilerMemoExports === undefined
					? null
					: { compilerMemoExports: out.compilerMemoExports }),
				...(out.compilerMemoRenderedProps === undefined
					? null
					: { compilerMemoRenderedProps: out.compilerMemoRenderedProps }),
				...(out.liteComponentExports === undefined
					? null
					: { liteComponentExports: out.liteComponentExports }),
				...(out.strongLiteComponentExports === undefined
					? null
					: { strongLiteComponentExports: out.strongLiteComponentExports }),
				...(out.anchorlessComponentExports === undefined
					? null
					: { anchorlessComponentExports: out.anchorlessComponentExports }),
				...(cssModuleConstantImports === undefined ? null : { cssModuleConstantImports }),
				...(independentWidgets === undefined ? null : { independentWidgets }),
				descriptorChildrenExports:
					preparedDescriptorChildrenExports === null
						? findDescriptorChildrenExports(code, filename)
						: [...preparedDescriptorChildrenExports],
				...finishMetadata(collected),
			};
		};
		if (fullCompile) return compileModule();
		if (clientOnlyImports.length > 0) {
			assertNoLiveClientOnlyImports(code, filename, clientOnlyImports);
		}
		if (file.endsWith('.tsx')) {
			// Either not Octane-eligible, or an unmarked project module in a
			// requireDirective build — the host toolchain's JSX pipeline owns it.
			if (this.requireDirective && !pragmaOwned && this._isProjectOwnedSource(file)) {
				this._warnUnmarkedOctaneImport(code, filename);
			}
			return passThrough();
		}

		if (plainHelperSource) {
			if (!this._mayHookSlot(code, file, collected)) {
				// Same conflict diagnostic as the full-compile gate: an ownership
				// pragma inside an excluded path must not fail silent.
				if (
					this.requireDirective &&
					!OCTANE_NO_SLOT.test(code) &&
					this.exclude.some((path) => file.includes(path))
				) {
					this._warnExcludedPragmaConflict(file, filename, pragmaOwned);
				}
				return passThrough();
			}
			// Hook slotting is an Octane-ownership rewrite, so the ownership
			// gate applies to it exactly as to full compilation: an unmarked
			// project module stays with the host pipeline (with the forgotten-
			// pragma diagnostic), a pragma-marked one gets its hook slots.
			if (this.requireDirective && !pragmaOwned && this._isProjectOwnedSource(file)) {
				this._warnUnmarkedOctaneImport(code, filename);
				return passThrough();
			}
			const manualSlots = this._hasManualHookSlots(file, collected);
			// The application's own modules are Octane's, as its `.tsx` are, so they
			// slot custom-hook calls without importing Octane: a hook composed only
			// of other hooks keeps one instance per call. A package, installed or
			// nested in the root, still needs the import or pragma, since its plain
			// modules may implement hooks with authored slots, as Octane's runtime does.
			// A leading pragma decides for itself: one naming `react` hands the
			// module to that toolchain.
			const pragma = findLeadingJsxImportSourcePragma(code);
			const owned =
				pragma === null
					? this._isApplicationSource(file, collected)
					: this.pragmaOwnedModules.has(pragma);
			if (!importsHookRuntime(code) && !manualSlots && !owned) return passThrough();
			if (output === 'ts' && !manualSlots) {
				// The cheap ownership regex also matches documentation examples. A
				// full compile needs a real import (or an explicit ownership pragma).
				const requests =
					lexStaticImportRequests(code, filename) ??
					findStaticRuntimeImportRequests(code, filename);
				if (
					pragmaOwned ||
					this._pragmaClaimsOwnership(code) ||
					requests.some(
						(request) =>
							request === 'octane' ||
							request === 'octane/server' ||
							request === 'octane/signals' ||
							request === 'octane/signals/client' ||
							request === 'octane/signals/server',
					)
				) {
					return compileModule();
				}
			}
			const inlinePlainMemo =
				inlineHookMemo &&
				environment === 'client' &&
				hmr === false &&
				dev === false &&
				profile === false &&
				renderer.target === 'dom' &&
				universalRuntime === undefined;
			// Manual modules still need observed tuple capabilities. slotHooks keeps
			// their authored slots and dependencies while selecting getter helpers.
			const profileFilename = profile ? this._profileModuleId(file, collected) : undefined;
			const specializeVoidRoot =
				!manualSlots &&
				environment === 'client' &&
				hmr === false &&
				dev === false &&
				profile === false;
			const out = slotHooks(code, filename, {
				environment,
				hmr: !!hmr,
				dev,
				profile,
				profileFilename,
				inlineHookMemo: inlinePlainMemo,
				...(manualSlots ? { manualSlots: true } : owned ? { owned: true } : null),
				...(strong ? { strong: true } : null),
				...strongImportFacts(),
				renderer,
				...(specializeVoidRoot
					? {
							isVoidComponentImport: options.isVoidComponentImport,
						}
					: {}),
			});
			if (out === null) return passThrough();
			// Strong plain modules report nonfatal hints like compiled modules do.
			this._forwardCompileDiagnostics(out.diagnostics);
			const slotted = targetRuntimeRequests(out.code, 'slots', out.streamedSignals) ?? {
				code: out.code,
				map: out.map,
				kind: 'slots',
				...(out.streamedSignals === true ? { streamedSignals: true } : null),
				...finishMetadata(collected),
			};
			return out.diagnostics === undefined ? slotted : { ...slotted, diagnostics: out.diagnostics };
		}

		return passThrough();
	}
}

/** What the browser's copy of an authored file leaves out, by the file's kind. */
function serverRanges(source, filename) {
	const data = dataServerRanges(source, filename);
	if (data !== null) return data;
	return /\.(?:tsrx|tsx)$/.test(filename) ? serverBlockRanges(source, filename) : [];
}

/**
 * Blanks what only the server runs in the authored text that a source map for
 * the browser carries. `transform` does this to its own maps. A host calls it
 * on a map that also covers an earlier tool, which brings that tool's input back.
 *
 * @param {import('./server-source.js').AuthoredSourceMap | null | undefined} map
 * @returns {boolean} whether any text changed
 */
export function blankServerSourceInMap(map) {
	return blankServerSource(map, serverRanges);
}

export function createOctaneCompiler(options = {}) {
	return new OctaneBundlerCompiler(options);
}

/** Backwards-compatible convenience for callers that only need package names. */
/** The compiler an editor keeps for each project, by its root. */
const editorCompilers = new Map();

/**
 * The options that give `compileToVolarMappings` the checks a build makes under
 * `compiler.strongImports`, for an editor, which has no bundler to pass them.
 * The nearest `octane.config.ts` decides, and is read again for every file.
 *
 * @param {string} source
 * @param {string} file
 */
export function editorCompileOptions(source, file) {
	let root = nodePath.dirname(file);
	while (!nodeFs.existsSync(nodePath.join(root, 'octane.config.ts'))) {
		const parent = nodePath.dirname(root);
		if (parent === root) return {};
		root = parent;
	}
	const settings = readCompilerSettings(nodePath.join(root, 'octane.config.ts'));
	if (settings.strongImports !== true) return {};
	const applied = settings.strong === true;
	let compiler = editorCompilers.get(root);
	if (compiler?.defaults.strong !== applied) {
		compiler = createOctaneCompiler({ root, strong: applied, strongImports: true });
		editorCompilers.set(root, compiler);
	}
	// `compileToVolarMappings` reads the module's own directive.
	const { strong } = compiler.strongModuleStatus('', file);
	if (!strong && !source.includes('use strong')) return {};
	const resolveImport = tsconfigPaths(nodePath.join(root, 'tsconfig.json'));
	return {
		strong,
		importedCall: compiler.importedCallCheck(file, undefined, resolveImport) ?? undefined,
		builtinHookImports: compiler.builtinHookImports(source, file, undefined, resolveImport),
	};
}

export function discoverOctaneSourceDependencies(projectRoot) {
	return createOctaneCompiler({ root: projectRoot }).discoverSourceDependencies().packages;
}
