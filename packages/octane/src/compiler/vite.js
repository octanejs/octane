/**
 * Vite adapter for the bundler-neutral Octane compiler integration.
 *
 * Per-module target is chosen from Vite's SSR signal: a module compiled for the
 * server environment uses SSR codegen, while every other module uses the client
 * DOM runtime. Source eligibility, manifests, canonical IDs, dependency
 * discovery, and transforms live in ./bundler.js so other integrations share
 * exactly the same behavior.
 */
// Namespace (not named) imports of node builtins: the pure `compile` entry
// re-exported next to this module must stay importable from BROWSER dev
// servers (the website playground compiles in-page), where bundler-less
// module graphs evaluate this file against an externalized `node:*` shim.
// Named imports trip the shim at evaluation; namespace member access only
// throws if a Node-only code path actually runs.
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodeModule from 'node:module';
import * as nodePath from 'node:path';
import * as nodeUrl from 'node:url';
import { parseModule } from '@tsrx/core';
import { DATA_WORKER_PATH } from '../data/worker-path.js';
import { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../worker-path.js';
import { DATA_CLIENT_MODULE, dataClientModule, dataClientWorker } from './data-client.js';
import {
	CLIENT_REFERENCE_MANIFEST_FILENAME,
	INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
	DATA_MANIFEST_MODULE,
	blankServerSourceInMap,
	cleanModuleId,
	createClientReferenceManifest,
	createDataProgram,
	createOctaneCompiler,
	createServerImportTypes,
	discoverOctaneSourceDependencies,
	findComponentContracts,
	findDescriptorChildrenImports,
	findNamedReexports,
	findVoidComponentImports,
	formatDataDiagnostic,
	moduleBlockRequest,
	packageReachesCommonJs,
	reexportedContract,
	resolveRendererForFile,
	ROUTE_FILES_DEFAULTS,
	writeRouteTree,
} from './bundler.js';
import {
	isPlainCssModuleId,
	readCssModuleExports,
	validateCssModuleConstants,
} from './css-module-imports.js';
import { walkWithEnclosingFunctions } from './descriptor-lowering.js';
import { hydrateBoundaryPathFromId } from './hydrate-boundaries.js';
import { PROFILE_DEFINE, foldProfileGuards } from './profile-guards.js';

export { discoverOctaneSourceDependencies };
const VOID_EXPORTS_META = 'octane:void-component-exports';
const COMPILER_MEMO_EXPORTS_META = 'octane:compiler-memo-exports';
const DESCRIPTOR_CHILDREN_EXPORTS_META = 'octane:descriptor-children-exports';
const CLIENT_REFERENCE_META = 'octane:client-reference';
const INDEPENDENT_WIDGETS_META = 'octane:independent-widgets';
const DATA_MANIFEST_ID = '\0octane:data-manifest';
const DATA_CLIENT_ID = '\0octane:data-client';
const DATA_CLIENT_WORKER_ID = '\0octane:data-client-worker';
/**
 * With `sharedWorkerHost: 'dataWorker'`, the data worker's entry: it serves the
 * app's `module sharedWorker` blocks, from `DATA_WORKER_SHARED`, before it runs
 * the app's data worker module, so the tabs' ports are claimed before the data
 * owner hears them.
 */
const DATA_WORKER_ID = '\0octane:data-worker';
const DATA_WORKER_SHARED = 'octane:data-worker-shared';
/**
 * On the dev server, the name of the shared blocks' code, which changes with
 * each edit that reaches it: the data worker serves the tabs of the name it
 * started with.
 */
const SHARED_WORKER_BUILD = 'octane:shared-worker-build';
/**
 * The host of each worker block kind, by the block request naming its code:
 * its module, and in a build its map from each block's key to its chunk, which
 * the host's chunk writes as it renders. A build names a host by its content,
 * so it can be cached as immutable; the dev server serves it at `path`. Its
 * page calls `setHost` with where it is served, and `restart` when the dev
 * server sends `event`, as a block's code changed.
 */
const WORKER_HOSTS = {
	'worker-chunk': {
		kind: 'worker',
		id: '\0octane:worker-host',
		blocks: 'octane:worker-blocks',
		fileNames: '_octane/worker-[hash].js',
		path: WORKER_HOST_PATH,
		serve: 'serveWorkerCalls',
		setHost: '__setWorkerHost',
		restart: '__restartWorker',
		event: 'octane:worker-change',
	},
	'shared-worker-chunk': {
		kind: 'sharedWorker',
		id: '\0octane:shared-worker-host',
		blocks: 'octane:shared-worker-blocks',
		fileNames: '_octane/shared-worker-[hash].js',
		path: SHARED_WORKER_HOST_PATH,
		serve: 'serveSharedWorkerCalls',
		setHost: '__setSharedWorkerHost',
		restart: '__restartSharedWorker',
		event: 'octane:shared-worker-change',
	},
};
const workerHostById = (id) =>
	Object.values(WORKER_HOSTS).find((host) => host.id === id || host.blocks === id);
/** A host's code: a build's imports each block from its map, the dev server's by URL. */
const workerHostSource = (host, build) =>
	`import { ${host.serve} } from 'octane/internal/worker-rpc';\n` +
	(build
		? `import blocks from '${host.blocks}';\n${host.serve}(self, (key) => blocks[key]());\n`
		: `${host.serve}(self);\n`);
const DESCRIPTOR_PREFLIGHT_AUTHORITY = Symbol('octane.descriptor-preflight');
const NODE_MODULES_PATH = /(?:^|[\\/])node_modules(?:[\\/]|$)/;

function realRoot(path) {
	try {
		return nodeFs.realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * @param {{ getModuleInfo(id: string): { meta?: Record<string, unknown> } | null }} context
 * @param {Record<string, { type: string, fileName?: string, modules?: Record<string, unknown> }>} bundle
 */
function clientReferenceManifest(context, bundle) {
	const entries = [];
	for (const output of Object.values(bundle)) {
		if (output.type !== 'chunk' || output.fileName === undefined || output.modules === undefined) {
			continue;
		}
		for (const moduleId of Object.keys(output.modules)) {
			const reference = context.getModuleInfo(moduleId)?.meta?.[CLIENT_REFERENCE_META];
			if (reference !== undefined) entries.push({ reference, chunks: [output.fileName] });
		}
	}
	return createClientReferenceManifest(entries);
}

function independentWidgetManifest(context, bundle, clientBuildId) {
	if (
		clientBuildId !== undefined &&
		(typeof clientBuildId !== 'string' || clientBuildId.length === 0)
	) {
		throw new Error('Octane client build identity must be a non-empty string.');
	}
	const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
	const chunksByFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
	const collectStyles = (chunk, seen = new Set()) => {
		if (seen.has(chunk.fileName)) return [];
		seen.add(chunk.fileName);
		const styles = [...(chunk.viteMetadata?.importedCss ?? [])];
		for (const imported of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
			const dependency = chunksByFile.get(imported);
			if (dependency !== undefined) styles.push(...collectStyles(dependency, seen));
		}
		return styles;
	};
	const widgets = {};
	const shared = new Set();
	for (const sourceChunk of chunks) {
		for (const sourceModuleId of Object.keys(sourceChunk.modules ?? {})) {
			const templates = context.getModuleInfo(sourceModuleId)?.meta?.[INDEPENDENT_WIDGETS_META];
			if (!Array.isArray(templates)) continue;
			for (const template of templates) {
				const part = hydrateBoundaryPathFromId(template.request);
				const isPart = (moduleId) =>
					cleanModuleId(moduleId) === cleanModuleId(sourceModuleId) &&
					hydrateBoundaryPathFromId(moduleId) === part;
				const entry = chunks.find((chunk) => Object.keys(chunk.modules ?? {}).some(isPart));
				if (entry === undefined) {
					throw new Error(
						`Octane independent Hydrate ${JSON.stringify(template.boundaryId)} has no emitted activation chunk.`,
					);
				}
				// Server HTML starts the part by its export, which only a chunk of its own keeps.
				const owner = entry.facadeModuleId;
				if (owner === null || (owner !== undefined && !isPart(owner)))
					shared.add(`${cleanModuleId(sourceModuleId)}?octane-hydrate=${part}`);
				widgets[template.boundaryId] = {
					version: 1,
					boundaryId: template.boundaryId,
					moduleId: entry.fileName,
					exportName: template.exportName,
					captureSchema: template.captureSchema,
					hookSeed: template.hookSeed,
					idSeed: template.idSeed,
					signalSites: template.signalSites,
					styles: [...new Set(collectStyles(entry))].sort(),
					parentDependencies: false,
				};
			}
		}
	}
	if (shared.size > 0) {
		context.warn(
			`Independent <Hydrate> parts share a chunk with other code: ${[...shared].join(', ')}. ` +
				"If a server renders them, they won't react in the browser. To prevent that, keep code splitting on and leave such ids out of your chunk groups: `codeSplitting: { includeDependenciesRecursively: false, groups: [{ test: (id) => !id.includes('octane-hydrate=') && …, … }] }`. " +
				'An app that only renders in the browser can ignore this.',
		);
	}
	const records = Object.fromEntries(
		Object.entries(widgets).sort(([left], [right]) => left.localeCompare(right)),
	);
	const buildId =
		clientBuildId ??
		nodeCrypto
			.createHash('sha256')
			.update(
				JSON.stringify(
					chunks
						.map((chunk) => [chunk.fileName, chunk.code])
						.sort(([a], [b]) => a.localeCompare(b)),
				),
			)
			.digest('base64url')
			.slice(0, 16);
	return { version: 1, buildId, widgets: records };
}

function voidImportKey(request, imported) {
	return `${request}\0${imported}`;
}

// A relative request never starts with these prefixes, so the keys cannot collide.
function liteImportKey(request, imported) {
	return `lite\0${request}\0${imported}`;
}

function strongLiteImportKey(request, imported) {
	return `strong\0${request}\0${imported}`;
}

function anchorlessImportKey(request, imported) {
	return `anchorless\0${request}\0${imported}`;
}

function compiledCodeFingerprint(code) {
	return nodeCrypto.createHash('sha256').update(code).digest('base64url');
}

// AST fields that only record how a program was printed: positions and
// comments. A literal's `raw` spelling is printing too (a template element's
// raw text is not, because a tag can read it). Every other field is part of the
// program itself.
const PRINT_ONLY_AST_KEYS = new Set(['start', 'end', 'loc', 'range', 'comments', 'hashbang']);

// A fingerprint of the program that code parses to, independent of how it is
// printed. Vite's TypeScript transform reprints every `.ts` and `.tsx` module
// after this plugin's pre-order transform, so a `.tsx` component's final code
// never matches its compiled code byte for byte. A void-export proof must
// survive that reprint, and still fail closed when a later transform changes
// the program. Returns null when the code cannot be parsed or serialized here,
// so an importer falls back to the generic paths instead of failing its build.
function structuralCodeFingerprint(context, code) {
	if (typeof context?.parse !== 'function') return null;
	try {
		const json = JSON.stringify(context.parse(code), function (key, value) {
			if (PRINT_ONLY_AST_KEYS.has(key) || (key === 'raw' && this.type === 'Literal'))
				return undefined;
			return typeof value === 'bigint' ? `${value}n` : value;
		});
		return nodeCrypto.createHash('sha256').update(json).digest('base64url');
	} catch {
		return null;
	}
}

const NO_PREFLIGHT_FACTS = Object.freeze([]);

// Parser string values can be V8 slices of the whole authored source. Copy the
// small fact lists a preflight cache entry keeps so it never retains the source.
function retainedPreflightFacts(facts) {
	if (facts.length === 0) return NO_PREFLIGHT_FACTS;
	const copy = structuredClone(facts);
	for (const fact of copy) Object.freeze(fact);
	return Object.freeze(copy);
}

function createCssModuleProofState() {
	return { modules: new Map(), inFlight: new Set(), consumed: new Map() };
}

async function loadCssModuleProof(context, id, environment, provider, state) {
	// A virtual CSS provider may itself pass through Octane and import its
	// caller. Never await the same proof promise through that in-flight graph.
	// A concurrent first importer can conservatively miss this optimization;
	// completed module proofs remain reusable for the rest of the build.
	if (state.inFlight.has(id)) return null;
	let proof = state.modules.get(id);
	if (proof === undefined) {
		state.inFlight.add(id);
		proof = (async () => {
			let loaded;
			try {
				// Only the module itself is needed. Walking its imports here would
				// make a CSS provider's virtual graph capable of deadlocking an
				// importer that is still in its pre-transform hook.
				loaded = await context.load({ id, resolveDependencies: false });
			} catch {
				return null;
			}
			const moduleInfo = context.getModuleInfo(id) ?? loaded;
			if (moduleInfo?.id !== id || typeof moduleInfo.code !== 'string') return null;
			const code = moduleInfo.code;
			const exports = readCssModuleExports(code);
			const supplied =
				provider === undefined
					? null
					: validateCssModuleConstants(
							provider(Object.freeze({ id, code, meta: moduleInfo.meta ?? {}, environment })),
							exports,
							id,
						);
			// Vite's normal CSS-module output has immutable named const strings,
			// but its default object is mutable. Only the explicit host contract
			// can make a default-map member a constant.
			const named = isPlainCssModuleId(id) && exports?.pure ? new Map(exports.named) : new Map();
			for (const [name, value] of supplied?.named ?? []) named.set(name, value);
			const defaultMap = supplied?.default ?? new Map();
			if (named.size === 0 && defaultMap.size === 0) return null;
			return { id, fingerprint: compiledCodeFingerprint(code), named, default: defaultMap };
		})().finally(() => state.inFlight.delete(id));
		state.modules.set(id, proof);
	}
	return proof;
}

async function loadCssModuleImports(context, requests, importer, environment, provider, state) {
	if (
		requests.length === 0 ||
		typeof context.resolve !== 'function' ||
		typeof context.load !== 'function' ||
		typeof context.getModuleInfo !== 'function'
	) {
		return null;
	}
	const imports = new Map();
	const resolvedImports = await Promise.all(
		requests.map(async (request) => {
			let resolved;
			try {
				resolved = await context.resolve(request, importer, { skipSelf: true });
			} catch {
				return;
			}
			if (
				resolved == null ||
				resolved.external ||
				typeof resolved.id !== 'string' ||
				cleanModuleId(resolved.id) === cleanModuleId(importer)
			) {
				return;
			}
			const proof = await loadCssModuleProof(context, resolved.id, environment, provider, state);
			return proof === null ? undefined : [request, proof];
		}),
	);
	for (const entry of resolvedImports) {
		if (entry !== undefined) imports.set(entry[0], entry[1]);
	}
	if (imports.size === 0) return null;
	return {
		requests: [...imports.keys()],
		resolve(request, imported, property) {
			const proof = imports.get(request);
			if (proof === undefined) return undefined;
			if (property === null) return proof.named.get(imported);
			if (imported === '*') return proof.named.get(property);
			if (imported === 'default') return proof.default.get(property);
			return undefined;
		},
		consume(requests) {
			for (const request of requests ?? []) {
				const proof = imports.get(request);
				if (proof === undefined || state.consumed.has(proof.id)) continue;
				const moduleInfo = context.getModuleInfo(proof.id);
				if (
					moduleInfo == null ||
					typeof moduleInfo.code !== 'string' ||
					compiledCodeFingerprint(moduleInfo.code) !== proof.fingerprint
				) {
					throw new Error(`CSS-module constant proof changed for ${JSON.stringify(proof.id)}.`);
				}
				state.consumed.set(proof.id, proof.fingerprint);
			}
		},
	};
}

function verifyCssModuleProofs(context, state) {
	for (const [id, fingerprint] of state.consumed) {
		const moduleInfo = context.getModuleInfo?.(id);
		if (
			moduleInfo == null ||
			typeof moduleInfo.code !== 'string' ||
			compiledCodeFingerprint(moduleInfo.code) !== fingerprint
		) {
			throw new Error(`CSS-module constant proof changed for ${JSON.stringify(id)}.`);
		}
	}
}

function createProofWaitGraph() {
	// `structures` caches a loaded module's structural fingerprint by its byte
	// fingerprint, so a component imported from many modules is parsed once.
	// `reexports` caches a loaded module's exact named re-exports the same way.
	return { waits: new Map(), cut: new Set(), structures: new Map(), reexports: new Map() };
}

// Whether a void-export proof still describes the module's final code: the
// exact compiled bytes, or the same program after a reprint.
function voidExportsProofHolds(context, proofWaits, metadata, code) {
	if (typeof code !== 'string') return false;
	const fingerprint = compiledCodeFingerprint(code);
	if (metadata.fingerprint === fingerprint) return true;
	if (typeof metadata.structure !== 'string') return false;
	let structure = proofWaits.structures.get(fingerprint);
	if (structure === undefined) {
		structure = structuralCodeFingerprint(context, code);
		proofWaits.structures.set(fingerprint, structure);
	}
	return structure === metadata.structure;
}

function proofWaitKey(importer, id) {
	return `${importer}\0${id}`;
}

// The pending waits from `from` that reach `to`, as wait keys, or null.
function proofWaitPath(graph, from, to, visited = new Set()) {
	if (from === to) return [];
	if (visited.has(from)) return null;
	visited.add(from);
	for (const target of graph.waits.get(from)?.keys() ?? []) {
		const path = proofWaitPath(graph, target, to, visited);
		if (path !== null) {
			path.push(proofWaitKey(from, target));
			return path;
		}
	}
	return null;
}

// `this.load()` settles only after the loaded module's transforms finish, so a
// proof load from A to B while B's transform proves A is a deadlock: each
// transform awaits the other. Record every pending proof load as a wait-for
// edge, and refuse the one that would close a cycle. A cut wait resolves to
// null and its import keeps ordinary component dispatch.
//
// Every edge on the closed cycle is cut, including waits already pending, so a
// ring of components compiles the same way whichever member the build reaches
// first. Overlapping cycles can still keep a proof on a chord, depending on
// which cycle closes first; a completed proof is sound either way. An import
// outside every cycle never closes one, so it always keeps its proof.
async function loadProofModule(context, graph, importer, id) {
	const key = proofWaitKey(importer, id);
	if (graph.cut.has(key)) return null;
	const cycle = proofWaitPath(graph, id, importer);
	if (cycle !== null) {
		graph.cut.add(key);
		for (const wait of cycle) graph.cut.add(wait);
		return null;
	}
	let targets = graph.waits.get(importer);
	if (targets === undefined) graph.waits.set(importer, (targets = new Map()));
	targets.set(id, (targets.get(id) ?? 0) + 1);
	try {
		const loaded = await context.load({ id, resolveDependencies: false });
		return graph.cut.has(key) ? null : loaded;
	} finally {
		const count = targets.get(id) - 1;
		if (count > 0) targets.set(id, count);
		else targets.delete(id);
		if (targets.size === 0) graph.waits.delete(importer);
	}
}

async function loadImportMetadata(
	context,
	imports,
	importer,
	metadataKey,
	proofWaits,
	{ failLoud = false, hints = null } = {},
) {
	if (typeof context.resolve !== 'function' || typeof context.load !== 'function') return new Set();
	const proven = new Set();
	const byRequest = new Map();
	for (const candidate of imports) {
		const candidates = byRequest.get(candidate.request) ?? [];
		candidates.push(candidate);
		byRequest.set(candidate.request, candidates);
	}
	await Promise.all(
		[...byRequest].map(async ([request, candidates]) => {
			let resolved;
			try {
				resolved = await context.resolve(request, importer, { skipSelf: true });
			} catch (error) {
				if (failLoud)
					throw new Error(
						`Failed to resolve descriptor-children metadata for ${request} from ${importer}`,
						{
							cause: error,
						},
					);
				return;
			}
			if (
				resolved == null ||
				resolved.external === true ||
				resolved.external === 'absolute' ||
				cleanModuleId(resolved.id) === cleanModuleId(importer)
			) {
				return;
			}
			let loadedModuleInfo;
			try {
				// Avoid recursively walking the dependency graph merely to classify one
				// imported JSX binding. A pre-transform snapshot is handled below by the
				// live-graph and exact-filesystem fallbacks.
				loadedModuleInfo = await loadProofModule(context, proofWaits, importer, resolved.id);
			} catch (error) {
				if (failLoud)
					throw new Error(
						`Failed to load descriptor-children metadata for ${request} from ${importer}`,
						{
							cause: error,
						},
					);
				return;
			}
			if (loadedModuleInfo === null) return;
			// Rollup/Vite may return the pre-transform ModuleInfo snapshot from
			// `this.load()` while publishing transform metadata to the live graph
			// record. Read that record after the awaited load without touching the
			// unsupported `ModuleInfo.code` accessor.
			const moduleInfo = context.getModuleInfo?.(resolved.id) ?? loadedModuleInfo;
			// Hints ride on the same load. An importer reads one only as an
			// optimization the runtime still checks, so it needs no final-code proof.
			// Each carries the props the export renders, which the target's own
			// transform settled before this load returned.
			const hinted = hints === null ? null : moduleInfo?.meta?.[hints.metadataKey];
			if (Array.isArray(hinted?.exports)) {
				const renderedProps = new Map(hinted.renderedProps);
				for (const { imported } of candidates) {
					if (hinted.exports.includes(imported))
						hints.exports.set(voidImportKey(request, imported), renderedProps.get(imported));
				}
			}
			const metadata = moduleInfo?.meta?.[metadataKey];
			if (metadataKey === VOID_EXPORTS_META) {
				// A void proof also follows exact re-exports, such as a plain `.ts`
				// index over `.tsrx` components, to the module that compiled them.
				const direct =
					isExportsMetadata(metadata) &&
					voidExportsProofHolds(context, proofWaits, metadata, loadedModuleInfo?.code)
						? metadata
						: null;
				await Promise.all(
					candidates.map(async (candidate) => {
						const provider = direct?.exports.includes(candidate.imported)
							? { metadata: direct, imported: candidate.imported }
							: await followVoidReexport(
									context,
									proofWaits,
									importer,
									resolved.id,
									loadedModuleInfo?.code,
									candidate.imported,
								);
						if (provider !== null) addVoidProof(proven, candidate, provider);
					}),
				);
				return;
			}
			if (metadata == null) return;
			if (!isExportsMetadata(metadata)) {
				if (failLoud)
					throw new Error(`Invalid descriptor-children metadata for ${request} from ${importer}`);
				return;
			}
			for (const { imported, exported } of candidates) {
				if (!metadata.exports.includes(imported)) continue;
				proven.add(voidImportKey(request, imported));
				if (exported !== undefined) proven.add(`export\0${exported}`);
			}
		}),
	);
	return proven;
}

function isExportsMetadata(metadata) {
	return (
		metadata !== null &&
		typeof metadata === 'object' &&
		Array.isArray(metadata.exports) &&
		metadata.exports.every((value) => typeof value === 'string')
	);
}

// Record an importer candidate's void proof, and the lite lists the provider's
// fingerprinted metadata vouches for, under the importer's own request.
function addVoidProof(proven, { request, imported, exported }, provider) {
	const { metadata, imported: provided } = provider;
	proven.add(voidImportKey(request, imported));
	if (Array.isArray(metadata.lite) && metadata.lite.includes(provided))
		proven.add(liteImportKey(request, imported));
	if (Array.isArray(metadata.strongLite) && metadata.strongLite.includes(provided))
		proven.add(strongLiteImportKey(request, imported));
	if (Array.isArray(metadata.anchorless) && metadata.anchorless.includes(provided))
		proven.add(anchorlessImportKey(request, imported));
	if (exported !== undefined) proven.add(`export\0${exported}`);
}

const NAMED_REEXPORT = /\bexport\s*\{[^}]*\}\s*from\b/;

/**
 * The void proof behind `imported` of the loaded module `id` when its final
 * `code` re-exports it exactly (`export { a as imported } from '...'`), or
 * null. Each hop reads the next module's own fingerprinted metadata, so only a
 * provider whose final code still holds its proof can satisfy the chain. Every
 * hop's load is a wait of `importer`, whose transform is the one blocked, so a
 * cycle through the chain is cut by the same proof-wait graph as a direct one.
 */
async function followVoidReexport(
	context,
	graph,
	importer,
	id,
	code,
	imported,
	visited = new Set(),
) {
	if (typeof code !== 'string' || !NAMED_REEXPORT.test(code)) return null;
	const visit = `${cleanModuleId(id)}\0${imported}`;
	if (visited.has(visit)) return null;
	visited.add(visit);
	const fingerprint = compiledCodeFingerprint(code);
	let reexports = graph.reexports.get(fingerprint);
	if (reexports === undefined)
		graph.reexports.set(fingerprint, (reexports = findNamedReexports(code, id)));
	// A module exports each name once, so at most one re-export matches.
	const candidate = reexports.find((entry) => entry.exported === imported);
	if (candidate === undefined) return null;
	let resolved;
	let loaded;
	try {
		resolved = await context.resolve(candidate.request, id, { skipSelf: true });
		if (
			resolved == null ||
			resolved.external === true ||
			resolved.external === 'absolute' ||
			cleanModuleId(resolved.id) === cleanModuleId(id) ||
			cleanModuleId(resolved.id) === cleanModuleId(importer)
		)
			return null;
		loaded = await loadProofModule(context, graph, importer, resolved.id);
	} catch {
		return null;
	}
	if (loaded === null) return null;
	const metadata = (context.getModuleInfo?.(resolved.id) ?? loaded)?.meta?.[VOID_EXPORTS_META];
	if (
		isExportsMetadata(metadata) &&
		metadata.exports.includes(candidate.imported) &&
		voidExportsProofHolds(context, graph, metadata, loaded?.code)
	) {
		return { metadata, imported: candidate.imported };
	}
	return followVoidReexport(
		context,
		graph,
		importer,
		resolved.id,
		loaded?.code,
		candidate.imported,
		visited,
	);
}

async function loadVoidComponentImports(context, imports, importer, proofWaits, memoExports) {
	return loadImportMetadata(context, imports, importer, VOID_EXPORTS_META, proofWaits, {
		hints: { metadataKey: COMPILER_MEMO_EXPORTS_META, exports: memoExports },
	});
}

async function readDescriptorSourceAnalysis(id, descriptorSourceCache) {
	const sourceId = cleanModuleId(id);
	let analysis = descriptorSourceCache.get(sourceId);
	if (analysis === undefined) {
		analysis = nodeFs.promises
			.readFile(sourceId, 'utf8')
			.then((source) => findComponentContracts(source, id))
			.catch(() => null);
		descriptorSourceCache.set(sourceId, analysis);
	}
	return analysis;
}

async function loadDescriptorGraphMetadata(
	context,
	resolvedId,
	request,
	importer,
	descriptorGraphCache,
	allowGraphLoad,
) {
	const cacheKey = `${allowGraphLoad ? 'load' : 'live'}\0${resolvedId}`;
	let metadataExports = descriptorGraphCache.get(cacheKey);
	if (metadataExports === undefined) {
		metadataExports = (async () => {
			let moduleInfo = context.getModuleInfo?.(resolvedId);
			let metadata = moduleInfo?.meta?.[DESCRIPTOR_CHILDREN_EXPORTS_META];
			if (metadata == null && allowGraphLoad && typeof context.load === 'function') {
				let loadedModuleInfo;
				try {
					loadedModuleInfo = await context.load({ id: resolvedId, resolveDependencies: false });
				} catch (error) {
					throw new Error(
						`Failed to load descriptor-children metadata for ${request} from ${importer}`,
						{ cause: error },
					);
				}
				moduleInfo = context.getModuleInfo?.(resolvedId) ?? loadedModuleInfo;
				metadata = moduleInfo?.meta?.[DESCRIPTOR_CHILDREN_EXPORTS_META];
			}
			if (metadata == null) return [];
			const valid =
				metadata !== null &&
				typeof metadata === 'object' &&
				Array.isArray(metadata.exports) &&
				metadata.exports.every((value) => typeof value === 'string');
			if (!valid) {
				throw new Error(`Invalid descriptor-children metadata for ${request} from ${importer}`);
			}
			return metadata.exports;
		})();
		descriptorGraphCache.set(cacheKey, metadataExports);
	}
	return metadataExports;
}

// The contract of one export (see findComponentContracts), or null.
async function loadComponentContract(
	context,
	resolvedId,
	imported,
	request,
	importer,
	descriptorSourceCache,
	descriptorExportCache,
	descriptorGraphCache,
	allowGraphLoad,
	ancestors = new Set(),
) {
	const cacheKey = `${cleanModuleId(resolvedId)}\0${imported}`;
	if (ancestors.has(cacheKey)) return null;
	let classification = descriptorExportCache.get(cacheKey);
	if (classification === undefined) {
		classification = (async () => {
			const analysis = await readDescriptorSourceAnalysis(resolvedId, descriptorSourceCache);
			if (analysis === null) {
				const exports = await loadDescriptorGraphMetadata(
					context,
					resolvedId,
					request,
					importer,
					descriptorGraphCache,
					allowGraphLoad,
				);
				return exports.includes(imported) ? { descriptorChildren: true } : null;
			}
			const declared = analysis.contracts.get(imported);
			if (declared !== undefined) return declared;

			const nextAncestors = new Set(ancestors);
			nextAncestors.add(cacheKey);
			for (const candidate of analysis.reexports) {
				if (candidate.exported !== imported) continue;
				let resolved;
				try {
					resolved = await context.resolve(candidate.request, resolvedId, { skipSelf: true });
				} catch (error) {
					throw new Error(
						`Failed to resolve descriptor-children metadata for ${candidate.request} from ${resolvedId}`,
						{ cause: error },
					);
				}
				const unread =
					resolved == null ||
					resolved.external === true ||
					resolved.external === 'absolute' ||
					cleanModuleId(resolved.id) === cleanModuleId(resolvedId);
				const target = unread
					? null
					: await loadComponentContract(
							context,
							resolved.id,
							candidate.imported,
							candidate.request,
							resolvedId,
							descriptorSourceCache,
							descriptorExportCache,
							descriptorGraphCache,
							allowGraphLoad,
							nextAncestors,
						);
				const contract = reexportedContract(target, candidate);
				if (contract !== null) return contract;
			}
			return null;
		})();
		// A nested traversal can be null only because one of its ancestors is
		// already active. Cache only root classifications so that a cycle cannot
		// poison a later independent lookup of the same export.
		if (ancestors.size === 0) descriptorExportCache.set(cacheKey, classification);
	}
	return classification;
}

async function loadDescriptorChildrenImports(
	context,
	imports,
	importer,
	descriptorSourceCache,
	descriptorExportCache,
	descriptorGraphCache,
	allowGraphLoad,
) {
	const proven = new Map();
	if (typeof context.resolve !== 'function') return proven;
	const byRequest = new Map();
	for (const candidate of imports) {
		const candidates = byRequest.get(candidate.request) ?? [];
		candidates.push(candidate);
		byRequest.set(candidate.request, candidates);
	}
	await Promise.all(
		[...byRequest].map(async ([request, candidates]) => {
			let resolved;
			try {
				resolved = await context.resolve(request, importer, { skipSelf: true });
			} catch (error) {
				throw new Error(
					`Failed to resolve descriptor-children metadata for ${request} from ${importer}`,
					{ cause: error },
				);
			}
			if (
				resolved == null ||
				resolved.external === true ||
				resolved.external === 'absolute' ||
				cleanModuleId(resolved.id) === cleanModuleId(importer)
			) {
				return;
			}
			await Promise.all(
				candidates.map(async ({ imported, exported }) => {
					const contract = await loadComponentContract(
						context,
						resolved.id,
						imported,
						request,
						importer,
						descriptorSourceCache,
						descriptorExportCache,
						descriptorGraphCache,
						allowGraphLoad,
					);
					if (contract === null) return;
					proven.set(voidImportKey(request, imported), contract);
					if (exported !== undefined && contract.descriptorChildren)
						proven.set(`export\0${exported}`, contract);
				}),
			);
		}),
	);
	return proven;
}

async function loadClientOnlyImports(context, compiler, requests, importer) {
	if (typeof context.resolve !== 'function') return [];
	const classified = [];
	await Promise.all(
		requests.map(async (request) => {
			let resolved;
			try {
				resolved = await context.resolve(request, importer, { skipSelf: true });
			} catch {
				return;
			}
			if (resolved == null || resolved.external === true || resolved.external === 'absolute') {
				return;
			}
			const reference = compiler.clientReferenceForFile(resolved.id);
			if (reference !== null) classified.push({ request, resolvedId: resolved.id, reference });
		}),
	);
	return classified.sort((left, right) =>
		left.request < right.request ? -1 : left.request > right.request ? 1 : 0,
	);
}

// This package's runtime trees, as Vite spells module IDs. Resolved on first
// use: the browser playground evaluates this module without a file URL.
let runtimeRoots = null;
function octaneRuntimeRoots() {
	if (runtimeRoots === null) {
		const packageRoot = realRoot(
			nodePath.resolve(nodeUrl.fileURLToPath(import.meta.url), '../../..'),
		);
		runtimeRoots = ['src', 'dist'].map((tree) =>
			nodePath.join(packageRoot, tree, nodePath.sep).replaceAll('\\', '/'),
		);
	}
	return runtimeRoots;
}

// The last fold of each runtime module. Vitest starts one dev server per
// project in a single process, and each would otherwise parse the same large
// runtime module again. A fold depends only on the source text, so an entry is
// reused only for identical text; there is one entry per runtime module.
const servedProfileFolds = new Map();

// Vite's dev server leaves `define` to the client as runtime globals, so a
// served Octane runtime module would keep every profiling guard as a global
// read on its hot paths and still load profiling.ts and devtools-hook.ts. With
// profiling off, fold those guards the way a production build does. Only
// modules of this package qualify: its side-effect-free contract is what lets
// the fold drop imports that only profiling used.
function foldServedProfileGuards(context, code, id) {
	if (!code.includes(PROFILE_DEFINE) || typeof context.parse !== 'function') return null;
	const file = cleanModuleId(id).replaceAll('\\', '/');
	if (!octaneRuntimeRoots().some((root) => file.startsWith(root))) return null;
	const typescript = /\.[cm]?ts$/.test(file);
	if (!typescript && !/\.[cm]?js$/.test(file)) return null;
	const cached = servedProfileFolds.get(file);
	if (cached?.source === code) return cached.folded;
	let program;
	try {
		program = context.parse(code, { lang: typescript ? 'ts' : 'js', preserveParens: true });
	} catch {
		return null;
	}
	const folded = foldProfileGuards(code, program, false);
	servedProfileFolds.set(file, { source: code, folded });
	return folded;
}

function assertProfilingDefineAvailable(definitions, enabled) {
	if (
		definitions === null ||
		typeof definitions !== 'object' ||
		!Object.prototype.hasOwnProperty.call(definitions, PROFILE_DEFINE)
	) {
		return;
	}
	const value = definitions[PROFILE_DEFINE];
	if (value !== enabled && value !== JSON.stringify(enabled)) {
		throw new TypeError(
			`octane/compiler/vite: ${PROFILE_DEFINE} is reserved by Octane and conflicts with \`profile: ${enabled}\`. Remove the custom Vite define and configure profiling through octane().`,
		);
	}
}

/** Add `file` and every chunk it imports, statically or dynamically, to `files`. */
function addChunks(bundle, file, files) {
	const chunk = bundle[file];
	if (chunk?.type !== 'chunk' || files.has(file)) return;
	files.add(file);
	for (const imported of chunk.imports) addChunks(bundle, imported, files);
	for (const imported of chunk.dynamicImports) addChunks(bundle, imported, files);
}

let rolldownImport;

/** The Rolldown that Vite itself bundles with. */
function viteRolldown() {
	rolldownImport ??= import(
		nodeUrl.pathToFileURL(
			nodeModule
				.createRequire(nodeModule.createRequire(import.meta.url).resolve('vite/package.json'))
				.resolve('rolldown'),
		).href
	);
	return rolldownImport;
}

/**
 * A worker host's chunk as it renders: its map of blocks, an import of `id`
 * that nothing resolves until every block is built, becomes an `import()` of
 * each block's chunk. The chunk then runs as it is, and its name's hash covers
 * every block's chunk, and so the code `bundleWorker` later puts in it. The data
 * worker's import also names `build`, which names those blocks.
 */
async function renderWorkerHost(context, code, chunk, id, blocks, build = '') {
	const { RolldownMagicString } = await viteRolldown();
	const source = new RolldownMagicString(code);
	const dir = nodePath.posix.dirname(chunk.fileName);
	// In key order, since blocks are found in the order their modules load.
	const entries = [...blocks]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([key, ref]) => {
			const file = nodePath.posix.relative(dir, context.getFileName(ref));
			return `${JSON.stringify(key)}: () => import(${JSON.stringify(file.startsWith('.') ? file : `./${file}`)})`;
		});
	for (const node of context.parse(code).body) {
		if (node.type !== 'ImportDeclaration' || node.source.value !== id) continue;
		const values = node.specifiers.map(
			(specifier) =>
				`${specifier.local.name} = ${specifier.type === 'ImportDefaultSpecifier' ? `{ ${entries.join(', ')} }` : JSON.stringify(build)}`,
		);
		source.overwrite(node.start, node.end, `const ${values.join(', ')};`);
	}
	const map = source.generateMap({ hires: 'boundary', source: chunk.fileName }).toString();
	return { code: source.toString(), map };
}

/**
 * Bundle a build's worker, the `module worker` host or the data worker, into
 * its one `file`, as the Rspack plugin's child compiler does, so the worker
 * fetches one file rather than a chain of chunks. Rolldown keeps each dynamic
 * import, such as a host's block, lazy in that file: its code runs, or throws,
 * on the block's first call. The page's graph names every block only once it
 * is built, too late to emit them into the host's chunk, so this bundles the
 * output, which every plugin has processed, then drops the chunks only the
 * worker loaded.
 */
async function bundleWorker(context, outputOptions, bundle, file, blocks, workerFiles) {
	const { build, esbuild } = context.environment.config;
	// Minify as this output was minified, so the file keeps the names its chunks
	// kept: a worker error reaches the page by its class's name, and `keepNames`
	// names back a function or class that bundling renames because another chunk
	// uses its name. An output nothing minified is left whole, with every name.
	let minify = false;
	let keepNames = true;
	if (typeof outputOptions.minify === 'object' && outputOptions.minify !== null) {
		const { compress, mangle } = outputOptions.minify;
		const kept = mangle?.keepNames;
		// Its chunks kept names unless Rolldown mangled every one, top-level
		// names too, with none reserved or kept.
		keepNames =
			!mangle ||
			mangle.toplevel === false ||
			mangle.reserved?.length > 0 ||
			kept === true ||
			Boolean(kept?.function || kept?.class);
		minify = {
			// The target is the build's, from `transform` below. Rolldown writes
			// this one in a form it doesn't read back, such as `esnext` as `es9999`.
			compress: compress ? { ...compress, target: undefined } : false,
			mangle: mangle ?? false,
		};
	} else if (build.minify === 'terser') {
		// Terser minified each chunk on its own, with these options.
		const { keep_fnames, keep_classnames, mangle } = build.terserOptions ?? {};
		minify = true;
		keepNames = Boolean(
			keep_fnames ||
			keep_classnames ||
			mangle === false ||
			mangle?.keep_fnames ||
			mangle?.keep_classnames ||
			mangle?.toplevel === false ||
			mangle?.reserved?.length > 0,
		);
	} else if (build.minify === 'esbuild') {
		// So did esbuild, which keeps names by naming each one back itself, so
		// only names it left unminified need it here.
		minify = true;
		keepNames = esbuild?.minifyIdentifiers === false;
	}
	const { rolldown, RolldownMagicString } = await viteRolldown();
	const blockFiles = new Set([...blocks.values()].map((chunk) => context.getFileName(chunk)));
	const bundled = await rolldown({
		input: file,
		// The build's target, which the minifier writes for, as the build's own
		// does: given as its own option, the minifier still writes `??=` for Chrome 80.
		transform: { target: build.rolldownOptions.transform?.target ?? (build.target || undefined) },
		plugins: [
			{
				name: 'octane:worker-host',
				resolveId(source, importer) {
					// Output files import each other by relative path.
					const file =
						importer === undefined
							? source
							: nodePath.posix.join(nodePath.posix.dirname(importer), source);
					return bundle[file]?.type === 'chunk' ? file : { id: source, external: true };
				},
				load(id) {
					return { code: bundle[id].code, map: bundle[id].map };
				},
				// A chunk's code resolves relative URLs, such as its assets' under a
				// relative `base`, against `import.meta.url`: keep that the chunk's own.
				transform(code, id) {
					if (id === file || !code.includes('import.meta')) return null;
					const url = `new URL(${JSON.stringify(nodePath.posix.relative(nodePath.posix.dirname(file), id))}, import.meta.url).href`;
					const source = new RolldownMagicString(code);
					walkWithEnclosingFunctions(this.parse(code), (node) => {
						if (
							node.type === 'MemberExpression' &&
							!node.computed &&
							node.object.type === 'MetaProperty' &&
							node.object.meta.name === 'import' &&
							node.property.name === 'url'
						)
							source.overwrite(node.start, node.end, url);
					});
					// A minified chunk is one line, so its map needs more than one segment per line.
					const map = source.generateMap({ hires: 'boundary', source: id }).toString();
					return { code: source.toString(), map };
				},
			},
		],
	});
	try {
		const { output } = await bundled.generate({
			format: 'es',
			codeSplitting: false,
			minify,
			// As this output, which an output option can set apart from `build.sourcemap`.
			sourcemap: outputOptions.sourcemap,
			keepNames,
		});
		const { code, map } = output[0];
		Object.assign(bundle[file], { code, map, imports: [], dynamicImports: [] });
		// The map file Rolldown wrote describes the chunk before this pass, and
		// Vite rewrites it only when it fills a preload in the file.
		if (map && outputOptions.sourcemap !== 'inline') {
			const source = map.toString();
			const asset = bundle[`${file}.map`];
			if (asset?.type === 'asset') asset.source = source;
			else context.emitFile({ type: 'asset', fileName: `${file}.map`, source });
		}
	} finally {
		await bundled.close();
	}
	// What the page, or another entry, such as the other worker, still loads.
	const kept = new Set();
	for (const chunk of Object.values(bundle)) {
		if (
			chunk.type === 'chunk' &&
			chunk.isEntry &&
			chunk.fileName !== file &&
			!blockFiles.has(chunk.fileName)
		)
			addChunks(bundle, chunk.fileName, kept);
	}
	for (const workerFile of workerFiles) {
		if (workerFile === file || kept.has(workerFile)) continue;
		delete bundle[workerFile];
		delete bundle[`${workerFile}.map`];
	}
}

/** A finished file's text with `map` in place of the map attached to its end. */
function withAttachedMap(text, map) {
	const comment = text.lastIndexOf('\n//# sourceMappingURL=data:');
	if (comment === -1) return text;
	const start = text.indexOf(',', comment) + 1;
	const end = text.indexOf('\n', start);
	const data = Buffer.from(JSON.stringify(map)).toString('base64');
	return text.slice(0, start) + data + (end === -1 ? '' : text.slice(end));
}

/**
 * Blanks server code in the maps of a finished build. The compiler's own maps
 * have none, but Rolldown composes them with those of plugins that ran before,
 * which carry the authored text again.
 */
function blankServerSourceInBundle(bundle, inline) {
	for (const chunk of Object.values(bundle)) {
		if (chunk.type !== 'chunk') continue;
		const { code, map } = chunk;
		if (blankServerSourceInMap(map))
			Object.assign(chunk, inline ? { code: withAttachedMap(code, map), map } : { map });
		// Set by `output.sourcemapFileNames`, else named after the chunk.
		const file = bundle[chunk.sourcemapFileName ?? `${chunk.fileName}.map`];
		if (file?.type !== 'asset') continue;
		const written = JSON.parse(Buffer.from(file.source).toString());
		if (blankServerSourceInMap(written)) file.source = JSON.stringify(written);
	}
}

/** The headers that make a page cross-origin isolated (`crossOriginIsolation`). */
const CROSS_ORIGIN_ISOLATION = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Embedder-Policy': 'require-corp',
};

export function octane(options = {}) {
	if (options.strong !== undefined && typeof options.strong !== 'boolean') {
		throw new TypeError('octane/compiler/vite: `strong` must be a boolean when provided.');
	}
	if (options.data !== undefined && typeof options.data !== 'boolean') {
		throw new TypeError('octane/compiler/vite: `data` must be a boolean when provided.');
	}
	if (
		options.crossOriginIsolation !== undefined &&
		typeof options.crossOriginIsolation !== 'boolean'
	) {
		throw new TypeError(
			'octane/compiler/vite: `crossOriginIsolation` must be a boolean when provided.',
		);
	}
	if (
		options.routes !== undefined &&
		typeof options.routes !== 'boolean' &&
		(options.routes === null || typeof options.routes !== 'object' || Array.isArray(options.routes))
	) {
		throw new TypeError('octane/compiler/vite: `routes` must be a boolean or { dir?, out? }.');
	}
	if (
		options.textTypes !== undefined &&
		(options.textTypes === null ||
			typeof options.textTypes !== 'object' ||
			Array.isArray(options.textTypes) ||
			Object.keys(options.textTypes).some((key) => key !== 'tsconfig') ||
			typeof options.textTypes.tsconfig !== 'string' ||
			options.textTypes.tsconfig.trim() !== options.textTypes.tsconfig ||
			options.textTypes.tsconfig.length === 0)
	) {
		throw new TypeError('octane/compiler/vite: `textTypes` requires { tsconfig: string }.');
	}
	if (
		options.cssModuleConstants !== undefined &&
		typeof options.cssModuleConstants !== 'function'
	) {
		throw new TypeError(
			'octane/compiler/vite: `cssModuleConstants` must be a function when provided.',
		);
	}
	if (options.parallelUse !== undefined) {
		// Removed 2026-07-16: the parallel-use() pipeline is unconditional compiled
		// semantics (docs/suspense-parallel-use-plan.md). Warn instead of throwing
		// so existing configs keep building, but the timing change is not silent.
		console.warn(
			'octane/compiler/vite: the `parallelUse` option was removed — the parallel use() transform is always on and this option is ignored. Delete it from octane().',
		);
	}
	let hmrEnabled = options.hmr;
	let resolvedConfig;
	/** Each environment's chunks a worker loads, whose dynamic imports must not preload through `document`. */
	const workerChunks = new Map();
	const exemptedPreloads = new WeakSet();
	// Vite's preload helper inserts <link> elements, and a worker has no document.
	// Only a build that emits a worker gets the hook, because its presence moves
	// CSS to the end of every preload list.
	const exemptWorkerChunks = (context) => {
		const { environment } = context;
		const preload = (environment?.config ?? resolvedConfig).build.modulePreload;
		if (!preload || exemptedPreloads.has(preload)) return;
		exemptedPreloads.add(preload);
		const resolve = preload.resolveDependencies;
		preload.resolveDependencies = (file, deps, hook) =>
			workerChunks.get(environment)?.has(hook.hostId) ? [] : (resolve?.(file, deps, hook) ?? deps);
	};
	/**
	 * Each environment's worker builds, by host: the host chunk each emitted,
	 * and its blocks' chunks, by the key a page call names a block with, and the
	 * key each chunk's name was given for.
	 */
	const workerBuilds = new Map();
	/**
	 * `x.tsrx?octane-worker-url`: what a call passes to name the file's `module
	 * worker` block, or its `module sharedWorker` block for
	 * `?octane-shared-worker-url`, whose code `request` names. A build's host
	 * holds every block, by key; the dev server's imports each by URL. It also
	 * tells the page where the host is served, which `base` moves. The host sits
	 * beside the page's chunks, so it can be on another origin only where they
	 * are: under a URL `base`, or wherever `renderBuiltUrl` puts them. The dev
	 * server serves `base`'s path alone.
	 */
	const workerUrlModule = (context, file, request) => {
		const host = WORKER_HOSTS[request];
		// The data worker serves the shared blocks too, under `build`, which a
		// build takes from the host's name.
		const dataWorker =
			sharesDataWorker && host.kind === 'sharedWorker'
				? resolvedConfig.command === 'build'
					? dataWorkers.has(context.environment) &&
						`import.meta.ROLLUP_FILE_URL_${dataWorkers.get(context.environment)}`
					: JSON.stringify(resolvedConfig.base + DATA_WORKER_PATH.slice(1))
				: false;
		const setHost = (url, crossOrigin = false) => {
			// A page can't share a worker from another origin, so the shared host never starts that way.
			const setter =
				crossOrigin && host.kind === 'worker' ? '__setCrossOriginWorkerHost' : host.setHost;
			if (!dataWorker)
				return `import { ${setter} } from 'octane/internal/worker-rpc';\n${setter}(${url});\n`;
			const build = resolvedConfig.command === 'build' ? '' : ', build';
			return (
				`import { ${setter} } from 'octane/internal/worker-rpc';\n` +
				(build && `import build from '${SHARED_WORKER_BUILD}';\n`) +
				`${setter}(${url}, ${dataWorker}${build});\n`
			);
		};
		if (resolvedConfig.command === 'build') {
			exemptWorkerChunks(context);
			let builds = workerBuilds.get(context.environment);
			if (builds === undefined) workerBuilds.set(context.environment, (builds = new Map()));
			let worker = builds.get(host);
			if (worker === undefined) {
				// Named by the host's `fileNames`.
				const chunk = context.emitFile({ type: 'chunk', id: host.id, name: host.kind });
				worker = { host: chunk, blocks: new Map(), names: new Map() };
				builds.set(host, worker);
			}
			const key = nodePath.relative(resolvedConfig.root, file).replaceAll('\\', '/');
			// Built as a chunk first, so every plugin processes it, then bundled into
			// the host. Rolldown gives chunks emitted under one name one reference,
			// so the name has the key's hash: `users/rows.tsrx` and
			// `posts/rows.tsrx` would both be `rows.worker`. A key whose hash starts
			// as another's does, which takes a search to find, gets all of its hash.
			const hash = nodeCrypto.createHash('sha256').update(key).digest('hex');
			let name = `${nodePath.basename(file).replace(/\.[^.]+$/, '')}.${host.kind}-${hash.slice(0, 8)}`;
			if ((worker.names.get(name) ?? key) !== key) name += hash.slice(8);
			worker.names.set(name, key);
			const chunk = context.emitFile({
				type: 'chunk',
				id: `${file}?octane-${request}`,
				name,
				preserveSignature: 'strict',
			});
			worker.blocks.set(key, chunk);
			const crossOrigin =
				/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(resolvedConfig.base) ||
				Boolean(resolvedConfig.experimental?.renderBuiltUrl);
			return (
				setHost(`import.meta.ROLLUP_FILE_URL_${worker.host}`, crossOrigin) +
				`export default ${JSON.stringify(key)};\n`
			);
		}
		workerBlocksServed = true;
		// `&import` makes Vite's dev server transform a `.tsrx` request as JavaScript.
		const root = `${resolvedConfig.root}/`;
		const path = file.startsWith(root)
			? file.slice(root.length)
			: `@fs/${file.replaceAll('\\', '/').replace(/^\/+/, '')}`;
		const url = `${resolvedConfig.base}${path}?octane-${request}&import`;
		return (
			setHost(JSON.stringify(resolvedConfig.base + host.path.slice(1))) +
			`import { ${host.restart} } from 'octane/internal/worker-rpc';\n` +
			`export default ${JSON.stringify(url)};\n` +
			`import.meta.hot?.on('${host.event}', ${host.restart});\n`
		);
	};
	/** Whether the dev server has served a worker block's URL. */
	let workerBlocksServed = false;
	/** @type {Map<unknown, Map<string, string | null>>} what the Strong import checks resolved, by environment */
	const strongImportAnswers = new Map();
	/** @type {Map<string, Set<string>>} the served modules whose transform read each file */
	const transformsReading = new Map();
	let tsconfigPaths = false;
	// Whether each installed source package, by root, depends on CommonJS.
	const commonJsSourceRoots = new Map();
	const commonJsSourcePackage = (file) => {
		const rule = compiler._nearestOctanePackageRule(nodePath.dirname(file)).rule;
		if (!rule?.usesOctane) return null;
		let reaches = commonJsSourceRoots.get(rule.root);
		if (reaches === undefined) {
			reaches = packageReachesCommonJs(rule.root);
			commonJsSourceRoots.set(rule.root, reaches);
		}
		return reaches ? rule : null;
	};
	let foldDevProfileGuards = false;
	let specializeProductionRoots = false;
	let specializeCssModuleConstants = false;
	let emitClientReferenceManifest = options.ssr !== true;
	// Profiling is intentionally independent of serve/HMR. `ssr: true` is the
	// adapter's explicit server-only override, where client profiling must stay off.
	//
	// `profile` accepts `true`/`false` (command-independent, unchanged) and the
	// command-aware `'auto'` sentinel — the DEV-only devtools signal the meta
	// plugin maps `devtools: true` to: profiling on in `vite dev`
	// (command === 'serve'), off in `vite build` so production tree-shakes it.
	// Like `hmrEnabled`, the effective value is resolved LAZILY once Vite's
	// command is known (the `config`/`configResolved` hooks), then feeds the
	// compiler, the transform gating, and the reserved define consistently.
	const profileOption = options.profile;
	const resolveProfileEnabled = (command) => {
		if (options.ssr === true) return false;
		if (profileOption === 'auto') return command === 'serve';
		return profileOption === true;
	};
	// Conservative pre-command default: explicit `profile: true` is honored
	// immediately; `'auto'` stays off until the serve command is observed.
	let profileEnabled = resolveProfileEnabled(undefined);
	let projectRoot = nodePath.resolve(process.cwd());
	/** @type {string[]} */
	let sourceDependencies = [];
	// The mixed-toolchain ownership gate: with `requireDirective: true`, a
	// project `.tsrx` is Octane's by extension, and Octane compiles a project
	// `.tsx` (full compile) or plain `.ts`/`.js` (hook slotting) only when it
	// opens with a leading `/** @jsxImportSource octane */` pragma (unmarked
	// modules belong to the host framework's own pipeline — e.g. React's JSX
	// transform). Diagnostics route to Vite's logger once it exists.
	const requireDirective = options.requireDirective === true;
	let logger = null;
	const warn = (message) => (logger ?? console).warn(message);
	const descriptorSourceCache = new Map();
	const descriptorExportCache = new Map();
	const descriptorGraphCache = new Map();
	// Preflight facts depend only on the exact authored source, the query-bearing
	// module ID, the current compiler, the transform environment, and the
	// specialization flags in the key. Several Vite environments can share this
	// plugin instance, so an unchanged module is parsed and classified once per
	// key. Entries keep a source digest and small detached fact lists, never the
	// source or AST. A compiler reset and every watch event clear the cache, so it
	// is bounded by the modules transformed in one watch generation.
	const preflightCache = new Map();
	// Vite can share a plugin instance between client and server environments.
	// CSS naming/virtual providers can differ between them, so never key a proof
	// merely by its path or share a previous build's final-module snapshot.
	const cssModuleProofStates = new Map();
	// Each environment has its own module graph, so its proof loads form their
	// own wait-for graph.
	const proofWaitGraphs = new Map();
	let textTypeProject = null;
	let createTextTypeProject = null;
	let typedTextEnabled = false;
	const textTypeFiles = new Map();
	const releaseTextTypeProject = () => {
		textTypeProject?.dispose();
		textTypeProject = null;
	};
	const resetTextTypes = () => {
		releaseTextTypeProject();
		createTextTypeProject = null;
		typedTextEnabled = false;
		textTypeFiles.clear();
	};
	const textFactsFor = (source, id, environment) => {
		if (!typedTextEnabled || createTextTypeProject === null) return undefined;
		const file = cleanModuleId(id);
		if (!nodePath.isAbsolute(file) || !/\.(?:tsrx|tsx)$/.test(file) || !nodeFs.existsSync(file)) {
			return undefined;
		}
		// Installed source packages may use another tsconfig and need not be in
		// this project's TypeScript graph. Their ordinary syntax path stays intact.
		if (!compiler._isProjectOwnedSource(file)) return undefined;
		const canonical = compiler._canonicalModuleId(file);
		const pragmaOwned = file.endsWith('.tsx') && compiler._pragmaClaimsOwnership(source);
		if (!compiler._passesOwnershipGate(file, canonical, pragmaOwned)) return undefined;
		const renderer = resolveRendererForFile(compiler.renderers, canonical);
		if (
			renderer.target !== 'dom' ||
			(environment === 'server' && renderer.server === 'client-only')
		)
			return undefined;
		textTypeProject ??= createTextTypeProject({
			tsconfig: nodePath.resolve(projectRoot, options.textTypes.tsconfig),
			root: projectRoot,
			renderers: options.renderers,
		});
		const facts = textTypeProject.snapshot(file, source);
		const previous = textTypeFiles.get(canonical);
		if (
			previous !== undefined &&
			(previous.sourceVersion !== facts.sourceVersion ||
				previous.projectVersion !== facts.projectVersion)
		) {
			throw new Error(
				`Octane text types changed during the client/server build for ${JSON.stringify(canonical)}. Restart the build to keep hydration consistent.`,
			);
		}
		textTypeFiles.set(canonical, {
			sourceVersion: facts.sourceVersion,
			projectVersion: facts.projectVersion,
		});
		// Runtime compiler IDs are portable root-relative paths. TypeScript reads
		// the real file; only its filename is translated after checking that exact
		// source against the project. Both targets reuse this one proof generation.
		return { ...facts, filename: canonical };
	};
	const cssModuleProofState = (context, environment) => {
		const key = context.environment ?? environment;
		let state = cssModuleProofStates.get(key);
		if (state === undefined) {
			state = createCssModuleProofState();
			cssModuleProofStates.set(key, state);
		}
		return state;
	};
	const proofWaitGraph = (context, environment) => {
		const key = context.environment ?? environment;
		let graph = proofWaitGraphs.get(key);
		if (graph === undefined) proofWaitGraphs.set(key, (graph = createProofWaitGraph()));
		return graph;
	};
	const strongImportAnswersFor = (context, environment) => {
		const key = context.environment ?? environment;
		let answers = strongImportAnswers.get(key);
		if (answers === undefined) strongImportAnswers.set(key, (answers = new Map()));
		return answers;
	};
	// Rollup's one-shot build graph can safely load an unresolved virtual module
	// to collect its transform metadata. Vite's dev plugin container cannot: a
	// transform awaiting `this.load()` for a virtual dependency can wait on the
	// same in-flight transform graph forever. Dev uses already-published graph
	// metadata and exact filesystem source, then fails closed for a still-unseen
	// virtual module until its own transform publishes metadata.
	let allowDescriptorGraphLoad = true;
	let compiler = createOctaneCompiler({
		_descriptorPreflightAuthority: DESCRIPTOR_PREFLIGHT_AUTHORITY,
		root: projectRoot,
		exclude: options.exclude,
		output: options.output,
		profile: profileEnabled,
		strong: options.strong,
		strongImports: options.strongImports,
		strongDependencies: options.strongDependencies,
		knownAttributeSpreads: options.knownAttributeSpreads,
		domBindingFixedProps: options.domBindingFixedProps,
		opaqueSignalHandles: options.opaqueSignalHandles,
		renderers: options.renderers,
		requireDirective,
		warn,
	});
	// An explicit override of Vite's per-module SSR auto-detection.
	const forceSsr = options.ssr;
	// The octane/data contract check. `data: false` turns it off; otherwise
	// importing the generated manifest turns it on. A module can be transformed
	// before the import is resolved, so the first module that mentions
	// octane/data asks the program, once per watch generation, whether any
	// source imports it. An app that never mentions octane/data never scans.
	const dataClientOption = options.dataClient;
	if (options.dataClient && options.dataWorker)
		throw new Error('octane: pass `dataClient` or `dataWorker`, not both.');
	if (options.dataClient && options.data === false)
		throw new Error(
			'octane: `dataClient` needs the generated `octane/data/manifest`; drop `data: false`.',
		);
	if (options.sharedWorkerHost !== undefined && options.sharedWorkerHost !== 'dataWorker')
		throw new TypeError(
			"octane/compiler/vite: `sharedWorkerHost` must be 'dataWorker' when provided.",
		);
	/** Whether the data worker also serves the app's `module sharedWorker` blocks. */
	const sharesDataWorker = options.sharedWorkerHost === 'dataWorker';
	if (sharesDataWorker && !options.dataWorker && !options.dataClient)
		throw new Error("octane: `sharedWorkerHost: 'dataWorker'` needs `dataWorker` or `dataClient`.");
	/** The name of the dev server's shared blocks, which each edit that reaches one changes. */
	let sharedWorkerBuild = `dev-${nodeCrypto.randomUUID()}`;
	/** The data worker's entry: the app's own module, or the one generated from its data client. */
	const dataWorkerEntry = () =>
		options.dataWorker
			? nodePath.resolve(projectRoot, options.dataWorker)
			: options.dataClient
				? DATA_CLIENT_WORKER_ID
				: null;
	const dataClientFile = () =>
		nodePath.resolve(projectRoot, options.dataClient).replaceAll('\\', '/');
	/** Each environment's emitted data worker chunk. */
	const dataWorkers = new Map();
	/**
	 * What `octane/data/manifest` adds to tell the page where the data worker is
	 * served, which `base` moves. At the site root `sharedOwner` already starts it there.
	 */
	const setDataWorker = (context) => {
		if (resolvedConfig.base === '/') return '';
		let url;
		if (resolvedConfig.command === 'build') {
			const worker = dataWorkers.get(context.environment);
			if (worker === undefined) return '';
			url = `import.meta.ROLLUP_FILE_URL_${worker}`;
		} else if (dataWorkerEntry() !== null) {
			url = JSON.stringify(resolvedConfig.base + DATA_WORKER_PATH.slice(1));
		} else return '';
		return (
			"import { __setDataWorker } from 'octane/internal/data-client';\n" +
			`__setDataWorker(${url});\n`
		);
	};
	let dataProgram = options.data === false ? null : createDataProgram(projectRoot);
	const routeFiles = options.routes === true ? {} : options.routes || null;
	/** @type {ReturnType<typeof createServerImportTypes> | null} */
	let serverImportTypes = null;
	let manifestResolved = false;
	let dataEnabled = null;
	const dataOptedIn = () => dataProgram !== null && (options.data === true || manifestResolved);
	const dataCheck = () => dataOptedIn() || (dataEnabled ??= dataProgram.importsManifest());
	const dataMessage = (diagnostics) =>
		diagnostics.map((diagnostic) => formatDataDiagnostic(diagnostic, projectRoot)).join('\n');
	// Dev logs the whole-program report when it changes; a build fails on it.
	let dataWarnings = '';
	const warnDataProgram = () => {
		const message = dataOptedIn() ? dataMessage(dataProgram.report()) : '';
		if (message !== '' && message !== dataWarnings) logger?.warn(`octane/data:\n${message}`);
		dataWarnings = message;
	};

	const resetCompiler = (root) => {
		resetTextTypes();
		preflightCache.clear();
		descriptorSourceCache.clear();
		descriptorExportCache.clear();
		descriptorGraphCache.clear();
		cssModuleProofStates.clear();
		proofWaitGraphs.clear();
		strongImportAnswers.clear();
		projectRoot = nodePath.resolve(root);
		if (dataProgram !== null) dataProgram = createDataProgram(projectRoot);
		serverImportTypes = null;
		dataEnabled = null;
		compiler = createOctaneCompiler({
			_descriptorPreflightAuthority: DESCRIPTOR_PREFLIGHT_AUTHORITY,
			root: projectRoot,
			exclude: options.exclude,
			output: options.output,
			profile: profileEnabled,
			strong: options.strong,
			strongImports: options.strongImports,
			strongDependencies: options.strongDependencies,
			knownAttributeSpreads: options.knownAttributeSpreads,
			domBindingFixedProps: options.domBindingFixedProps,
			opaqueSignalHandles: options.opaqueSignalHandles,
			renderers: options.renderers,
			requireDirective,
			warn,
		});
	};

	// Parse authored source once, synchronously classify every applicable adapter
	// concern, then let the AST fall out of scope before any graph loading begins.
	// Compilation keeps its independent authoritative parser. A module Octane
	// will not compile reads only some of these facts, and is parsed only when
	// one of them needs the AST.
	const preflightFor = (authoredSource, id, server, specializeVoidRoots) => {
		const environment = server ? 'server' : 'client';
		const key = `${environment}\0${specializeCssModuleConstants}\0${specializeVoidRoots}\0${id}`;
		const digest = compiledCodeFingerprint(authoredSource);
		const cached = preflightCache.get(key);
		if (cached !== undefined && cached.digest === digest) return cached;
		const scope = compiler._preflightScope(authoredSource, id);
		const compiled = scope === 'compile';
		const voidImports = specializeVoidRoots && scope !== 'none';
		// Only compilation reads JSX-tag candidates. A re-export candidate is kept
		// only for a module absent from disk, which publishes it as barrel
		// metadata; importers read a filesystem barrel directly.
		const descriptorImports = compiled || !nodeFs.existsSync(cleanModuleId(id));
		if (!compiled && !voidImports && !descriptorImports) {
			const preflight = {
				digest,
				cssRequests: NO_PREFLIGHT_FACTS,
				descriptorExportsReceipt: null,
				descriptorImports: NO_PREFLIGHT_FACTS,
				serverImportRequests: server
					? retainedPreflightFacts(compiler.findServerImportRequests(authoredSource, id))
					: NO_PREFLIGHT_FACTS,
				voidImports: NO_PREFLIGHT_FACTS,
			};
			preflightCache.set(key, preflight);
			return preflight;
		}
		let ast;
		try {
			ast = parseModule(authoredSource, id);
		} catch {
			// Every adapter classifier uses this exact parser/source/id and would
			// return an empty result after repeating the same failed parse. Preserve
			// those facts without the retries. The compiler receives no descriptor
			// proof, so its canonical-id fallback and authoritative diagnostics stay
			// unchanged.
			const failed = {
				digest,
				cssRequests: NO_PREFLIGHT_FACTS,
				descriptorExportsReceipt: null,
				descriptorImports: NO_PREFLIGHT_FACTS,
				serverImportRequests: NO_PREFLIGHT_FACTS,
				voidImports: NO_PREFLIGHT_FACTS,
			};
			preflightCache.set(key, failed);
			return failed;
		}
		const preflight = {
			digest,
			cssRequests:
				compiled && specializeCssModuleConstants
					? retainedPreflightFacts(
							compiler.findCssModuleImportRequests(authoredSource, id, environment, ast),
						)
					: NO_PREFLIGHT_FACTS,
			descriptorExportsReceipt: compiled
				? compiler._analyzeDescriptorChildrenExports(
						DESCRIPTOR_PREFLIGHT_AUTHORITY,
						authoredSource,
						id,
						ast,
					)
				: null,
			descriptorImports: descriptorImports
				? retainedPreflightFacts(findDescriptorChildrenImports(ast, id))
				: NO_PREFLIGHT_FACTS,
			serverImportRequests: server
				? retainedPreflightFacts(compiler.findServerImportRequests(ast, id))
				: NO_PREFLIGHT_FACTS,
			voidImports: voidImports
				? retainedPreflightFacts(findVoidComponentImports(ast, id))
				: NO_PREFLIGHT_FACTS,
		};
		preflightCache.set(key, preflight);
		return preflight;
	};

	return {
		name: 'octane',
		enforce: 'pre',
		api: {
			/**
			 * The `{ request, imported }` components a generated client module may
			 * render as void root bodies: the same final-code proof a plain-module
			 * root consumes, and none outside production client builds.
			 */
			async provenVoidImports(context, importer, imports) {
				if (!specializeProductionRoots || hmrEnabled || profileEnabled) return [];
				const proven = await loadImportMetadata(
					context,
					imports,
					importer,
					VOID_EXPORTS_META,
					proofWaitGraph(context, 'client'),
				);
				return imports.filter(({ request, imported }) =>
					proven.has(voidImportKey(request, imported)),
				);
			},
		},
		config(config, env) {
			// Resolve the command-aware profile signal before recreating the
			// compiler or emitting the define, so `'auto'` (devtools) picks up
			// serve→on / build→off from Vite's command.
			profileEnabled = resolveProfileEnabled(env?.command);
			if (env?.command !== undefined) allowDescriptorGraphLoad = env.command !== 'serve';
			assertProfilingDefineAvailable(config.define, profileEnabled);
			resetCompiler(config.root ?? process.cwd());
			const discovery = compiler.discoverSourceDependencies();
			sourceDependencies = discovery.packages;
			const optimizeDepsExclusions = [
				...new Set([...sourceDependencies, ...discovery.viteOptimizeDepsExclusions]),
			].sort();
			// Preview gets the headers in configResolved: setting `preview.headers` here
			// would stop `vite preview` inheriting the rest of `server.headers`.
			return {
				server: options.crossOriginIsolation ? { headers: CROSS_ORIGIN_ISOLATION } : {},
				// The runtime uses this reserved constant to make normal builds erase
				// profiling branches completely. Keep it defined in both modes so Vite's
				// production optimizer never has to preserve a runtime feature check.
				define: {
					[PROFILE_DEFINE]: JSON.stringify(profileEnabled),
				},
				// Raw Octane dependencies must reach this plugin, never esbuild's dep
				// prebundle or Node's SSR external loader. A raw package can also declare
				// exact dependencies or an installed `family/*` that must stay out of
				// Vite's rolling optimizer; this keeps module-identity-sensitive packages
				// from mixing cold-crawl generations.
				optimizeDeps: {
					exclude: optimizeDepsExclusions,
					// The dependency optimizer ignores `define`, so a pre-bundled octane
					// would read the profiling constant as a global and bundle the
					// profiler. Give Rolldown the constant so it folds both away. Vite
					// copies a deprecated `esbuildOptions.define` here only when this is
					// unset, so carry it over.
					rolldownOptions: {
						transform: {
							define: {
								...(config.optimizeDeps?.rolldownOptions?.transform?.define === undefined
									? config.optimizeDeps?.esbuildOptions?.define
									: null),
								[PROFILE_DEFINE]: JSON.stringify(profileEnabled),
							},
						},
					},
				},
				resolve: {
					dedupe: ['octane'],
					// Vite's default extension list, plus .tsrx: extensionless imports
					// of octane components must resolve exactly like React's .tsx do
					// (faithful ports keep upstream's extensionless dynamic imports,
					// and Start's import-protection relies on the extensionless
					// specifier shape for its deferred client-module mocking).
					extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.tsrx'],
				},
			};
		},
		configEnvironment(name) {
			// Top-level SSR options would register an SSR build for client-only apps.
			if (name === 'ssr') {
				return { resolve: { noExternal: sourceDependencies } };
			}
		},
		configureServer(server) {
			if (routeFiles !== null) {
				// A new or deleted route file changes the route tree, whose rewrite the
				// dev server then picks up as an edit.
				const dir = nodePath.resolve(projectRoot, routeFiles.dir ?? ROUTE_FILES_DEFAULTS.dir);
				const refresh = (file) => {
					if (!nodePath.resolve(file).startsWith(dir + nodePath.sep)) return;
					try {
						writeRouteTree(projectRoot, routeFiles);
					} catch (error) {
						server.config.logger.error(error.message);
					}
				};
				server.watcher.on('add', refresh);
				server.watcher.on('unlink', refresh);
			}
			// An edit can add or drop a `?server` import, or the file it names.
			const refreshServerImportTypes = (file) => {
				if (!serverImportTypes?.invalidate(file)) return;
				for (const message of serverImportTypes.write()) logger?.warn(message);
			};
			server.watcher.on('add', refreshServerImportTypes);
			server.watcher.on('change', refreshServerImportTypes);
			server.watcher.on('unlink', refreshServerImportTypes);
			if (dataProgram !== null) {
				// A new or deleted contract module changes the manifest's imports.
				const refresh = (file) => {
					if (!dataProgram.invalidate(nodePath.resolve(file))) return;
					for (const environment of Object.values(server.environments ?? {})) {
						const module = environment.moduleGraph.getModuleById(DATA_MANIFEST_ID);
						if (module) environment.reloadModule(module);
					}
				};
				server.watcher.on('add', refresh);
				server.watcher.on('unlink', refresh);
			}
			// Workers keep fixed paths, which import their real entries. This middleware
			// runs before Vite strips `base`, so the paths carry it.
			const { base } = server.config;
			const workers = new Map(
				Object.values(WORKER_HOSTS).map((host) => [
					base + host.path.slice(1),
					`${base}@id/__x00__${host.id.slice(1)}`,
				]),
			);
			const entry = dataWorkerEntry();
			if (entry !== null) {
				workers.set(
					base + DATA_WORKER_PATH.slice(1),
					sharesDataWorker || entry === DATA_CLIENT_WORKER_ID
						? `${base}@id/__x00__${(sharesDataWorker ? DATA_WORKER_ID : entry).slice(1)}`
						: `${base}@fs/${entry.replaceAll('\\', '/').replace(/^\/+/, '')}`,
				);
			}
			server.middlewares.use((request, response, next) => {
				const url = workers.get(request.url?.split('?')[0]);
				if (url === undefined) return next();
				// Vite sends `server.headers` only with its own responses, and a cross-origin
				// isolated page's worker needs them too: its embedder policy.
				for (const [name, value] of Object.entries(server.config.server.headers ?? {})) {
					if (value !== undefined) response.setHeader(name, value);
				}
				response.setHeader('content-type', 'text/javascript');
				response.end(`import ${JSON.stringify(url)};\n`);
			});
		},
		// The host imports a block's worker code by URL at run time, so that code
		// has no importer in Vite's graph, and Vite would take an update reaching
		// it for a dead end and reload the page. It is marked as taking its own
		// updates instead, so the page's boundaries update as usual, and the host
		// of each block it reached restarts, importing the new code on its next call.
		//
		// Vite reuses the old transform of a module that statically imports the
		// edited file. A module whose transform read that file, as the Strong
		// import checks do, has to run again.
		hotUpdate({ file, modules }) {
			for (const id of transformsReading.get(file) ?? []) {
				const { moduleGraph } = this.environment;
				const module = moduleGraph.getModuleById(id);
				if (module) moduleGraph.invalidateModule(module);
			}
			if (!workerBlocksServed) return;
			const restart = new Set();
			const seen = new Set();
			const walk = (node) => {
				if (seen.has(node)) return;
				seen.add(node);
				const host = WORKER_HOSTS[moduleBlockRequest(node.id ?? '')];
				if (host !== undefined) {
					node.isSelfAccepting = true;
					restart.add(host.event);
				} else for (const importer of node.importers) walk(importer);
			};
			for (const module of modules) walk(module);
			const shared = WORKER_HOSTS['shared-worker-chunk'];
			if (sharesDataWorker && restart.has(shared.event)) {
				// The data worker keeps the code it loaded, so the new code gets a new
				// name, which it refuses: each tab, and each page loaded from now on,
				// takes its calls to the shared host, which restarts.
				sharedWorkerBuild = `dev-${nodeCrypto.randomUUID()}`;
				const { moduleGraph } = this.environment;
				const build = moduleGraph.getModuleById(`\0${SHARED_WORKER_BUILD}`);
				if (build) moduleGraph.invalidateModule(build);
			}
			for (const event of restart)
				this.environment.hot.send(event, event === shared.event ? sharedWorkerBuild : undefined);
		},
		configResolved(config) {
			resolvedConfig = config;
			tsconfigPaths = config.resolve?.tsconfigPaths === true;
			if (options.output === 'ts' && config.oxc === false) {
				throw new Error("octane output: 'ts' requires Vite's OXC transform to be enabled.");
			}
			logger = config.logger ?? null;
			// Re-resolve from the finalized command (ResolvedConfig.command) so a
			// command-aware `'auto'` signal stays correct even if `config` ran
			// without an env, keeping the compiler, transform gating, and define in
			// lockstep.
			profileEnabled = resolveProfileEnabled(config.command);
			allowDescriptorGraphLoad = config.command !== 'serve';
			// Re-check the final merged value so a later plugin cannot silently win the
			// reserved definition and desynchronize compiler metadata from the runtime.
			assertProfilingDefineAvailable(config.define, profileEnabled);
			if (options.crossOriginIsolation) {
				// `vite preview` sends `preview.headers`, or `server.headers` when no config
				// sets them. Add the isolation headers to whichever set it resolved, so an
				// app's or a later plugin's `preview.headers` keep them too. Node matches
				// header names in any case, and the last one set wins, so drop the two
				// names in every case first. Read the names with `for...in`, as Vite
				// does when it sends them, so an inherited header is kept too.
				const isolated = new Set(
					Object.keys(CROSS_ORIGIN_ISOLATION).map((name) => name.toLowerCase()),
				);
				const inherited = config.preview.headers ?? {};
				/** @type {Record<string, any>} */
				const headers = {};
				for (const name in inherited) {
					if (!isolated.has(name.toLowerCase())) headers[name] = inherited[name];
				}
				config.preview.headers = { ...headers, ...CROSS_ORIGIN_ISOLATION };
			}
			if (realRoot(nodePath.resolve(config.root)) !== realRoot(projectRoot))
				resetCompiler(config.root);
			if (hmrEnabled === undefined) hmrEnabled = config.command === 'serve';
			foldDevProfileGuards = config.command === 'serve' && !profileEnabled;
			emitClientReferenceManifest =
				options.ssr === false || (options.ssr !== true && !config.build?.ssr);
			// A watch rebuild does not guarantee that an importer's cached transform
			// reruns when only an imported module's output contract changes. Keep the
			// proof to one-shot production builds where the graph is compiled together.
			specializeProductionRoots = config.command === 'build' && config.build?.watch == null;
			specializeCssModuleConstants = specializeProductionRoots && !hmrEnabled;
			typedTextEnabled =
				options.textTypes !== undefined && specializeProductionRoots && !hmrEnabled;
			if (typedTextEnabled) {
				return import('./typescript.js').then((module) => {
					createTextTypeProject = module.createTextTypeProject;
				});
			}
		},
		// Rolldown warns for every module that opens with a directive, and ported
		// React libraries open hundreds of modules with `'use client'`. Octane has
		// no Server Components, so that directive has nothing to preserve; drop its
		// warning as @vitejs/plugin-react does and pass every other log on.
		onLog(_level, log) {
			if (log.code === 'MODULE_LEVEL_DIRECTIVE' && log.message.includes('"use client"')) {
				return false;
			}
		},
		buildStart() {
			if (routeFiles !== null) {
				try {
					writeRouteTree(projectRoot, routeFiles);
				} catch (error) {
					this.error(error.message);
				}
			}
			// TypeScript cannot resolve `x.tsrx?server`; keep its generated declaration current.
			serverImportTypes ??= createServerImportTypes(projectRoot);
			const collisions = serverImportTypes.write();
			if (this.environment === undefined || this.environment.config.consumer === 'client') {
				for (const message of collisions) this.warn(message);
			}
			// The data worker keeps one path across deploys, so every tab shares one SharedWorker.
			const entry = dataWorkerEntry();
			dataWorkers.delete(this.environment);
			if (entry !== null && resolvedConfig?.command === 'build' && emitClientReferenceManifest) {
				exemptWorkerChunks(this);
				dataWorkers.set(
					this.environment,
					this.emitFile({
						type: 'chunk',
						id: sharesDataWorker ? DATA_WORKER_ID : entry,
						fileName: DATA_WORKER_PATH.slice(1),
					}),
				);
			}
			workerBuilds.delete(this.environment);
			if (this.environment === undefined) {
				cssModuleProofStates.clear();
				proofWaitGraphs.clear();
			} else {
				cssModuleProofStates.delete(this.environment);
				proofWaitGraphs.delete(this.environment);
			}
		},
		buildEnd(error) {
			if (error) releaseTextTypeProject();
			// The whole program is read from disk, so the client build reports it once.
			if (
				!error &&
				resolvedConfig?.command === 'build' &&
				forceSsr !== true &&
				(this.environment
					? this.environment.config.consumer === 'client'
					: !resolvedConfig.build?.ssr) &&
				dataOptedIn()
			) {
				const diagnostics = dataProgram.report();
				const hints = diagnostics.filter((diagnostic) => diagnostic.severity === 'hint');
				if (hints.length > 0) this.warn(dataMessage(hints));
				if (hints.length < diagnostics.length)
					this.error(
						dataMessage(diagnostics.filter((diagnostic) => diagnostic.severity !== 'hint')),
					);
			}
			if (this.environment === undefined) proofWaitGraphs.clear();
			else proofWaitGraphs.delete(this.environment);
			const keys = this.environment === undefined ? ['client', 'server'] : [this.environment];
			for (const key of keys) {
				const state = cssModuleProofStates.get(key);
				if (state === undefined) continue;
				try {
					if (!error) verifyCssModuleProofs(this, state);
				} finally {
					cssModuleProofStates.delete(key);
				}
			}
		},
		watchChange(id) {
			compiler.invalidate(id);
			if (dataProgram !== null) {
				dataProgram.invalidate(cleanModuleId(id));
				dataEnabled = null;
				if (resolvedConfig?.command === 'serve') warnDataProgram();
			}
			// A one-shot build can receive a watch event mid-build and must fail closed.
			textTypeProject?.invalidate(cleanModuleId(id));
			// Edited sources already miss by digest. A manifest edit can change the
			// ownership behind CSS-module discovery, so start a new generation.
			preflightCache.clear();
			// A barrel can cache a classification reached through this source, so
			// invalidate the small descriptor graph as a unit on authored edits.
			descriptorSourceCache.clear();
			descriptorExportCache.clear();
			descriptorGraphCache.clear();
			cssModuleProofStates.clear();
			strongImportAnswers.clear();
		},
		closeBundle() {
			releaseTextTypeProject();
		},
		outputOptions(output) {
			if (resolvedConfig?.command !== 'build') return null;
			// Rolldown names an emitted chunk, such as the host, by `chunkFileNames`.
			const names = output.chunkFileNames ?? '[name]-[hash].js';
			return {
				...output,
				chunkFileNames: (chunk) =>
					(chunk.facadeModuleId && workerHostById(chunk.facadeModuleId)?.fileNames) ??
					(typeof names === 'function' ? names(chunk) : names),
			};
		},
		renderChunk(code, chunk) {
			if (chunk.facadeModuleId === DATA_WORKER_ID) {
				// The shared host's blocks, named by its file, whose hash covers them.
				const shared = WORKER_HOSTS['shared-worker-chunk'];
				const worker = workerBuilds.get(this.environment)?.get(shared);
				const build = worker ? nodePath.posix.basename(this.getFileName(worker.host)) : '';
				return renderWorkerHost(this, code, chunk, shared.blocks, worker?.blocks ?? [], build);
			}
			const host = chunk.facadeModuleId && workerHostById(chunk.facadeModuleId);
			const worker = host && workerBuilds.get(this.environment)?.get(host);
			if (!worker) return null;
			return renderWorkerHost(this, code, chunk, host.blocks, worker.blocks);
		},
		async generateBundle(outputOptions, bundle) {
			if (!emitClientReferenceManifest) return;
			if ((this.environment?.config.consumer ?? 'client') === 'client')
				blankServerSourceInBundle(bundle, outputOptions.sourcemap === 'inline');
			const chunks = new Set();
			workerChunks.set(this.environment, chunks);
			const add = (fileName) => addChunks(bundle, fileName, chunks);
			// Vite's preload markers left in each worker's file are filled after this, with none.
			if (dataWorkerEntry() !== null) {
				const file = DATA_WORKER_PATH.slice(1);
				add(file);
				await bundleWorker(this, outputOptions, bundle, file, new Map(), chunks);
			}
			for (const worker of workerBuilds.get(this.environment)?.values() ?? []) {
				const file = this.getFileName(worker.host);
				add(file);
				for (const chunk of worker.blocks.values()) add(this.getFileName(chunk));
				await bundleWorker(this, outputOptions, bundle, file, worker.blocks, chunks);
			}
			const clientReferences = clientReferenceManifest(this, bundle);
			if (Object.keys(clientReferences.references).length > 0) {
				this.emitFile({
					type: 'asset',
					fileName: CLIENT_REFERENCE_MANIFEST_FILENAME,
					source: JSON.stringify(clientReferences, null, 2) + '\n',
				});
			}
			const independentWidgets = independentWidgetManifest(
				this,
				bundle,
				options.__clientBuildId?.(),
			);
			this.emitFile({
				type: 'asset',
				fileName: 'octane-client-build.json',
				source:
					JSON.stringify(
						{
							version: 1,
							buildId: independentWidgets.buildId,
							mode: 'production',
							capabilities: {
								independentHydration: Object.keys(independentWidgets.widgets).length > 0,
							},
						},
						null,
						2,
					) + '\n',
			});
			if (Object.keys(independentWidgets.widgets).length > 0) {
				this.emitFile({
					type: 'asset',
					fileName: INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
					source: JSON.stringify(independentWidgets, null, 2) + '\n',
				});
			}
		},
		async resolveId(source, importer, resolveOptions) {
			if (dataClientOption && (source === DATA_CLIENT_MODULE || source === DATA_CLIENT_ID))
				return DATA_CLIENT_ID;
			if (dataClientOption && source === DATA_CLIENT_WORKER_ID) return DATA_CLIENT_WORKER_ID;
			if (sharesDataWorker) {
				if (source === DATA_WORKER_ID) return source;
				if (source === DATA_WORKER_SHARED || source === SHARED_WORKER_BUILD) return `\0${source}`;
			}
			const host = workerHostById(source);
			if (host?.id === source) return source;
			if (host !== undefined) return { id: source, external: true };
			if (source === DATA_MANIFEST_MODULE && dataProgram !== null) {
				manifestResolved = true;
				return DATA_MANIFEST_ID;
			}
			if (resolveOptions?.ssr) {
				const runtimeRequest = compiler.resolveRuntimeRequest(source, 'server');
				if (runtimeRequest !== null && runtimeRequest !== source) {
					const resolved = await this.resolve(runtimeRequest, importer, { skipSelf: true });
					return resolved ?? null;
				}
			}
			if (
				importer === undefined ||
				source[0] === '.' ||
				source[0] === '\0' ||
				nodePath.isAbsolute(source)
			)
				return null;
			const file = cleanModuleId(importer);
			// `resolve.tsconfigPaths` applies a tsconfig only to files its `include`
			// matches, read with TypeScript's own extensions. Octane's TypeScript adds
			// `.tsrx`, so there `"include": ["src"]` owns `src/App.tsrx`. When the
			// importer's own lookup misses, ask again as a `.ts` file at that path.
			const tsconfigImporter = tsconfigPaths && file.endsWith('.tsrx');
			// The dev optimizer never discovers an import made from `node_modules`,
			// which it expects inside a prebundle, but installed source packages are
			// excluded from prebundling. Once a dependency of one reaches CommonJS,
			// which the browser cannot import raw, discover every import that package
			// makes as Vite does a linked package's. One that is ESM throughout stays
			// raw.
			const depsOptimizer = this.environment?.depsOptimizer;
			const owner =
				depsOptimizer !== undefined &&
				!depsOptimizer.options.noDiscovery &&
				!resolveOptions?.scan &&
				NODE_MODULES_PATH.test(file)
					? commonJsSourcePackage(file)
					: null;
			if (!tsconfigImporter && owner === null) return null;
			const options = { ...resolveOptions, skipSelf: true };
			const resolved =
				(await this.resolve(source, importer, options)) ??
				(tsconfigImporter
					? await this.resolve(source, file.slice(0, -'.tsrx'.length) + '.ts', options)
					: null);
			if (owner === null || resolved === null || resolved.external) return resolved;
			const dependency = cleanModuleId(resolved.id);
			const name = source
				.split('/')
				.slice(0, source[0] === '@' ? 2 : 1)
				.join('/');
			if (
				source.includes('?') ||
				!/\.[cm]?[jt]s$/.test(dependency) ||
				depsOptimizer.isOptimizedDepFile(dependency) ||
				depsOptimizer.options.exclude?.some((entry) => entry === name || entry === source) ||
				compiler._nearestOctanePackageRule(nodePath.dirname(dependency)).rule?.usesOctane
			)
				return resolved;
			return depsOptimizer.getOptimizedDepId(
				depsOptimizer.registerMissingImport(`${owner.name} > ${source}`, dependency),
			);
		},
		load(id) {
			if (id === DATA_CLIENT_ID) return dataClientModule(dataClientFile());
			if (id === DATA_CLIENT_WORKER_ID) return dataClientWorker(dataClientFile());
			if (sharesDataWorker) {
				if (id === DATA_WORKER_ID) {
					const entry = dataWorkerEntry().replaceAll('\\', '/');
					return `import '${DATA_WORKER_SHARED}';\nimport ${JSON.stringify(entry)};\n`;
				}
				if (id === `\0${DATA_WORKER_SHARED}`) {
					// A build's blocks are in its data worker, under the shared host's
					// name; the dev server's load by URL, under the current name.
					return (
						"import { serveSharedWorkerCalls } from 'octane/internal/worker-rpc';\n" +
						(resolvedConfig.command === 'build'
							? `import blocks, { build } from '${WORKER_HOSTS['shared-worker-chunk'].blocks}';\n` +
								'serveSharedWorkerCalls(self, (key) => blocks[key](), build);\n'
							: `import build from '${SHARED_WORKER_BUILD}';\n` +
								'serveSharedWorkerCalls(self, undefined, build);\n')
					);
				}
				if (id === `\0${SHARED_WORKER_BUILD}`)
					return `export default ${JSON.stringify(sharedWorkerBuild)};\n`;
			}
			const host = workerHostById(id);
			if (host?.id === id) return workerHostSource(host, resolvedConfig.command === 'build');
			const request = moduleBlockRequest(id);
			if (request === 'worker-url' || request === 'shared-worker-url')
				return workerUrlModule(this, cleanModuleId(id), request.replace(/url$/, 'chunk'));
			if (id !== DATA_MANIFEST_ID) return null;
			const { code, files } = dataProgram.manifest();
			for (const file of files) this.addWatchFile(file);
			if (resolvedConfig?.command === 'serve') warnDataProgram();
			return code + setDataWorker(this);
		},
		transform(code, id, transformOptions) {
			if (dataProgram !== null && id[0] !== '\0') {
				const diagnostics = dataProgram.check(cleanModuleId(id), code);
				if (diagnostics.length > 0 && dataCheck()) {
					const { start } = diagnostics[0];
					this.error(dataMessage(diagnostics), { line: start.line, column: start.column });
				}
			}
			const foldedCode = foldDevProfileGuards ? foldServedProfileGuards(this, code, id) : null;
			if (foldedCode !== null) code = foldedCode;
			// A module the compiler leaves alone still serves its folded code.
			const passThrough = foldedCode === null ? null : { code, map: null };
			const server =
				forceSsr !== undefined
					? forceSsr
					: transformOptions?.ssr === true || this.environment?.config?.consumer === 'server';
			const environment = server ? 'server' : 'client';
			// `x.tsrx?server` and the worker's requests hold only a block, so none
			// of the component preflight below applies.
			const blockRequest = moduleBlockRequest(id);
			if (blockRequest === 'worker-url' || blockRequest === 'shared-worker-url') return null;
			if (blockRequest !== null) {
				const result = compiler.transform(code, id, { environment });
				return { code: result.code, map: result.map };
			}
			const preflight = preflightFor(
				code,
				id,
				server,
				specializeProductionRoots && !server && !hmrEnabled && !profileEnabled,
			);
			const cssRequests = preflight.cssRequests;
			const loadCssImports = () =>
				loadCssModuleImports(
					this,
					cssRequests,
					id,
					environment,
					options.cssModuleConstants,
					cssModuleProofState(this, environment),
				);
			const finishTransform = (result, cssImports, propagatedExports) => {
				if (result === null) {
					options.__onIndependentWidgets?.(id, environment, [], false);
					if (propagatedExports.length === 0) return passThrough;
					return {
						code,
						map: null,
						meta: {
							[DESCRIPTOR_CHILDREN_EXPORTS_META]: {
								exports: [...new Set(propagatedExports)],
							},
						},
					};
				}
				cssImports?.consume(result.cssModuleConstantImports);
				options.__onIndependentWidgets?.(
					id,
					environment,
					Array.isArray(result.independentWidgets) ? result.independentWidgets : [],
					result.streamedSignals === true,
				);
				for (const dependency of result.dependencies) {
					this.addWatchFile?.(dependency);
					if (resolvedConfig?.command !== 'serve') continue;
					const file = dependency.replaceAll('\\', '/');
					let ids = transformsReading.get(file);
					if (ids === undefined) transformsReading.set(file, (ids = new Set()));
					ids.add(id);
				}
				const meta = {};
				if (result.bindingConstants !== undefined) {
					meta['octane:binding-constants'] = result.bindingConstants;
				}
				if (result.clientReference !== undefined) {
					meta[CLIENT_REFERENCE_META] = result.clientReference;
				}
				if (Array.isArray(result.independentWidgets) && result.independentWidgets.length > 0) {
					meta[INDEPENDENT_WIDGETS_META] = result.independentWidgets;
				}
				if (result.kind === 'compile' && Array.isArray(result.voidComponentExports)) {
					const voidExports = result.voidComponentExports;
					// Only a module with void exports can satisfy an importer's proof,
					// so only it pays for the reprint-tolerant structural fingerprint.
					const structure =
						voidExports.length === 0 ? null : structuralCodeFingerprint(this, result.code);
					// Lite exports are void exports whose bodies an importer may also run
					// without a Block, and anchorless ones are lite exports whose calls also
					// need no anchor; Strong importers alone may run the strongLite ones. The
					// same fingerprint vouches for every list.
					const lite = (result.liteComponentExports ?? []).filter((name) =>
						voidExports.includes(name),
					);
					const anchorless = (result.anchorlessComponentExports ?? []).filter((name) =>
						lite.includes(name),
					);
					const strongLite = (result.strongLiteComponentExports ?? []).filter((name) =>
						voidExports.includes(name),
					);
					meta[VOID_EXPORTS_META] = {
						exports: voidExports,
						fingerprint: compiledCodeFingerprint(result.code),
						...(structure === null ? null : { structure }),
						...(lite.length === 0 ? null : { lite }),
						...(strongLite.length === 0 ? null : { strongLite }),
						...(anchorless.length === 0 ? null : { anchorless }),
					};
				}
				// A hint, not a proof: the importer's region still reads the runtime
				// witness, so a stale entry costs only a region that misses. The props
				// an export renders describe the same body its runtime proof covers.
				if (result.kind === 'compile' && Array.isArray(result.compilerMemoExports)) {
					meta[COMPILER_MEMO_EXPORTS_META] = {
						exports: result.compilerMemoExports,
						...(result.compilerMemoRenderedProps === undefined
							? null
							: { renderedProps: result.compilerMemoRenderedProps }),
					};
				}
				if (
					(result.kind === 'compile' && Array.isArray(result.descriptorChildrenExports)) ||
					propagatedExports.length > 0
				) {
					meta[DESCRIPTOR_CHILDREN_EXPORTS_META] = {
						exports: [
							...new Set([...(result.descriptorChildrenExports ?? []), ...propagatedExports]),
						],
					};
				}
				if (result.kind === 'none' && Object.keys(meta).length === 0) return passThrough;
				return {
					code: result.code,
					map: result.map,
					...(Object.keys(meta).length === 0 ? null : { meta }),
				};
			};

			const transformWithProof = (
				proven,
				descriptorProven = new Map(),
				clientOnlyImports = [],
				cssImports = null,
				memoProven = null,
			) => {
				const propagatedExports = [...descriptorProven.keys()]
					.filter((key) => key.startsWith('export\0'))
					.map((key) => key.slice('export\0'.length));
				const compile = (resolveImport) => {
					// Mint this compile's one-use proof from the reusable receipt.
					const descriptorExportsProof =
						preflight.descriptorExportsReceipt === null
							? null
							: compiler._prepareDescriptorChildrenExports(
									DESCRIPTOR_PREFLIGHT_AUTHORITY,
									preflight.descriptorExportsReceipt,
									code,
									id,
								);
					return compiler.transform(code, id, {
						...(descriptorExportsProof === null
							? null
							: { _descriptorChildrenExportsProof: descriptorExportsProof }),
						environment,
						...(resolveImport === undefined ? null : { resolveImport }),
						// Vite applies `resolve.alias` before any plugin's resolveId, so an
						// alias for bare `octane` would hand server modules the client
						// runtime. Name the server runtime in the source instead, as compiled
						// `.tsrx` output already does; resolveId still covers other importers.
						explicitRuntimeRequests: server,
						...(typedTextEnabled ? { textTypeFacts: textFactsFor(code, id, environment) } : null),
						hmr: !server && hmrEnabled ? 'vite' : false,
						// DEV server transforms also carry SSR-only diagnostics. HMR itself
						// remains client-only; an explicit `hmr: false` keeps both transforms
						// on the production compiler path.
						dev: !!hmrEnabled,
						profile: !server && profileEnabled,
						collectVoidComponentExports:
							specializeProductionRoots && !server && !hmrEnabled && !profileEnabled,
						...(clientOnlyImports.length > 0 ? { clientOnlyImports } : null),
						...(proven?.size
							? {
									isVoidComponentImport: (request, imported) =>
										proven.has(voidImportKey(request, imported)),
									isLiteComponentImport: (request, imported) =>
										proven.has(liteImportKey(request, imported)),
									isStrongLiteComponentImport: (request, imported) =>
										proven.has(strongLiteImportKey(request, imported)),
									isAnchorlessComponentImport: (request, imported) =>
										proven.has(anchorlessImportKey(request, imported)),
								}
							: {}),
						// Production client output always answers this, so a component over
						// an import without a proof publishes none of its own.
						...(specializeProductionRoots && !server && !hmrEnabled && !profileEnabled
							? {
									isCompilerMemoImport: (request, imported) =>
										memoProven?.has(voidImportKey(request, imported)) === true,
									compilerMemoImportRenderedProps: (request, imported) =>
										memoProven?.get(voidImportKey(request, imported)),
								}
							: {}),
						...(descriptorProven.size
							? {
									isDescriptorChildrenImport: (request, imported) =>
										descriptorProven.get(voidImportKey(request, imported))?.descriptorChildren ===
										true,
									propSlotsForImport: (request, imported) =>
										descriptorProven.get(voidImportKey(request, imported))?.propSlots,
								}
							: {}),
						...(cssImports === null
							? null
							: {
									resolveCssModuleConstant: cssImports.resolve,
									// A real class read must survive in each independently retained
									// template. A global side-effect override would make styles from
									// an unused exported component newly eager.
									preserveCssModuleReferences: cssImports.requests,
								}),
					});
				};
				const finish = (result) => {
					if (result?.lang === 'ts') {
						// Vite owns this downstream compiler and map composition. Keep it
						// lazy so ordinary JS compilation and browser imports do not load Vite.
						const oxc = this.environment?.config?.oxc ?? resolvedConfig?.oxc ?? {};
						if (oxc === false) {
							throw new Error("octane output: 'ts' requires Vite's OXC transform to be enabled.");
						}
						const {
							include,
							exclude,
							jsxInject,
							jsxRefreshInclude,
							jsxRefreshExclude,
							...transformOptions
						} = oxc;
						return import('vite')
							.then(({ transformWithOxc }) =>
								transformWithOxc(
									result.code,
									cleanModuleId(id),
									{ ...transformOptions, lang: 'ts', sourcemap: true },
									result.map,
									resolvedConfig,
								),
							)
							.then((emitted) =>
								finishTransform(
									{ ...result, code: emitted.code, map: emitted.map },
									cssImports,
									propagatedExports,
								),
							);
					}
					return finishTransform(result, cssImports, propagatedExports);
				};
				const compiled = compiler.resolvingImports(
					code,
					id,
					// `skipSelf: false` keeps this plugin's own tsconfig `paths` fallback.
					async (request, importer) =>
						(await this.resolve?.(request, importer, { skipSelf: false }))?.id,
					compile,
					strongImportAnswersFor(this, environment),
				);
				return compiled instanceof Promise ? compiled.then(finish) : finish(compiled);
			};

			if (server) {
				const descriptorImports = preflight.descriptorImports.filter(
					(candidate) => candidate.local !== undefined || !nodeFs.existsSync(cleanModuleId(id)),
				);
				return Promise.all([
					loadClientOnlyImports(this, compiler, preflight.serverImportRequests, id),
					loadDescriptorChildrenImports(
						this,
						descriptorImports,
						id,
						descriptorSourceCache,
						descriptorExportCache,
						descriptorGraphCache,
						allowDescriptorGraphLoad,
					),
					loadCssImports(),
				]).then(([imports, descriptorProven, cssImports]) =>
					transformWithProof(null, descriptorProven, imports, cssImports),
				);
			}

			const voidImports =
				specializeProductionRoots && !server && !hmrEnabled && !profileEnabled
					? preflight.voidImports
					: [];
			const descriptorImports = preflight.descriptorImports.filter(
				(candidate) => candidate.local !== undefined || !nodeFs.existsSync(cleanModuleId(id)),
			);
			if (voidImports.length === 0 && descriptorImports.length === 0 && cssRequests.length === 0) {
				return transformWithProof(null);
			}
			// Each hinted memo import, with the props its export renders.
			const memoProven = new Map();
			return Promise.all([
				loadVoidComponentImports(
					this,
					voidImports,
					id,
					proofWaitGraph(this, environment),
					memoProven,
				),
				loadDescriptorChildrenImports(
					this,
					descriptorImports,
					id,
					descriptorSourceCache,
					descriptorExportCache,
					descriptorGraphCache,
					allowDescriptorGraphLoad,
				),
				loadCssImports(),
			]).then(([proven, descriptorProven, cssImports]) =>
				transformWithProof(proven, descriptorProven, [], cssImports, memoProven),
			);
		},
	};
}
