import { createScopedStorePlanner, runtimeTargets } from './scoped-store-contract.js';
import { parseStaticSvg } from './path-svg.js';
import { libCachingHost } from './lib-host.js';
import { resourceHints, retainedLiteralExports, storeSources } from './store-inputs.js';
import type {
	CodemodOptions,
	CodemodResult,
	Compiler,
	FileResult,
	Note,
	TransformOptions,
	TransformResult,
} from './types.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { findRoot, readInstalled, scanSourceFiles } from '@octanejs/cli';
import { DATA } from '@octanejs/cli/data';
import { parseSync } from '@tsrx/oxc/parser';
import type { DefaultTreeAdapterMap } from 'parse5';
import ts from 'typescript';
import { finding, loadCompiler, thrown } from './compiler.js';
import { skipWrappers } from './expression-wrappers.js';
import { isReactMotion, PORTED_PACKAGES } from './mappings.js';
import { strengthen } from './strong.js';
import {
	bind,
	BUFFERED_SSR_OPTIONS,
	BUFFERED_SSR_REACT_COMPONENT,
	CONTEXT_ALIAS,
	CONTEXT_PROVIDER_GETTER,
	ELEMENT_CHILD_ALIAS,
	INTL_PROVIDER_DEFAULTS,
	MAP_CALLBACK_SCOPE,
	MAP_PARAMETER_TDZ,
	MAP_PARAMETER_WRITE,
	MOTION_PRESENCE_OWNER,
	projectTypeAt,
	REACT_TYPE_PROJECTION,
	RETAINED_REGISTRY_BOUNDARY,
	RETAINED_WORKSPACE_HOOK,
	textKind,
	transformModule,
} from './transform.js';
import {
	directRendererCalls,
	namedRuntimeImport,
	nativeExternalStore,
} from './local-react-hook.js';
import { contains, forwardedProps } from './forwarded-props.js';
import {
	importsReactBridge,
	islandComponents,
	executableImports,
	hostedComponents,
	directReactExports,
	migratedJsxFactories,
	octaneRootComponents,
	reactClientComponents,
	reactClassExports,
	reactServerComponents,
	retainedReactComponentReturns,
	retainedReactContextExports,
	retainedReactElementReturns,
	reverseIslandExports,
} from './react-island-sources.js';

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
// The generated adapters need Octane 0.16.7 or later; stable releases only.
function supportsAdapters(version: string) {
	const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)?.slice(1).map(Number);
	if (!parts) return false;
	const [major, minor, patch] = parts;
	return major > 0 || minor > 16 || (minor === 16 && patch >= 7);
}
const INTL_ENTRIES = {
	'index.js': '8f5854dadcd055f066234e13a344bd0b102aea2d50ddfd2f0cf12e9f48116059',
	'lib/index.js': '208130dc122cbb84cbc0d4cce54fd7f458954f45d2cd5dc505d7263686ca6093',
};
// Both React Intl 7.1.14 entries re-export a hook that calls React.useContext.
const INTL_HOOK_FILES = {
	...INTL_ENTRIES,
	'src/components/useIntl.js': '7f26c3c5aebaf874aa2ee7f56952358530c246382f7ca9e729a3ee33d196d6c8',
	'lib/src/components/useIntl.js':
		'36bb0433939586c08e79a211372987b4173c73552f75d2ae66b6250bdf1f3b8c',
};
// These are the React wrappers and FormatJS paths that dispatch the two onError calls.
const INTL_FACTORY_FILES = {
	...INTL_ENTRIES,
	'src/components/createIntl.js':
		'a94ae5971e93412d91f03d44fdb0412a0593f444d64c373b26bd9b76120e6448',
	'lib/src/components/createIntl.js':
		'61ade432d00522e58379cc55fb8d2a7b5aa5e8a2a869638a010f0bb53e679d56',
};
const FORMATJS_FACTORY_FILES = {
	'index.js': '5d533bc4ecb92df151a5778494dc55c529fc433f48c0e3fe0562af5847f27391',
	'lib/index.js': 'c7a6b9d2c163232345a6b65918385c04ae8dd1a54bc8ab07d77308861c128ec3',
	'src/create-intl.js': 'e50ab7b2f4adbcfc2639d9f8e7f3a80f365b343650c89f0a9a2572449d8850a7',
	'lib/src/create-intl.js': 'b198b844cb3aa00893841f401dd50f9797444db417933b4b77049961a350ed3c',
	'src/message.js': 'bffb1daf92059cfb21f8de7aa19b4e739a94854024c689ae9af00caa4af484f4',
	'lib/src/message.js': '6a052dd6e84bb6d5dfc15537fb2145e18f4831c240204ddfdd018e72d1bc0840',
};

function stockIntlLayout(root: string, name: string, version: string) {
	const installed = readInstalled(root, name);
	if (
		installed?.manifest.name === name &&
		installed.version === version &&
		!installed.manifest.browser &&
		!installed.manifest.exports &&
		installed.manifest.main === 'index.js' &&
		installed.manifest.module === 'lib/index.js'
	)
		return fs.realpathSync(installed.dir);
}

function matchIntlFiles(root: string, files: Record<string, string>) {
	return Object.entries(files).every(([name, hash]) => {
		const file = path.join(root, name);
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		const stem = file.slice(0, -3);
		return (
			stat?.isFile() &&
			stat.size < 16_384 &&
			fs.realpathSync(file) === file &&
			!['', '.mjs', '.mts', '.ts', '.jsx', '.tsx', '.tsrx', '.json'].some((extension) =>
				fs.lstatSync(stem + extension, { throwIfNoEntry: false }),
			) &&
			createHash('sha256').update(fs.readFileSync(file)).digest('hex') === hash
		);
	});
}
/** React packages and the Octane entry point that replaces each. */
const CATALOG = { ...DATA.reactPackages, ...PORTED_PACKAGES };
const MOTION_BINDING = '@octanejs/motion';
const MOTION_VERSION = DATA.bindings.find(({ name }) => name === MOTION_BINDING)!.version;
const MOTION_EXPORTS = new Set(DATA.motionExports);
// The catalog is generated from source before changesets publish. Version 0.1.71
// does not ship this hook; an installed binding may still prove its own export.
const MOTION_CATALOG_EXPORTS = new Set(MOTION_EXPORTS);
if (MOTION_VERSION === '0.1.71') MOTION_CATALOG_EXPORTS.delete('useAnimationControls');
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];
/** A package that, by its name, renders through React. */
const REACT_PACKAGE = /^(?:react-|@[^/]+\/react(?:-|\/|$)|[^/]+\/react$)|-react(?:\/|$)/;

/**
 * Migrate every React module under `paths`.
 *
 * Two passes: the first decides which modules become `.tsrx`, the second
 * rewrites every module with that rename map in hand, so an import of a
 * renamed module is updated wherever it is.
 */
export async function runCodemod(
	paths: string[],
	options: CodemodOptions = {},
): Promise<CodemodResult> {
	const write = options.write !== false;
	const target = options.target ?? 'tsrx';
	const strong = options.strong === true && target === 'tsrx';
	const first = path.resolve(paths[0] ?? '.');
	const root = path.resolve(
		options.root ??
			findRoot(
				fs.statSync(first, { throwIfNoEntry: false })?.isFile() ? path.dirname(first) : first,
			),
	);
	const known = new Set(paths.flatMap((entry) => collect(path.resolve(entry))));
	const files = [...known];
	const config = tsconfigOptions(root);
	const rootProject = ts.findConfigFile(root, ts.sys.fileExists);
	let selectedRealpaths: Set<string> | undefined;
	const renames: Map<string, string> = new Map();
	const exports: Map<string, TransformResult['exports']> = new Map();
	const owners: Map<string, string> = new Map();
	const outputDirectories = new Map<string, string>();
	function entryKey(file: string) {
		// A symlinked parent can name the same output. Keep the last path component
		// lexical because the write owns that directory entry, not a symlink target.
		const dir = path.dirname(file);
		let physical = outputDirectories.get(dir);
		if (physical === undefined) {
			// On macOS the native lookup also returns the stored Unicode spelling.
			physical = process.platform === 'darwin' ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
			outputDirectories.set(dir, physical);
		}
		return path.join(physical, path.basename(file));
	}
	function outputKey(file: string) {
		const output = entryKey(file);
		return ts.sys.useCaseSensitiveFileNames ? output : output.toLowerCase();
	}
	const normalizedOwners =
		process.platform === 'darwin' && files.some((file) => /[^\x00-\x7F]/.test(path.basename(file)))
			? new Map<string, string[]>()
			: undefined;
	function normalizedOwner(key: string, file: string) {
		if (!normalizedOwners) return;
		const group = path.join(path.dirname(key), path.basename(key).normalize('NFC'));
		let candidates = normalizedOwners.get(group);
		if (!candidates) normalizedOwners.set(group, (candidates = []));
		// Use an ordinary existing entry to probe the other stem without following leaf links.
		const regularFile = (name: string) => fs.lstatSync(name, { throwIfNoEntry: false })?.isFile();
		const sameStem = (source: string, other: string) => {
			const alternate = other.slice(0, -path.extname(other).length) + path.extname(source);
			return (
				regularFile(source) &&
				regularFile(alternate) &&
				fs.realpathSync.native(source) === fs.realpathSync.native(alternate)
			);
		};
		const previous = candidates.filter(
			(candidate) => sameStem(candidate, file) || sameStem(file, candidate),
		);
		if (previous.length === 0 || !previous.some(regularFile)) candidates.push(file);
		return previous;
	}
	const conflicts: Map<string, FileResult> = new Map();
	const conflictFor = (file: string, source: string, output: string, reason: string) =>
		unchangedFile(path.relative(root, file), source, {
			rule: 'rename-conflict',
			severity: 'error',
			line: 1,
			message: `Cannot migrate to ${path.relative(root, output)} because it ${reason}.`,
		});
	for (const file of files) {
		const source = fs.readFileSync(file, 'utf8');
		const result = transformModule(source, file, {
			target,
			mutableExports() {
				const options = bindingOptions(file);
				if (!options) return false;
				const kind = options.module;
				if (kind === undefined) {
					return (
						!options.noEmit &&
						options.moduleResolution !== ts.ModuleResolutionKind.Bundler &&
						(options.target ?? ts.ScriptTarget.ES5) < ts.ScriptTarget.ES2015
					);
				}
				if (
					kind === ts.ModuleKind.CommonJS ||
					kind === ts.ModuleKind.AMD ||
					kind === ts.ModuleKind.UMD
				)
					return true;
				if (
					kind !== ts.ModuleKind.Node16 &&
					kind !== ts.ModuleKind.Node18 &&
					kind !== ts.ModuleKind.Node20 &&
					kind !== ts.ModuleKind.NodeNext
				)
					return false;
				return (
					ts.getImpliedNodeFormatForFile(file, undefined, ts.sys, options) ===
					ts.ModuleKind.CommonJS
				);
			},
		});
		exports.set(file, result.exports);
		if (!result.template) continue;
		const output = file.replace(/\.(?:jsx?|tsx)$/, '.tsrx');
		if (output === file) continue;
		const key = outputKey(output);
		const direct = owners.get(key);
		const normalized = normalizedOwner(key, file);
		const previous = direct ?? normalized?.[0];
		if (!direct) owners.set(key, previous ?? file);
		if (previous || fs.lstatSync(output, { throwIfNoEntry: false })) {
			const reason = previous
				? `is also the target of ${path.relative(root, previous)}`
				: 'already exists';
			const conflict = conflictFor(file, source, output, reason);
			if (write) return blockedWrite(root, conflict);
			conflicts.set(file, conflict);
			for (const owner of new Set([previous, ...(normalized ?? [])])) {
				const ownerOutput = owner && renames.get(owner);
				if (owner && ownerOutput) {
					conflicts.set(
						owner,
						conflictFor(
							owner,
							fs.readFileSync(owner, 'utf8'),
							ownerOutput,
							`is also the target of ${path.relative(root, file)}`,
						),
					);
					renames.delete(owner);
				}
			}
			continue;
		}
		renames.set(file, output);
	}
	const routerEntries = renames.size ? reactRouterEntries(root) : undefined;
	const protectedEntries = new Set(routerEntries?.map(outputKey));
	for (const entry of renames.keys()) {
		if (!protectedEntries.has(outputKey(entry))) continue;
		const conflict = conflictFor(
			entry,
			fs.readFileSync(entry, 'utf8'),
			renames.get(entry)!,
			'is an implicit React Router entry that must keep its original extension',
		);
		if (write) return blockedWrite(root, conflict);
		conflicts.set(entry, conflict);
		renames.delete(entry);
	}
	// A colliding source remains in place, so its imports and export contracts
	// must not participate in the preview as if it had been migrated.
	for (const file of conflicts.keys()) exports.delete(file);
	const strictConfig = (config?.strictNullChecks ?? config?.strict) ? config : null;
	let program: ts.Program | undefined;
	const proofPath = (name: string) => ts.sys.realpath?.(name) ?? name;
	function typesOf(file: string): TransformOptions['types'] {
		if (!strictConfig || options.projectTypes === false) return;
		// Even one input can import a large graph. Bind it only for a rewrite that needs its types.
		// With TypeScript's default symlink handling, package imports resolve to physical files;
		// use the same identity for selected roots and path-bearing compiler options.
		const preserve = strictConfig.preserveSymlinks === true;
		if (!program) {
			const physicalRoot = preserve ? root : proofPath(root);
			const proofConfig =
				physicalRoot === root ? strictConfig : (tsconfigOptions(physicalRoot) ?? strictConfig);
			const selected = files.filter((name) => /\.[cm]?tsx?$/.test(name));
			const proofOptions = { ...proofConfig, noEmit: true, noUncheckedIndexedAccess: true };
			program = ts.createProgram(
				preserve ? selected : selected.map(proofPath),
				proofOptions,
				libCachingHost(proofOptions),
			);
		}
		const sourceFile = program.getSourceFile(preserve ? file : proofPath(file));
		if (sourceFile) return { sourceFile, checker: program.getTypeChecker() };
	}
	const contextsOf = contextIndex(exports, known);
	const contextPaths = Object.entries(config?.paths ?? {}).map(([pattern, targets]) => ({
		parts: pattern.split('*'),
		targets,
	}));
	const moduleKind = config?.module;
	const esmContextProject =
		(moduleKind === ts.ModuleKind.ES2015 ||
			moduleKind === ts.ModuleKind.ES2020 ||
			moduleKind === ts.ModuleKind.ES2022 ||
			moduleKind === ts.ModuleKind.ESNext) &&
		!config?.moduleSuffixes &&
		!config?.rootDirs;
	const renamed = renamedImports(root, config, renames, bindingOptions, linkedRename);
	const foldNames = process.platform === 'darwin';
	const leafKey = (file: string) => {
		const name = path.basename(file);
		return foldNames ? name.normalize('NFC').toLowerCase() : name;
	};
	const sourceNames = new Set([...renames.keys()].map(leafKey));
	const sourceEntries = new Map([...renames.keys()].map((file) => [entryKey(file), file]));
	const foldedSources = new Map<string, string[]>();
	if (foldNames) {
		for (const [entry, source] of sourceEntries) {
			const key = path.join(path.dirname(entry), leafKey(entry));
			const group = foldedSources.get(key);
			if (group) group.push(source);
			else foldedSources.set(key, [source]);
		}
	}
	function linkedRename(file: string) {
		if (renames.has(path.normalize(file))) return;
		const name = leafKey(file);
		if (!sourceNames.has(name) || !fs.existsSync(file)) return;
		const entry = entryKey(file);
		const selected = sourceEntries.get(entry);
		if (selected) return selected;
		const folded = foldNames && foldedSources.get(path.join(path.dirname(entry), name));
		if (!folded) return;
		// APFS reports the stored spelling. A leaf symlink or hard link must
		// remain a distinct entry even when it reaches the same file.
		if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
		const actual = fs.realpathSync.native(file);
		return folded.find(
			(source) =>
				fs.lstatSync(source, { throwIfNoEntry: false })?.isFile() &&
				fs.realpathSync.native(source) === actual,
		);
	}
	const resolveRename = (from: string, specifier: string) =>
		renamed(from, specifier)?.specifier ?? null;
	const propChecks = new Map<string, ReturnType<typeof propsOf>>();
	function forwardedProp(
		from: string,
		specifier: string,
		name: string,
		prop: string,
		destination: PropDestination,
		ordinaryCaller?: boolean,
		depth = 0,
	) {
		if (
			destination === 'forwarded-text' &&
			ts.findConfigFile(path.dirname(from), ts.sys.fileExists) !== rootProject
		)
			return false;
		const match = renamed(from, specifier);
		if (!match || (!specifier.startsWith('.') && match.specifier.startsWith('.'))) return false;
		if (
			destination !== 'text' &&
			(!match.file.startsWith(root + path.sep) ||
				match.file.split(path.sep).includes('node_modules') ||
				fs.realpathSync(match.file) !==
					path.join(fs.realpathSync(root), path.relative(root, match.file)) ||
				ts.findConfigFile(path.dirname(match.file), ts.sys.fileExists) !== rootProject)
		)
			return false;
		let inspect = propChecks.get(match.file);
		if (!inspect) {
			inspect = propsOf(
				match.file,
				(module, name, slot, depth) =>
					forwardedProp(match.file, module, name, slot, 'render', true, depth),
				(module, name, prop) => forwardedProp(match.file, module, name, prop, 'host-text', true),
				() => typesOf(match.file),
			);
			propChecks.set(match.file, inspect);
		}
		return inspect(destination, name, prop, ordinaryCaller, depth);
	}

	// Index the exports of selected source modules by their planned output.
	const elementExports = new Map<string, Set<string>>();
	const descriptorExports = new Map<string, Set<string>>();
	for (const [from, to] of renames) {
		const record = exports.get(from);
		if (record?.elementChildren) {
			elementExports.set(
				to,
				new Set(record.elementChildren.flatMap((d) => (d.exported ? [d.exported] : []))),
			);
		}
		if (record?.descriptorChildren) descriptorExports.set(to, new Set(record.descriptorChildren));
	}
	const verify = options.verify !== false;
	const compiler = verify || strong ? await loadCompiler(root) : null;
	const packages: Map<string, string> = new Map();
	const missing: Map<string, CodemodResult['missing'][number]> = new Map();
	// `ReactCompat` hosts a component from a retained package import in a React
	// root, from 19.2 within the React 19 series it supports.
	const reactCompat = ['react', 'react-dom'].every((name) =>
		/^19\.(?:[2-9]|\d{2,})\./.test(readInstalled(root, name)?.version ?? ''),
	);
	const reactExports = new Map<string, ReturnType<typeof directReactExports>>();
	function originalReactExports(file: string) {
		let exports = reactExports.get(file);
		if (!exports) {
			exports = directReactExports(file, fs.readFileSync(file, 'utf8'));
			reactExports.set(file, exports);
		}
		return exports;
	}
	function automaticReactJsx(file: string) {
		// A nested project can compile the same file with another JSX factory.
		return (
			config?.jsx === ts.JsxEmit.ReactJSX &&
			!config.jsxFactory &&
			!config.jsxFragmentFactory &&
			(!config.jsxImportSource || config.jsxImportSource === 'react') &&
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) === rootProject
		);
	}
	function reactStoreComponent(file: string, specifier: string) {
		if (!reactCompat || !unportedName(specifier, file) || !automaticReactJsx(file)) return false;
		const dir = path.dirname(file);
		const name = packageName(specifier);
		const lib = readInstalled(dir, name);
		if (
			!lib ||
			lib.manifest.name !== name ||
			!['peerDependencies', 'dependencies'].some(
				(field) => record(lib.manifest[field]).react !== undefined,
			)
		)
			return false;
		// A linked workspace package can itself migrate. A paths alias can also shadow
		// the installed component or the JSX runtime, even when their packages exist.
		const pkg = fs.realpathSync(lib.dir);
		if (!pkg.split(path.sep).includes('node_modules')) return false;
		return [specifier, 'react/jsx-runtime'].every((module) => {
			const target = originalModule(file, module);
			return (
				!!target &&
				(module !== specifier ||
					fs.realpathSync(target.resolvedFileName).startsWith(pkg + path.sep))
			);
		});
	}
	function originalModule(file: string, module: string, options = config) {
		const bindings = { moduleResolution: ts.ModuleResolutionKind.Bundler, ...options };
		const target = ts.resolveModuleName(module, file, bindings, ts.sys).resolvedModule;
		const original = ts.resolveModuleName(
			module,
			file,
			{ ...bindings, paths: undefined, baseUrl: undefined },
			ts.sys,
		).resolvedModule;
		return target?.resolvedFileName === original?.resolvedFileName ? (target ?? null) : undefined;
	}
	function installedReact(file: string, module: 'react' | 'react-dom' = 'react') {
		const dir = path.dirname(file);
		if (ts.findConfigFile(dir, ts.sys.fileExists) !== rootProject) return false;
		const target = originalModule(file, module);
		if (!target || ![module, `@types/${module}`].includes(target.packageId?.name ?? ''))
			return false;
		// TypeScript can resolve declarations even when the runtime is missing or linked locally.
		const runtime = readInstalled(dir, module);
		return (
			runtime?.manifest.name === module &&
			fs.realpathSync(runtime.dir).split(path.sep).includes('node_modules') &&
			fs.realpathSync(target.resolvedFileName).split(path.sep).includes('node_modules')
		);
	}
	let physicalRoot: string | undefined;
	function isPlainFile(file: string) {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		return (
			!!stat?.isFile() &&
			stat.nlink === 1 &&
			fs.realpathSync(file) ===
				path.join((physicalRoot ??= fs.realpathSync(root)), path.relative(root, file))
		);
	}
	const retainedStoreArguments = new Map<string, ReadonlySet<string> | null>();
	const descriptorModules = new Map<string, ReadonlySet<string> | null>();
	function retainedStoreArgument(file: string, source: string, name: string) {
		const key = file + '\0' + source;
		let retained = retainedStoreArguments.get(key);
		if (retained === undefined) {
			retained = retainsPackageTarget(file, source);
			retainedStoreArguments.set(key, retained);
		}
		return retained?.has(name) ?? false;
	}
	function retainsPackageTarget(file: string, source: string) {
		if (resolveRename(file, source) || catalogName(source) !== null || unportedName(source, file))
			return null;
		const target = originalModule(file, source);
		if (!target?.isExternalLibraryImport || !installedReact(file)) return null;
		try {
			const runtime = createRequire(file).resolve(source);
			if (!path.isAbsolute(runtime)) return null;
			const real = fs.realpathSync(runtime);
			if (known.has(real) || known.has(target.resolvedFileName)) return null;
			const authored = path.relative((physicalRoot ??= fs.realpathSync(root)), real);
			if (
				!authored.startsWith('..' + path.sep) &&
				!path.isAbsolute(authored) &&
				!authored.split(path.sep).includes('node_modules')
			)
				return null;
			const [entry] = runtimeTargets(source, real, file, true);
			if (
				fs.realpathSync(target.resolvedFileName) !== real ||
				!entry ||
				fs.realpathSync(entry) !== real
			)
				return null;
			let descriptors = descriptorModules.get(real);
			if (descriptors === undefined) {
				descriptors = retainedLiteralExports(real);
				descriptorModules.set(real, descriptors);
			}
			return descriptors;
		} catch {
			return null;
		}
	}
	const inlineCompatDirs = new Map<string, boolean>();
	function supportsInlineReactCompat(file: string) {
		const issuer = path.dirname(file);
		if (ts.findConfigFile(issuer, ts.sys.fileExists) !== rootProject) return false;
		const installed = readInstalled(issuer, 'octane');
		if (installed?.manifest.name !== 'octane') return false;
		const dir = fs.realpathSync(installed.dir);
		if (compiler) {
			try {
				if (createRequire(file).resolve('octane/compiler') !== compiler.from) return false;
			} catch {
				return false;
			}
		}
		const exports = record(installed.manifest.exports);
		return ['react', 'react/server'].every((name) => {
			const entry = exports['./' + name];
			const conditions = record(entry);
			const types = typeof entry === 'string' ? entry : conditions.types;
			const target = originalModule(file, 'octane/' + name)?.resolvedFileName;
			if (
				typeof types !== 'string' ||
				!target ||
				fs.realpathSync(target) !== path.resolve(dir, types)
			)
				return false;
			if (typeof entry !== 'string' && typeof conditions.default !== 'string') return false;
			// Published packages resolve types separately from the Node and bundler code.
			const entries = typeof entry === 'string' ? [entry] : Object.values(conditions);
			return entries.every((value) => {
				if (typeof value !== 'string' || !value.startsWith('./')) return false;
				const file = path.resolve(dir, value);
				if (!ts.sys.fileExists(file) || !fs.realpathSync(file).startsWith(dir + path.sep))
					return false;
				const source = ts.createSourceFile(
					file,
					fs.readFileSync(file, 'utf8'),
					ts.ScriptTarget.Latest,
				);
				return source.statements.some(
					(statement) =>
						ts.isExportDeclaration(statement) &&
						!statement.isTypeOnly &&
						statement.exportClause &&
						ts.isNamedExports(statement.exportClause) &&
						statement.exportClause.elements.some(
							(item) => !item.isTypeOnly && item.name.text === 'ReactCompatInline',
						),
				);
			});
		});
	}
	function bindingOptions(file: string) {
		const dir = path.dirname(file);
		return ts.findConfigFile(dir, ts.sys.fileExists) === rootProject
			? config
			: tsconfigOptions(dir);
	}
	const installedMotionExports = new Map<string, ReadonlySet<string> | null>();
	const motionExportsByIssuer = new Map<string, ReadonlySet<string> | null>();
	function motionExports(file: string): ReadonlySet<string> | null {
		const dir = path.dirname(file);
		const known = motionExportsByIssuer.get(dir);
		if (known !== undefined) return known;
		const installed = readInstalled(dir, MOTION_BINDING);
		const declarations = bindingDeclarations(root, dir, MOTION_BINDING);
		let actual: ReadonlySet<string> | null = null;
		if (
			installed &&
			!declarations.some(
				(spec) =>
					typeof spec === 'string' &&
					/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(spec) &&
					spec !== installed.version,
			)
		) {
			const physical = fs.realpathSync(installed.dir);
			const cached = installedMotionExports.get(physical);
			actual = cached === undefined ? readMotionExports(installed.manifest, physical) : cached;
			installedMotionExports.set(physical, actual);
		} else if (
			!installed &&
			declarations.every((spec) => catalogBindingVersion(spec, MOTION_VERSION))
		) {
			actual = MOTION_CATALOG_EXPORTS;
		}
		motionExportsByIssuer.set(dir, actual);
		return actual;
	}
	function bindingExports(file: string, from: string, to: string) {
		return to === MOTION_BINDING && isReactMotion(from)
			? (motionExports(file) ?? undefined)
			: undefined;
	}
	const bindingProject = {
		root,
		motionExports,
		original(file: string, module: string, options = bindingOptions(file)) {
			return (
				(!options?.paths && !options?.baseUrl) ||
				originalModule(file, module, options) !== undefined
			);
		},
	};
	// One shared context per project, including separate file-by-file migrations.
	const sourceDir = path.join(root, 'src');
	const adapter = path.join(
		fs.lstatSync(sourceDir, { throwIfNoEntry: false })?.isDirectory() ? sourceDir : root,
		'octane-react-intl.tsrx',
	);
	const adapterName = path.relative(root, adapter);
	const intlDirs = new Map<string, boolean>();
	let adapterSource: string | undefined;
	let adapterError: string | undefined;
	let adapterState: AdapterState | undefined;
	const intlPath = (file: string) => {
		const dir = path.dirname(file);
		let supported = intlDirs.get(dir);
		if (supported === undefined) {
			const base = path.dirname(adapter);
			const lib = readInstalled(base, 'react-intl');
			const octane = readInstalled(base, 'octane')?.version ?? '';
			const bindings = config ?? { moduleResolution: ts.ModuleResolutionKind.Bundler };
			const original = ts.resolveModuleName(
				'react-intl',
				adapter,
				{ ...bindings, paths: undefined, baseUrl: undefined },
				ts.sys,
			).resolvedModule;
			supported =
				!!lib &&
				lib.manifest.name === 'react-intl' &&
				/^7\./.test(lib.version) &&
				supportsAdapters(octane) &&
				['react', 'react-dom'].every((name) =>
					/^19\.(?:[2-9]|\d{2,})\./.test(readInstalled(base, name)?.version ?? ''),
				) &&
				[file, adapter].every((source) => {
					const options = bindingOptions(source);
					if (!bindingProject.original(source, 'react-intl', options)) return false;
					const conditions = options?.customConditions;
					if (conditions?.length && hasRuntimeExportCondition(lib.manifest.exports, conditions))
						return false;
					const resolved = ts.resolveModuleName(
						'react-intl',
						source,
						bindings,
						ts.sys,
					).resolvedModule;
					return (
						original &&
						resolved &&
						fs.realpathSync(resolved.resolvedFileName) ===
							fs.realpathSync(original.resolvedFileName) &&
						fs
							.realpathSync(original.resolvedFileName)
							.startsWith(fs.realpathSync(lib.dir) + path.sep)
					);
				}) &&
				['react-intl', 'react', 'react-dom', 'octane', 'octane/react'].every((name) => {
					try {
						return createRequire(file).resolve(name) === createRequire(adapter).resolve(name);
					} catch {
						return false;
					}
				});
			intlDirs.set(dir, supported);
		}
		if (!supported) return undefined;
		if (adapterSource === undefined) {
			adapterSource = fs.readFileSync(
				new URL('../templates/react-intl.tsrx', import.meta.url),
				'utf8',
			);
			adapterState = inspectAdapter(adapter, adapterSource, PREVIOUS_INTL_HASHES);
			if (adapterState.kind === 'conflict' || owners.has(outputKey(adapter))) {
				adapterError = `Cannot generate the React Intl adapter because ${adapterName} is already in use.`;
			} else if (
				compiler &&
				compile(compiler, adapterSource, adapter, true).some((d) => d.severity === 'error')
			) {
				adapterError = 'The project compiler cannot compile the React Intl adapter.';
			}
		}
		return relativeImport(file, adapter);
	};
	const helperDir = path.dirname(adapter);
	const storeBridge = path.join(helperDir, 'octane-store-context.tsrx');
	const storeSlots = path.join(helperDir, 'octane-store-hooks.ts');
	const planStoreHook =
		target === 'tsrx' &&
		compiler &&
		reactCompat &&
		supportsAdapters(readInstalled(helperDir, 'octane')?.version ?? '')
			? createScopedStorePlanner(helperDir, storeBridge, config ?? undefined)
			: null;
	function unchangedStoreInput(file: string, source: string) {
		if (
			renames.has(file) ||
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject ||
			rewriteModulePaths(source, file, root, renames, resolveRename)
		)
			return false;
		if (!known.has(file) || conflicts.has(file)) return true;
		// A plain helper selected in a directory run can still have its imports ported.
		return !transformModule(source, file, {
			target,
			strong,
			reactIntlAdapter: reactCompat && source.includes('react-intl') ? intlPath(file) : undefined,
			strictNullChecks: strictConfig !== null,
			get types() {
				return typesOf(file);
			},
			resolveSpecifier: (specifier) =>
				resolveRename(file, specifier) ??
				resolveBinding(specifier, file, bindingProject, new Map(), []),
			bindingExports: (from, to) => bindingExports(file, from, to),
		}).changed;
	}
	const {
		inputFactory,
		changedJsxExport,
		helperFunction,
		localFile,
		typedFile,
		exportsConstObject,
	} = storeSources(root, config, unchangedStoreInput, (file) => renames.has(file));
	function localReactTemplateComponent(from: string, module: string, name: string) {
		if (
			!/^\.{1,2}\//.test(module) ||
			/[!%?#\\]/.test(module) ||
			!automaticReactJsx(from) ||
			config?.rootDirs?.length ||
			config?.moduleSuffixes?.some(Boolean)
		)
			return false;
		const file = localFile(from, module, true);
		const requested = path.resolve(path.dirname(from), module);
		if (
			!file?.endsWith('.tsx') ||
			(file !== requested &&
				(file !== requested + '.tsx' || !unambiguousJsxPath(file, requested))) ||
			known.has(file) ||
			!automaticReactJsx(file)
		)
			return false;
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.nlink !== 1) return false;
		selectedRealpaths ??= new Set(files.map((input) => fs.realpathSync.native(input)));
		if (selectedRealpaths.has(fs.realpathSync.native(file))) return false;
		const exported = originalReactExports(file);
		return (
			(exported.intrinsics.has(name) || exported.wrappers.has(name)) &&
			originalReactEntry(file, 'react/jsx-runtime')
		);
	}
	let selectedInPlace: Set<string> | undefined;
	function writesSelectedInput(file: string) {
		// An in-place write through a symlink changes its physical target.
		selectedInPlace ??= new Set(
			[...known].filter((f) => !renames.has(f) && !conflicts.has(f)).map((f) => fs.realpathSync(f)),
		);
		return selectedInPlace.has(fs.realpathSync(file));
	}
	const noClasses = new Set<string>();
	const localClasses = new Map<string, ReadonlySet<string>>();
	function localReactClass(from: string, module: string, name: string) {
		if (/[!%?#\\]/.test(module)) return;
		const file = localFile(from, module, true);
		if (!file || !file.endsWith('.tsx') || conflicts.has(file)) return;
		let classes = localClasses.get(file);
		if (classes === undefined) {
			const source = fs.readFileSync(file, 'utf8');
			classes =
				/\bclass\b/.test(source) && installedReact(file)
					? reactClassExports(file, source)
					: noClasses;
			localClasses.set(file, classes);
		}
		if (
			classes.has(name) &&
			ts.findConfigFile(path.dirname(from), ts.sys.fileExists) === rootProject
		)
			return renamed(from, module)?.file === file ? 'error' : 'warning';
	}
	const retainedContexts = new Map<string, ReadonlyMap<string, boolean>>();
	function localReactContext(from: string, module: string, name: string, member: boolean) {
		if (/[!%?#\\]/.test(module) || catalogName(module) !== null || resolveRename(from, module))
			return false;
		const file = localFile(from, module, true);
		if (!file || known.has(file)) return false;
		let contexts = retainedContexts.get(file);
		if (contexts === undefined) {
			const source = fs.readFileSync(file, 'utf8');
			contexts = new Map();
			if (source.includes('createContext') || source.includes('\\')) {
				const stat = fs.lstatSync(file);
				if (
					stat.isFile() &&
					stat.nlink === 1 &&
					fs.realpathSync(file) ===
						path.join((physicalRoot ??= fs.realpathSync(root)), path.relative(root, file)) &&
					!writesSelectedInput(file) &&
					installedReact(file)
				)
					contexts = retainedReactContextExports(file, source);
			}
			retainedContexts.set(file, contexts);
		}
		return (
			(member ? contexts.get(name) === true : contexts.has(name)) &&
			ts.findConfigFile(path.dirname(from), ts.sys.fileExists) === rootProject
		);
	}
	const localHints = new Map<string, Map<string, string>>();
	function initializerResourceHint(
		from: string,
		module: string,
		name: string,
		retainedOnly = false,
	) {
		const file = localFile(from, module);
		if (
			!file ||
			(retainedOnly && !module.endsWith('.ts') && fs.existsSync(file.slice(0, -3) + '.tsrx')) ||
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject ||
			!installedReact(from)
		)
			return;
		let calls = localHints.get(file);
		if (!calls) {
			calls = new Map();
			const source = fs.readFileSync(file, 'utf8');
			if (
				(source.includes('react-dom') || source.includes('\\')) &&
				installedReact(file, 'react-dom')
			) {
				const { sf, checker } = bind(file, source);
				calls = directRendererCalls(sf, checker, 'react-dom', (api) => resourceHints.has(api));
			}
			localHints.set(file, calls);
		}
		const hint = calls.get(name);
		if (hint && (!retainedOnly || (fs.statSync(file).nlink === 1 && !writesSelectedInput(file))))
			return hint;
	}

	const localHooks = new Map<
		string,
		{
			direct: Map<string, string>;
			privateContexts: Set<string>;
			retainedStores?: Map<string, string>;
		}
	>();
	const intlHookPackages = new Map<string, boolean>();
	const intlFactoryPackages = new Map<string, boolean>();
	function originalIntlPackage(file: string) {
		const types = originalModule(file, 'react-intl');
		if (types?.packageId?.name !== 'react-intl') return;
		try {
			const dir = stockIntlLayout(path.dirname(file), 'react-intl', '7.1.14');
			if (
				dir?.split(path.sep).includes('node_modules') &&
				fs.realpathSync(types.resolvedFileName) === path.join(dir, 'index.d.ts') &&
				createRequire(file).resolve('react-intl') === path.join(dir, 'index.js')
			)
				return dir;
		} catch {
			return;
		}
	}
	function originalIntlFactory(file: string) {
		const dir = originalIntlPackage(file);
		if (!dir) return false;
		const cached = intlFactoryPackages.get(dir);
		if (cached !== undefined) return cached;
		let verified = false;
		try {
			const core = '@formatjs/intl';
			const wrappers = ['src', 'lib/src'].map((prefix) =>
				path.join(dir, prefix, 'components/createIntl.js'),
			);
			const dependency = stockIntlLayout(path.dirname(wrappers[0]), core, '3.1.8');
			verified =
				!!dependency &&
				wrappers.every(
					(wrapper) => createRequire(wrapper).resolve(core) === path.join(dependency, 'index.js'),
				) &&
				matchIntlFiles(dir, INTL_FACTORY_FILES) &&
				matchIntlFiles(dependency, FORMATJS_FACTORY_FILES);
		} catch {
			// An unreadable or incomplete package does not establish the callback behavior.
		}
		intlFactoryPackages.set(dir, verified);
		return verified;
	}
	function originalIntlHook(file: string) {
		const dir = originalIntlPackage(file);
		if (!dir || readInstalled(path.dirname(file), 'react')?.manifest.name !== 'react') return false;
		try {
			const react = createRequire(file).resolve('react');
			if (
				!['src', 'lib/src'].every(
					(prefix) =>
						createRequire(path.join(dir, prefix, 'components/useIntl.js')).resolve('react') ===
						react,
				)
			)
				return false;
			let verified = intlHookPackages.get(dir);
			if (verified === undefined) {
				// An extra executable can shadow an extensionless import before its verified .js.
				verified =
					['src', 'lib/src'].every((prefix) =>
						['', '.mjs', '.mts', '.ts', '.jsx', '.tsx'].every(
							(ext) =>
								!fs.lstatSync(path.join(dir, prefix, 'components/useIntl' + ext), {
									throwIfNoEntry: false,
								}),
						),
					) &&
					Object.entries(INTL_HOOK_FILES).every(([name, hash]) => {
						const executable = path.join(dir, name);
						const stat = fs.lstatSync(executable, { throwIfNoEntry: false });
						return (
							stat?.isFile() &&
							stat.size < 16_384 &&
							fs.realpathSync(executable) === executable &&
							createHash('sha256').update(fs.readFileSync(executable)).digest('hex') === hash
						);
					});
				intlHookPackages.set(dir, verified);
			}
			return verified;
		} catch {
			return false;
		}
	}
	function localReactHook(from: string, module: string, name: string, nativeOnly: boolean) {
		if (
			catalogName(module) !== null ||
			resolveRename(from, module) ||
			/[!%?#\\]/.test(module) ||
			ts.findConfigFile(path.dirname(from), ts.sys.fileExists) !== rootProject
		)
			return;
		const file = localFile(from, module);
		const jsSpecifier =
			module.endsWith('.js') && (module.startsWith('./') || module.startsWith('../'));
		if (
			!file ||
			(jsSpecifier && path.resolve(path.dirname(from), module.slice(0, -3) + '.ts') !== file) ||
			known.has(file) ||
			path.basename(file) === 'index.ts' ||
			fs.existsSync(file.slice(0, -3) + '.tsrx') ||
			(path.extname(module) && !module.endsWith('.ts') && !jsSpecifier) ||
			fs.realpathSync(file) !== path.join(fs.realpathSync(root), path.relative(root, file)) ||
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject
		)
			return;
		let hooks = localHooks.get(file);
		if (!hooks) {
			const source = fs.readFileSync(file, 'utf8');
			hooks = { direct: new Map(), privateContexts: new Set() };
			const escaped = source.includes('\\u');
			const react =
				(/\b(?:useCallback|useContext|useEffect|useEffectEvent|useState|useSyncExternalStore)\b/.test(
					source,
				) ||
					(source.includes('\\') && source.includes('createContext')) ||
					escaped) &&
				originalModule(file, 'react') &&
				readInstalled(path.dirname(file), 'react')?.manifest.name === 'react';
			const intl = (source.includes('useIntl') || escaped) && originalIntlHook(file);
			const store = planStoreHook && /\buse[A-Z]|\\u/.test(source);
			if (react || intl || store) {
				const existing = program?.getSourceFile(
					strictConfig?.preserveSymlinks === true ? file : proofPath(file),
				);
				const bound =
					existing && program
						? { sf: existing, checker: program.getTypeChecker() }
						: bind(file, source);
				if (planStoreHook && store)
					hooks.retainedStores = directRendererCalls(
						bound.sf,
						bound.checker,
						(specifier, exported) =>
							!!unportedName(specifier, file) &&
							planStoreHook(specifier, exported, file)?.requiresReact() === true,
					);
				if (react)
					hooks.direct = directRendererCalls(
						bound.sf,
						bound.checker,
						'react',
						(name) =>
							name === 'useCallback' ||
							name === 'useContext' ||
							name === 'useState' ||
							name === 'useSyncExternalStore',
						hooks.privateContexts,
					);
				if (intl)
					for (const [name, hook] of directRendererCalls(
						bound.sf,
						bound.checker,
						'react-intl',
						(name) => name === 'useIntl',
					))
						hooks.direct.set(name, hook);
			}
			localHooks.set(file, hooks);
		}
		// Keep TS substitution advisory. A loader may select a different executable.
		const hook = jsSpecifier ? undefined : hooks.direct.get(name);
		const retainedStore =
			!jsSpecifier && hooks.retainedStores?.has(name) && automaticReactJsx(from);
		if (
			(!hook && !retainedStore && !hooks.privateContexts.has(name)) ||
			fs.statSync(file).nlink > 1
		)
			return;
		if (writesSelectedInput(file)) return;
		if (!hook)
			return retainedStore
				? ({ retainedStore: true } as const)
				: ({ privateContext: true } as const);
		if (
			nativeOnly &&
			compiler &&
			hook === 'useSyncExternalStore' &&
			originalModule(file, 'octane')
		) {
			try {
				const issuer = createRequire(from);
				const owner = createRequire(file);
				if (
					issuer.resolve('octane/compiler') !== compiler.from ||
					issuer.resolve('octane') !== owner.resolve('octane') ||
					!originalModule(from, 'octane')
				)
					return hook;
			} catch {
				return hook;
			}
			const code = nativeExternalStore(file, fs.readFileSync(file, 'utf8'), name, (specifier) => {
				const leaf = localFile(file, specifier);
				if (
					!leaf ||
					known.has(leaf) ||
					selectedInPlace!.has(fs.realpathSync(leaf)) ||
					ts.findConfigFile(path.dirname(leaf), ts.sys.fileExists) !== rootProject
				)
					return;
				return bind(leaf, fs.readFileSync(leaf, 'utf8'));
			});
			// The hook needs the same client and server compiler as its caller.
			const output = file.slice(0, -3) + '.octane.tsrx';
			if (code && !checkHelper(output, code)) {
				generatedHelpers.set(output, code);
				return { from: relativeImport(from, output) };
			}
		}
		return hook;
	}
	const checkedHelpers = new Map<string, { code: string; state: AdapterState; error?: string }>();
	const generatedHelpers = new Map<string, string>();
	const svgHelpers = new Set<string>();
	const svgHelper = path.join(helperDir, 'octane-path-svg.ts');
	// Null marks unsupported geometry. A parsed asset records whether its root declares xmlns.
	const svgAssets = new Map<string, boolean | null>();
	const svgNamespaceWarnings = new Set<string>();
	let svgHelperCode: string | undefined;
	function nativeSvgModule(asset: string, errors: Set<string>, color?: string): string | null {
		if (
			!asset.startsWith(root + path.sep) ||
			asset.split(path.sep).includes('node_modules') ||
			/[!%?#]/.test(path.relative(root, asset))
		)
			return null;
		let hasXmlns = svgAssets.get(asset);
		if (hasXmlns === undefined) {
			const stat = fs.lstatSync(asset, { throwIfNoEntry: false });
			const svg =
				stat?.isFile() &&
				fs.realpathSync(asset) === path.join(fs.realpathSync(root), path.relative(root, asset))
					? parseStaticSvg(fs.readFileSync(asset, 'utf8'))
					: null;
			hasXmlns = svg ? Object.hasOwn(svg.root, 'xmlns') : null;
			svgAssets.set(asset, hasXmlns);
		}
		if (hasXmlns === null) return null;
		svgHelperCode ??=
			fs.readFileSync(new URL('../templates/octane-path-svg.ts', import.meta.url), 'utf8') +
			'\n' +
			fs.readFileSync(new URL('../src/path-svg.ts', import.meta.url), 'utf8');
		const sidecar = asset + (color ? '.octane-color-' + color.slice(2) : '.octane') + '.ts';
		const code =
			'import source from ' +
			JSON.stringify('./' + path.basename(asset) + '?raw') +
			';\n' +
			'import { pathSvg } from ' +
			JSON.stringify(relativeTsImport(sidecar, svgHelper)) +
			';\n\nexport default pathSvg(source' +
			(color ? ', ' + JSON.stringify('color:var(' + color + ')') : '') +
			');\n';
		let conflict: string | undefined;
		try {
			conflict = checkHelper(svgHelper, svgHelperCode, 'SVG') || checkHelper(sidecar, code, 'SVG');
		} catch (error) {
			if (!color || (error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw error;
			conflict = 'The SVG adapter path is too long: ' + path.relative(root, sidecar);
		}
		if (conflict) {
			errors.add(conflict);
			return null;
		}
		generatedHelpers.set(svgHelper, svgHelperCode);
		generatedHelpers.set(sidecar, code);
		svgHelpers.add(svgHelper);
		svgHelpers.add(sidecar);
		if (hasXmlns) svgNamespaceWarnings.add(asset);
		return sidecar;
	}
	function pathSvgAdapter(file: string, specifier: string, errors: Set<string>, color?: string) {
		if (
			(config?.jsxImportSource && config.jsxImportSource !== 'react') ||
			config?.jsxFactory ||
			config?.jsxFragmentFactory ||
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject
		)
			return null;
		const asset = svgAsset(root, path.dirname(file), specifier, config);
		const sidecar = asset && nativeSvgModule(asset, errors, color);
		return sidecar ? relativeTsImport(file, sidecar) : null;
	}
	let storeTemplates: ReadonlyMap<string, string> | undefined;
	function checkHelper(output: string, code: string, kind = 'workspace hook') {
		const cached = checkedHelpers.get(output);
		if (cached)
			return cached.code === code
				? cached.error
				: 'Two generated adapters need different code at ' + path.relative(root, output);
		const name = path.relative(root, output);
		const ownerOf = (file: string) => owners.has(outputKey(file));
		// Bundlers can prefer a JavaScript or JSX sibling over our extensionless .ts import.
		const shadowed =
			output.endsWith('.ts') &&
			['', '.js', '.jsx', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.tsrx'].some((ext) => {
				const sibling = output.slice(0, -3) + ext;
				return ownerOf(sibling) || fs.lstatSync(sibling, { throwIfNoEntry: false });
			});
		const state: AdapterState =
			shadowed || ownerOf(output)
				? { kind: 'conflict' }
				: inspectAdapter(output, code, output === svgHelper ? PREVIOUS_SVG_HASHES : undefined);
		let error: string | undefined;
		if (state.kind === 'conflict') {
			error = 'The ' + kind + ' adapter path is occupied: ' + name;
		} else {
			const rejected = output.endsWith('.tsrx')
				? compile(compiler!, code, output, true).some((d) => d.severity === 'error')
				: ts
						.transpileModule(code, {
							fileName: output,
							reportDiagnostics: true,
							compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
						})
						.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error);
			if (rejected) error = 'The target compiler rejected the ' + kind + ' adapter: ' + name;
		}
		checkedHelpers.set(output, { code, state, error });
		return error;
	}
	function selectedContextReexport(file: string, name: string): boolean {
		const seen = new Set<string>();
		for (;;) {
			const selected = exports.get(file);
			if (
				!selected ||
				seen.has(file) ||
				!isPlainFile(file) ||
				ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject
			)
				return false;
			const hasContext = selected.contexts.includes(name);
			if (!hasContext && !selected.reexports.length) return false;
			// TypeScript's source lookup omits these competing bundler targets.
			const stem = file.slice(0, -path.extname(file).length);
			if (['.json', '.tsrx'].some((ext) => fs.lstatSync(stem + ext, { throwIfNoEntry: false })))
				return false;
			const source = fs.readFileSync(file, 'utf8');
			if (hasContext)
				return installedReact(file) && retainedReactContextExports(file, source).has(name);
			seen.add(file);
			const { statements } = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
			const [statement] = statements;
			// A pure named forwarding module has no competing value export.
			if (
				statements.length !== 1 ||
				!ts.isExportDeclaration(statement) ||
				statement.isTypeOnly ||
				statement.attributes ||
				!statement.exportClause ||
				!ts.isNamedExports(statement.exportClause) ||
				!statement.moduleSpecifier ||
				!ts.isStringLiteral(statement.moduleSpecifier)
			)
				return false;
			const specifier = statement.moduleSpecifier.text;
			if (!/^\.{1,2}\//.test(specifier) || /[!%?#\\]/.test(specifier)) return false;
			const bindings = statement.exportClause.elements.filter(
				(element) => !element.isTypeOnly && element.name.text === name,
			);
			if (bindings.length !== 1) return false;
			const next = localFile(file, specifier, true);
			const direct = path.resolve(path.dirname(file), specifier);
			if (!next || (next !== direct && next !== direct + path.extname(next))) return false;
			file = next;
			name = (bindings[0].propertyName ?? bindings[0].name).text;
		}
	}
	const results: FileResult[] = [];
	const storeHookComponents = new Map<string, Map<string, string>>();
	if (options.svgPaths && target === 'tsrx') {
		// Explicit SVG inputs prepare a native component even if a caller's renderer is unknown.
		// Directory scans still generate components only for verified JSX uses.
		for (const entry of new Set(
			paths.filter((name) => /\.svg$/i.test(name)).map((name) => path.resolve(name)),
		)) {
			if (fs.lstatSync(entry).isDirectory()) continue;
			const errors = new Set<string>();
			if (nativeSvgModule(entry, errors)) continue;
			const file = unchangedFile(path.relative(root, entry), '', {
				rule: 'svg-paths',
				severity: 'error',
				line: 1,
				message:
					[...errors].join('; ') ||
					'Cannot generate a native SVG component for this asset. Expected supported static SVG geometry inside the project.',
			});
			if (write) return blockedWrite(root, file, compiler?.from);
			results.push(file);
		}
	}

	for (const file of files) {
		const conflict = conflicts.get(file);
		if (conflict) {
			results.push(conflict);
			continue;
		}
		const source = fs.readFileSync(file, 'utf8');
		const extra: Note[] = [];
		const reactStoreComponents = new Map<string, boolean>();
		let installedClsx: boolean | undefined;
		let reactJsx: boolean | undefined;
		const isContext: NonNullable<TransformOptions['isContext']> = (
			specifier,
			name,
			local,
			attributed,
		) => {
			if (!specifier.startsWith('.')) {
				if (
					!contextPaths.length ||
					!esmContextProject ||
					ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject
				)
					return null;
				const matches = contextPaths.filter(({ parts: [start, end] }) =>
					end === undefined
						? specifier === start
						: specifier.startsWith(start) && specifier.endsWith(end),
				);
				if (!matches.length) return null;
				const typed = typedFile(file, specifier);
				const source = localFile(file, specifier, true);
				const selected = typed ? exports.get(typed) : undefined;
				const sameProject =
					source && ts.findConfigFile(path.dirname(source), ts.sys.fileExists) === rootProject;
				if (!attributed && sameProject && exportsConstObject(source, name)) return false;
				const direct = !!selected?.contexts.includes(name);
				if (
					direct &&
					!attributed &&
					sameProject &&
					source === typed &&
					matches.length === 1 &&
					matches[0].targets.length === 1 &&
					selectedContextReexport(source, name)
				)
					return true;
				const retained =
					sameProject &&
					!selected &&
					installedReact(source) &&
					retainedReactContextExports(source, fs.readFileSync(source, 'utf8')).has(name);
				const namedContext = (name === 'default' ? local : name).endsWith('Context');
				return direct ||
					retained ||
					(!!source && namedContext) ||
					(!!selected &&
						selected.reexports.length > 0 &&
						!!source &&
						selectedContextReexport(source, name))
					? 'review-alias'
					: selected || namedContext
						? false
						: null;
			}
			const target = resolveModule(file, specifier, known);
			if (target) return contextsOf(target.file).has(name);
			if (
				!name.endsWith('Context') ||
				!esmContextProject ||
				ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject
			)
				return null;
			const source = localFile(file, specifier, true);
			if (!source) return null;
			const direct = path.resolve(path.dirname(file), specifier);
			// A bundler can load a sibling file ahead of TypeScript's directory index.
			return (source === direct || source === direct + path.extname(source)) &&
				ts.findConfigFile(path.dirname(source), ts.sys.fileExists) === rootProject &&
				exportsConstObject(source, name)
				? false
				: null;
		};
		const matchesExport = (
			index: Map<string, Set<string>>,
			binding: { module: string; imported: string },
		) => {
			const to = resolveRename(file, binding.module);
			return Boolean(
				to?.startsWith('.') &&
				index.get(path.resolve(path.dirname(file), to))?.has(binding.imported),
			);
		};
		let types: TransformOptions['types'];
		let intl =
			target === 'tsrx' && reactCompat && source.includes('react-intl')
				? intlPath(file)
				: undefined;
		const storeErrors = new Set<string>();
		const svgErrors = new Set<string>();
		let originalReact: boolean | undefined;
		const resolveStoreHook: TransformOptions['resolveStoreHook'] =
			!planStoreHook || !renames.has(file)
				? undefined
				: (module, name, safeUses) => {
						if (!unportedName(module, file)) return null;
						const plan = planStoreHook(module, name, file)?.plan;
						if (
							!plan ||
							!safeUses(
								(source, name, selection) => {
									if (selection)
										return changedJsxExport(file, source, name, selection) ? 'opaque' : false;
									const input = inputFactory(file, source, name, plan.isSharedExport);
									if (!input) return false;
									if ('opaque' in input) return 'opaque';
									return plan.isSharedExport(input.module, input.name, input.from);
								},
								(source, name) =>
									!resolveRename(file, source) &&
									catalogName(source) === null &&
									(originalReact ??=
										ts.findConfigFile(path.dirname(file), ts.sys.fileExists) === rootProject &&
										!!originalModule(file, 'react')) &&
									helperFunction(file, source, name),
								(source, name) => retainedStoreArgument(file, source, name),
							)
						)
							return null;
						storeTemplates ??= new Map([
							[
								storeBridge,
								fs.readFileSync(
									new URL('../templates/octane-store-context.tsrx', import.meta.url),
									'utf8',
								),
							],
							[
								storeSlots,
								fs.readFileSync(
									new URL('../templates/octane-store-hooks.ts', import.meta.url),
									'utf8',
								),
							],
						]);
						const helpers = new Map([...plan.files, ...storeTemplates]);
						for (const [output, code] of helpers) {
							const error = checkHelper(output, code);
							if (error) {
								storeErrors.add(error);
								return null;
							}
						}
						for (const [output, code] of helpers) generatedHelpers.set(output, code);
						const relative = path
							.relative(path.dirname(file), plan.entry)
							.split(path.sep)
							.join('/')
							.replace(/\.ts$/, '');
						return { from: relative.startsWith('.') ? relative : './' + relative, name: plan.name };
					};
		let originalSvgServer: boolean | undefined;
		const svgAdapter =
			options.svgPaths && renames.has(file)
				? (specifier: string, color?: string) => pathSvgAdapter(file, specifier, svgErrors, color)
				: undefined;
		const transform = (
			notes = extra,
			retry?: 'effectReceivers' | 'effectProperties' | 'effectSnapshots' | 'linkedState',
		) =>
			transformModule(source, file, {
				captureEffectReceivers:
					retry === 'effectReceivers' ||
					retry === 'effectProperties' ||
					retry === 'effectSnapshots',
				snapshotEffectProperties: retry === 'effectProperties',
				captureEffectHelpers: retry === 'effectProperties' && installedReact(file),
				captureEffectSnapshots: retry === 'effectSnapshots',
				linkRenderState: retry === 'linkedState' && installedReact(file),
				target,
				reactIntlAdapter: intl,
				forwardedText: (module, name, prop, ordinaryCaller, through) =>
					forwardedProp(
						file,
						module,
						name,
						prop,
						through ? 'forwarded-text' : 'text',
						ordinaryCaller,
					),
				resolveStoreHook,
				retainedRegistry:
					files.length === 1 && /\.tsx?$/.test(file) && esmContextProject
						? (specifier) => {
								if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;
								const registry = localFile(file, specifier, true);
								if (!registry || known.has(registry)) return;
								const request = path.resolve(path.dirname(file), specifier);
								if (registry !== request && registry !== request + path.extname(registry)) return;
								if (ts.findConfigFile(path.dirname(registry), ts.sys.fileExists) === rootProject)
									return program?.getSourceFile(
										strictConfig?.preserveSymlinks === true ? registry : proofPath(registry),
									);
							}
						: undefined,
				get originalReact() {
					return installedReact(file);
				},
				retainedReactBridgeComponent: (bridge, module, name) => {
					if (
						!reactCompat ||
						!module.startsWith('.') ||
						!module.endsWith('.tsx') ||
						bindingOptions(file)?.rootDirs?.length ||
						bindingOptions(file)?.moduleSuffixes?.some(Boolean) ||
						resolveRename(file, module) ||
						!originalOctaneBridge(file, bridge) ||
						!originalReactEntry(file, 'react', bindingOptions(file))
					)
						return false;
					const owner = localFile(file, module, true);
					if (!owner?.endsWith('.tsx') || owner !== path.resolve(path.dirname(file), module))
						return false;
					const stat = fs.lstatSync(owner, { throwIfNoEntry: false });
					if (
						!stat?.isFile() ||
						stat.nlink !== 1 ||
						known.has(owner) ||
						!automaticReactJsx(owner) ||
						!originalReactEntry(owner, 'react/jsx-runtime')
					)
						return false;
					// An alternate spelling or parent symlink can reach a selected source.
					selectedRealpaths ??= new Set(files.map((file) => fs.realpathSync.native(file)));
					if (selectedRealpaths.has(fs.realpathSync.native(owner))) return false;
					const source = fs.readFileSync(owner, 'utf8');
					return (
						/^\s*\/\*\*\s*@jsxImportSource\s+react\s*\*\//.test(source) &&
						directReactExports(owner, source).intrinsics.has(name)
					);
				},
				originalReactServerEntry: (module) =>
					originalReactEntry(file, module, bindingOptions(file)) &&
					originalOctaneBridge(file, 'octane/server'),
				initializerResourceHint: renames.has(file)
					? (module, name, retainedOnly) =>
							initializerResourceHint(file, module, name, retainedOnly)
					: undefined,
				originalIntlFactory: () => originalIntlFactory(file),
				localReactHook: renames.has(file)
					? (module, name, nativeOnly) => localReactHook(file, module, name, nativeOnly)
					: undefined,
				localReactTemplateComponent: renames.has(file)
					? (module, name) => localReactTemplateComponent(file, module, name)
					: undefined,
				localReactClass: renames.has(file)
					? (module, name) => localReactClass(file, module, name)
					: undefined,
				forwardedClassChild: renames.has(file)
					? (module, name) => forwardedProp(file, module, name, 'children', 'render', true)
					: undefined,
				localReactContext: renames.has(file)
					? (module, name, member) => localReactContext(file, module, name, member)
					: undefined,
				localReactRootComponent: renames.has(file)
					? (module, name) => {
							const hook = localReactHook(file, module, name, false);
							if (
								typeof hook === 'string' &&
								hook !== 'useEffect' &&
								hook !== 'useEffectEvent' &&
								installedReact(file, 'react-dom') &&
								originalModule(file, 'react-dom/client')
							)
								return hook;
						}
					: undefined,
				strong,
				strictNullChecks: strictConfig !== null,
				get types() {
					return (types ??= typesOf(file));
				},
				resolveSpecifier: (specifier) =>
					resolveRename(file, specifier) ??
					resolveBinding(specifier, file, bindingProject, packages, notes),
				bindingExports: (from, to) => bindingExports(file, from, to),
				recordBindingRewrite: (from, to) => packages.set(from, to),
				isContext,
				elementChild: !elementExports.size
					? undefined
					: (binding) => {
							if (typeof binding === 'number')
								return (
									exports.get(file)?.elementChildren?.some((x) => x.start === binding) ?? false
								);
							if (binding.module.startsWith('.')) return matchesExport(elementExports, binding);
							if (ts.findConfigFile(path.dirname(file), ts.sys.fileExists) !== rootProject)
								return false;
							const match = renamed(file, binding.module);
							const output = match && renames.get(match.file);
							return output && elementExports.get(output)?.has(binding.imported)
								? 'review-alias'
								: false;
						},
				descriptorChild: descriptorExports.size
					? (binding) => matchesExport(descriptorExports, binding)
					: undefined,
				unported: (specifier) => unportedName(specifier, file),
				reactCompat,
				get reactCompatInline() {
					const dir = path.dirname(file);
					if (!inlineCompatDirs.has(dir))
						inlineCompatDirs.set(dir, supportsInlineReactCompat(file));
					return inlineCompatDirs.get(dir);
				},
				forwardedRender:
					options.svgPaths && renames.has(file)
						? (module, name, prop, depth) =>
								forwardedProp(file, module, name, prop, 'render', true, depth)
						: undefined,
				get automaticReactJsx() {
					return (reactJsx ??=
						!/@jsx(?:ImportSource|Runtime|Frag)?\b/i.test(source) &&
						automaticReactJsx(file) &&
						!!originalModule(file, 'react/jsx-runtime') &&
						installedReact(file));
				},
				get installedClsx() {
					if (installedClsx === undefined) {
						const target = originalModule(file, 'clsx');
						installedClsx =
							target?.packageId?.name === 'clsx' &&
							fs.realpathSync(target.resolvedFileName).split(path.sep).includes('node_modules');
					}
					return installedClsx;
				},
				cssModuleFile: (specifier) => {
					if (!/^\.\.?\/[^!%?#\\]+\.module\.css$/.test(specifier)) return;
					const sheet = path.resolve(path.dirname(file), specifier);
					if (!ts.sys.fileExists(sheet)) return;
					const real = fs.realpathSync(sheet);
					return real.endsWith('.module.css') ? real : undefined;
				},
				pathSvgAdapter: svgAdapter,
				get originalSvgServer() {
					return (originalSvgServer ??=
						!!svgAdapter &&
						originalOctaneRuntime(file, 'octane/server', bindingOptions(file)) &&
						originalOctaneRuntime(svgHelper, 'octane', bindingOptions(svgHelper)));
				},
				fixedColorSvgAdapter: svgAdapter,
				reactStoreComponent: (specifier) => {
					if (!reactStoreComponents.has(specifier))
						reactStoreComponents.set(specifier, reactStoreComponent(file, specifier));
					return reactStoreComponents.get(specifier)!;
				},
			});
		if (intl && adapterError) {
			// Public utilities such as defineMessages can stay on React Intl without a helper.
			const needsAdapter = transform([]).rules['react-intl'];
			intl = undefined;
			if (needsAdapter) {
				const note: Note = {
					rule: 'react-intl',
					line: 1,
					severity: 'error',
					message: write ? adapterError + ' No changes were written.' : adapterError,
				};
				if (write) {
					return blockedWrite(
						root,
						unchangedFile(path.relative(root, file), source, note),
						compiler?.from,
					);
				}
				extra.push(note);
			}
		}
		const result = transform();
		if (result.exports.storeHookComponents)
			storeHookComponents.set(file, new Map(result.exports.storeHookComponents));
		const blockedTransform = result.notes.find(
			(note) =>
				note.rule === BUFFERED_SSR_OPTIONS ||
				note.rule === BUFFERED_SSR_REACT_COMPONENT ||
				note.rule === MAP_PARAMETER_WRITE ||
				note.rule === MAP_PARAMETER_TDZ ||
				note.rule === MAP_CALLBACK_SCOPE ||
				note.rule === CONTEXT_ALIAS ||
				note.rule === CONTEXT_PROVIDER_GETTER ||
				note.rule === INTL_PROVIDER_DEFAULTS ||
				note.rule === ELEMENT_CHILD_ALIAS ||
				note.rule === REACT_TYPE_PROJECTION ||
				note.rule === MOTION_PRESENCE_OWNER ||
				note.rule === RETAINED_REGISTRY_BOUNDARY ||
				note.rule === RETAINED_WORKSPACE_HOOK,
		);
		if (write && blockedTransform)
			return blockedWrite(
				root,
				unchangedFile(path.relative(root, file), source, blockedTransform),
				compiler?.from,
			);
		for (const message of [...storeErrors, ...svgErrors]) {
			const note: Note = {
				rule: svgErrors.has(message) ? 'svg-paths' : 'store-hook',
				line: 1,
				severity: 'error',
				message: write ? message + '. No changes were written.' : message,
			};
			if (write)
				return blockedWrite(
					root,
					unchangedFile(path.relative(root, file), source, note),
					compiler?.from,
				);
			extra.push(note);
		}
		if (result.rules['store-hook'])
			extra.push({
				rule: 'store-hook',
				line: 1,
				severity: 'info',
				message:
					'React-hosted consumers inherit their store context. At a standalone Octane root, supply the active context and value with NativeStoreProvider.',
			});

		for (const port of result.unported) {
			const entry = missing.get(port.name) ?? {
				name: port.name,
				modules: 0,
				islands: 0,
				blocked: 0,
			};
			entry.modules++;
			entry.islands += port.islands;
			entry.blocked += port.blocked;
			missing.set(port.name, entry);
		}
		const output = renames.get(file) ?? file;
		let code = result.code;
		let isStrong: boolean | null = null;
		let strongFixes: string[] = [];
		let diagnostics: FileResult['diagnostics'] = [];
		if (compiler && result.changed) {
			if (strong && result.template) {
				const strengthened = strengthen(compiler, code, output, {
					force: options.forceStrong,
					withEffectReceivers: () => transform([], 'effectReceivers').code,
					withEffectProperties: () => transform([], 'effectProperties').code,
					withEffectSnapshots: () => transform([], 'effectSnapshots').code,
					withLinkedState: () => transform([], 'linkedState').code,
				});
				code = strengthened.code;
				isStrong = strengthened.strong;
				strongFixes = strengthened.fixed;
				if (!strengthened.strong) diagnostics.push(...strengthened.blockers);
			}
			if (verify && isCompiled(output, code))
				diagnostics.push(...compile(compiler, code, output, isStrong === true));
		}
		results.push({
			file: path.relative(root, file),
			output: path.relative(root, output),
			changed: result.changed || output !== file,
			rules: result.rules,
			notes: [...result.notes, ...extra],
			strong: isStrong,
			strongFixes,
			diagnostics: dedupe(diagnostics),
			code,
		});
	}

	// TSRX written for React (`@tsrx/react`) is a dialect the TypeScript
	// parser cannot read, so it is reported rather than skipped silently.
	for (const file of paths.flatMap((entry) => collect(path.resolve(entry), isTsrx))) {
		const source = fs.readFileSync(file, 'utf8');
		const react = /^import\b[^;]*?\bfrom\s+['"]react(?:-dom)?(?:\/[^'"]*)?['"]/m.exec(source);
		if (!react || /\bfrom\s+['"]octane(?:\/[^'"]*)?['"]/.test(source)) continue;
		results.push(
			unchangedFile(path.relative(root, file), source, {
				rule: 'tsrx-react',
				severity: 'error',
				line: source.slice(0, react.index).split('\n').length,
				message:
					'This is TSRX written for React (`@tsrx/react`), which the codemod cannot read. Port it by hand: its templates are already TSRX, but its React imports and APIs need the changes the codemod makes to TSX.',
			}),
		);
	}

	// Configs and scripts name modules by path too, such as Vite's
	// `server.warmup.clientFiles`, including those outside the migrated paths.
	const byFile = new Map(results.map((result) => [path.join(root, result.file), result]));
	// React executes imported island components with their original module dependencies.
	const edited = new Set(results.filter((r) => r.changed).map((r) => path.join(root, r.file)));
	const inspected = new Set<string>();
	let physicalEdits: Map<string, FileResult[]> | undefined;
	let islandConflict: FileResult | undefined;
	function originalOctaneBridge(file: string, specifier: string) {
		const installed = readInstalled(path.dirname(file), 'octane');
		const module = originalModule(file, specifier, bindingOptions(file));
		return (
			installed?.manifest.name === 'octane' &&
			module?.packageId?.name === 'octane' &&
			fs.realpathSync(module.resolvedFileName).startsWith(fs.realpathSync(installed.dir) + path.sep)
		);
	}
	function originalOctaneRuntime(
		file: string,
		specifier: 'octane' | 'octane/server',
		options = config,
	) {
		const installed = readInstalled(path.dirname(file), 'octane');
		const module = originalModule(file, specifier, options);
		const adapterRuntime = readInstalled(helperDir, 'octane');
		if (
			installed?.manifest.name !== 'octane' ||
			module?.packageId?.name !== 'octane' ||
			!adapterRuntime
		)
			return false;
		try {
			const source = fs.realpathSync(module.resolvedFileName);
			const directory = fs.realpathSync(installed.dir) + path.sep;
			if (fs.realpathSync(adapterRuntime.dir) + path.sep !== directory) return false;
			const targets = runtimeTargets(specifier, source, file);
			return (
				source.startsWith(directory) &&
				targets.length > 0 &&
				targets.every((target) => fs.realpathSync(target).startsWith(directory))
			);
		} catch {
			return false;
		}
	}
	/** A warning at a standalone root rendering a migrated component that calls a store hook. */
	function storeRootNote(
		file: string,
		{ module, name, line }: { module: string; name: string; line: number },
		server: boolean,
	): Note | undefined {
		const leaf = renamed(file, module)?.file;
		const hook =
			leaf === path.resolve(path.dirname(file), module)
				? storeHookComponents.get(leaf)?.get(name)
				: undefined;
		if (!hook) return;
		const component = name === 'default' ? 'default export' : name;
		return {
			rule: 'store-hook',
			severity: 'warning',
			line,
			message: server
				? `If this server call runs standalone and reaches the migrated ${component}'s store hook ${hook}, it may need NativeStoreProvider with its original store context and value.`
				: `If the migrated ${component}'s store hook ${hook} reads context, this standalone Octane root needs NativeStoreProvider with its original store context and value.`,
		};
	}
	function originalReactEntry(file: string, name: string, options = config) {
		const packageRoot = packageName(name);
		const types = originalModule(file, name, options)?.packageId?.name;
		if (types !== packageRoot && types !== `@types/${packageRoot}`) return false;
		const installed = readInstalled(path.dirname(file), packageRoot);
		try {
			return (
				installed?.manifest.name === packageRoot &&
				fs
					.realpathSync(createRequire(file).resolve(name))
					.startsWith(fs.realpathSync(installed.dir) + path.sep)
			);
		} catch {
			return false;
		}
	}
	const reverseIslands = new Map<string, ReadonlySet<string>>();
	const templateExports = new Map<string, Set<string>>();
	function hasTemplateExport(file: FileResult, name: string) {
		let names = templateExports.get(file.output);
		if (!names) {
			names = new Set();
			const { program, errors } = parseSync(file.output, file.code);
			if (program && !errors.length) {
				let defaultLocal: string | undefined;
				const templateLocals = new Set<string>();
				const isTemplateBody = (body: unknown) => isRecord(body) && body.type === 'JSXCodeBlock';
				// The TSRX parser does not expose the type-only flag on local export lists.
				const scanner = ts.createScanner(
					ts.ScriptTarget.Latest,
					true,
					ts.LanguageVariant.JSX,
					file.code,
				);
				for (const statement of program.body) {
					const defaultExport = statement.type === 'ExportDefaultDeclaration';
					let fn =
						defaultExport || statement.type === 'ExportNamedDeclaration'
							? statement.declaration
							: statement;
					if (defaultExport) {
						while (fn?.type === 'ParenthesizedExpression') fn = fn.expression;
						if (fn?.type === 'Identifier') defaultLocal = fn.name;
					} else if (
						statement.type === 'ExportNamedDeclaration' &&
						!statement.source &&
						statement.specifiers.length
					) {
						scanner.setTextPos(statement.start);
						scanner.scan();
						const typeOnly = scanner.scan() === ts.SyntaxKind.TypeKeyword;
						for (const specifier of statement.specifiers) {
							if (
								!typeOnly &&
								(specifier.exported.type === 'Identifier'
									? specifier.exported.name === 'default'
									: specifier.exported.value === 'default') &&
								specifier.local.type === 'Identifier' &&
								specifier.start === specifier.local.start
							)
								defaultLocal = specifier.local.name;
						}
					}
					if (fn?.type === 'FunctionDeclaration' && isTemplateBody(fn.body)) {
						if (defaultExport) names.add('default');
						else if (fn.id) names.add(fn.id.name);
					} else if (
						defaultExport &&
						fn?.type === 'ArrowFunctionExpression' &&
						isTemplateBody(fn.body)
					) {
						names.add('default');
					} else if (fn?.type === 'VariableDeclaration' && fn.kind === 'const') {
						for (const declaration of fn.declarations) {
							if (
								declaration.id.type === 'Identifier' &&
								declaration.init?.type === 'ArrowFunctionExpression' &&
								isTemplateBody(declaration.init.body)
							)
								templateLocals.add(declaration.id.name);
						}
					}
				}
				if (
					defaultLocal !== undefined &&
					(names.has(defaultLocal) || templateLocals.has(defaultLocal))
				)
					names.add('default');
			}
			templateExports.set(file.output, names);
		}
		return names.has(name);
	}
	const jsxFactories = new Map<string, ReadonlySet<string>>();
	const renamedJsx = [...renames.keys()].some((file) => file.endsWith('.tsx'));
	const namedReexports = new Map<string, Map<string, { module: string; name: string }>>();
	function canResolveExtensionlessJsx(specifier: string) {
		return (
			/^\.{1,2}\//.test(specifier) &&
			!/[!%?#\\]/.test(specifier) &&
			!/\.(?:[cm]?[jt]sx?|tsrx)$/.test(specifier) &&
			(config?.moduleResolution === undefined ||
				config.moduleResolution === ts.ModuleResolutionKind.Bundler) &&
			!config?.rootDirs &&
			!config?.moduleSuffixes?.some(Boolean)
		);
	}
	function isExtensionlessJsxTarget(file: string, original: string) {
		return file.endsWith('.tsx') && unambiguousJsxPath(file, original) && isPlainFile(file);
	}
	function retainedJsxTarget(from: string, specifier: string, name: string) {
		if (
			!/^\.{1,2}\//.test(specifier) ||
			/[!%?#\\]/.test(specifier) ||
			config?.rootDirs ||
			config?.moduleSuffixes?.some(Boolean)
		)
			return;
		const direct = (issuer: string, spec: string) => {
			if (!/^\.{1,2}\//.test(spec) || /[!%?#\\]/.test(spec)) return;
			const original = path.resolve(path.dirname(issuer), spec);
			const resolved = renamed(issuer, spec);
			if (!resolved?.file.endsWith('.tsx') || !isPlainFile(resolved.file)) return;
			if (resolved.file === original && spec.endsWith('.tsx')) return resolved.file;
			if (spec.endsWith('.js') && resolved.file === original.slice(0, -3) + '.tsx') {
				if (!fs.lstatSync(original, { throwIfNoEntry: false }) && !hasModuleSibling(resolved.file))
					return resolved.file;
			} else if (unambiguousJsxPath(resolved.file, original)) return resolved.file;
		};
		const leaf = direct(from, specifier);
		if (leaf) return { file: leaf, name, indirect: false };
		const barrel = localFile(from, specifier);
		const original = path.resolve(path.dirname(from), specifier);
		const substituted = specifier.endsWith('.js')
			? original.slice(0, -3) + '.ts'
			: original + '.ts';
		if (
			!barrel ||
			!(barrel === original || (barrel === substituted && !hasModuleSibling(barrel))) ||
			!isPlainFile(barrel) ||
			ts.findConfigFile(path.dirname(barrel), ts.sys.fileExists) !== rootProject
		)
			return;
		let exports = namedReexports.get(barrel);
		if (!exports) {
			exports = new Map();
			const { statements } = ts.createSourceFile(
				barrel,
				fs.readFileSync(barrel, 'utf8'),
				ts.ScriptTarget.Latest,
			);
			for (const statement of statements) {
				if (
					!ts.isExportDeclaration(statement) ||
					statement.isTypeOnly ||
					statement.attributes ||
					!statement.moduleSpecifier ||
					!ts.isStringLiteral(statement.moduleSpecifier) ||
					!statement.exportClause ||
					!ts.isNamedExports(statement.exportClause)
				)
					continue;
				for (const binding of statement.exportClause.elements) {
					if (!binding.isTypeOnly)
						exports.set(binding.name.text, {
							module: statement.moduleSpecifier.text,
							name: (binding.propertyName ?? binding.name).text,
						});
				}
			}
			namedReexports.set(barrel, exports);
		}
		const exported = exports.get(name);
		const target = exported && direct(barrel, exported.module);
		if (target) return { file: target, name: exported.name, indirect: true };
	}
	const renameConflicts = new Map<string, string>();
	function checkLinkedRename(file: string, issuer: string) {
		const selected = linkedRename(file);
		if (selected && !renameConflicts.has(selected)) {
			renameConflicts.set(
				selected,
				`would leave a reference in ${path.relative(root, issuer)} pointing to its original name`,
			);
		}
	}
	const scanRename = (from: string, specifier: string, commonJs?: () => boolean) =>
		renamed(
			from,
			specifier,
			commonJs ? undefined : (winner) => checkLinkedRename(winner, from),
			(file) => {
				if (!renameConflicts.has(file)) {
					renameConflicts.set(
						file,
						file.endsWith('.tsx')
							? `supplies types for ${JSON.stringify(specifier)} in ${path.relative(root, from)}, where that JavaScript path exists on disk`
							: `is the JavaScript path for ${JSON.stringify(specifier)} in ${path.relative(root, from)}, where TypeScript resolves to a different file`,
					);
				}
			},
			commonJs,
		)?.specifier ?? null;
	function protectIslandModule(issuer: string, specifier: string, owner: string) {
		const file = ts.resolveModuleName(
			specifier,
			issuer,
			{ moduleResolution: ts.ModuleResolutionKind.Bundler, ...bindingOptions(issuer) },
			ts.sys,
		).resolvedModule?.resolvedFileName;
		if (!file || /\.d\.[cm]?ts$/.test(file) || !SOURCE.test(file)) return;
		const physical = fs.realpathSync(file);
		if (inspected.has(physical)) return;
		inspected.add(physical);
		// A workspace import and an explicitly selected path may reach the same file through different links.
		if (!physicalEdits) {
			physicalEdits = new Map();
			for (const selected of edited) {
				const real = fs.realpathSync(selected);
				const group = physicalEdits.get(real) ?? [];
				group.push(byFile.get(selected)!);
				physicalEdits.set(real, group);
			}
		}
		for (const result of physicalEdits.get(physical) ?? []) {
			const note: Note = {
				rule: 'react-compat',
				severity: 'error',
				line: 1,
				message: `Keep ${result.file} in React: the authored React island in ${path.relative(root, owner)} uses its original implementation. Exclude this module from the migration.`,
			};
			result.notes.push(note);
			if (write && !islandConflict)
				islandConflict = unchangedFile(result.file, fs.readFileSync(file, 'utf8'), note);
		}
		if (physical.split(path.sep).includes('node_modules')) return;
		for (const module of executableImports(
			file,
			fs.readFileSync(file, 'utf8'),
			!!bindingOptions(file)?.verbatimModuleSyntax,
		))
			protectIslandModule(file, module, owner);
	}
	const routesEntry = routerEntries?.[1];
	for (const file of edited.size || renames.size
		? new Set([...collect(root, (name) => SOURCE.test(name) || isTsrx(name)), ...files])
		: []) {
		const source = fs.readFileSync(file, 'utf8');
		if (edited.size && importsReactBridge(source)) {
			for (const module of await islandComponents(file, source, (spec) =>
				bindingProject.original(file, spec),
			))
				protectIslandModule(file, module, file);
		}
		if (islandConflict) return blockedWrite(root, islandConflict, compiler?.from);
		if (!renames.size || linkedRename(file) || conflicts.has(file)) continue;
		const result = byFile.get(file);
		const selected = renames.has(file);
		const serverBridge = 'octane/react/server';
		const originalHost = (bridge: 'octane/react' | 'octane/react/server') =>
			automaticReactJsx(file) &&
			originalOctaneBridge(file, bridge) &&
			originalReactEntry(file, 'react/jsx-runtime');
		const hasServerImport = source.includes(serverBridge);
		if (selected && result && (source.includes('octane/react') || source.includes('\\'))) {
			const imports = ts.preProcessFile(source).importedFiles;
			for (const bridge of [serverBridge, 'octane/react'] as const) {
				if (!imports.some(({ fileName }) => fileName === bridge) || !originalHost(bridge)) continue;
				const [edge] = hostedComponents(file, source, bridge, true);
				if (!edge) continue;
				const note: Note = {
					rule: 'react-compat',
					severity: 'error',
					line: edge.line,
					message:
						'Keep the authored OctaneCompat host in React. Exclude this module from the migration.',
				};
				if (write)
					return blockedWrite(root, unchangedFile(result.file, source, note), compiler?.from);
				result.notes.push(note);
				break;
			}
		}
		if (
			selected &&
			storeHookComponents.size &&
			result?.rules['server-render'] &&
			automaticReactJsx(file) &&
			originalReactEntry(file, 'react-dom/server') &&
			originalOctaneBridge(file, 'octane/server')
		) {
			for (const edge of reactServerComponents(
				file,
				source,
				(module) => originalReactEntry(file, module),
				true,
			)) {
				const note = storeRootNote(file, edge, true);
				if (note) result.notes.push(note);
			}
		}
		const paths = rewriteModulePaths(
			selected ? source : (result?.code ?? source),
			file,
			root,
			renames,
			scanRename,
			selected ? undefined : checkLinkedRename,
		);
		const retainedJsx =
			(paths || renamedJsx) && !known.has(file) && /\.[jt]sx$/.test(file) && source.includes('<');
		if (!paths && !retainedJsx) continue;
		const storeNotes: Note[] = result?.notes ?? [];
		if (
			paths &&
			storeHookComponents.size &&
			SOURCE.test(file) &&
			((source.includes('octane') &&
				(source.includes('createRoot') ||
					source.includes('hydrateRoot') ||
					(source.includes('octane/server') &&
						(source.includes('renderToString') || source.includes('renderToStaticMarkup'))))) ||
				source.includes('\\')) &&
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) === rootProject
		) {
			const originalRuntimes = new Map<'octane' | 'octane/server', boolean>();
			for (const edge of octaneRootComponents(file, source)) {
				const note = storeRootNote(file, edge, edge.runtime === 'octane/server');
				if (!note) continue;
				if (!originalRuntimes.has(edge.runtime))
					originalRuntimes.set(edge.runtime, originalOctaneRuntime(file, edge.runtime));
				if (originalRuntimes.get(edge.runtime)) storeNotes.push(note);
			}
		}
		if (selected) continue;
		const rules = paths ? { ...result?.rules, 'module-paths': paths.count } : {};
		const name = path.relative(root, file);
		const host: FileResult = result ?? {
			file: name,
			output: name,
			changed: !!paths,
			rules,
			notes: storeNotes,
			strong: null,
			strongFixes: [],
			diagnostics: [],
			code: paths?.code ?? source,
		};
		if (paths) {
			if (result) Object.assign(result, { code: paths.code, changed: true, rules });
			else results.push(host);
		}
		if (
			paths &&
			file === routesEntry &&
			originalReactEntry(file, '@react-router/dev/routes', bindingOptions(file))
		) {
			for (const { target, line } of registeredReactRoutes(file, source)) {
				const leaf = byFile.get(target);
				if (!renames.has(target) || !leaf || !hasTemplateExport(leaf, 'default')) continue;
				const note: Note = {
					rule: 'react-compat',
					severity: 'warning',
					line,
					message: `The React Router registration in ${name} points to ${leaf.file}. The standard React Router renderer cannot render its migrated Octane default export. Keep a React route component that owns an Octane boundary or use an Octane router.`,
				};
				host.notes.push(note);
				if (!leaf.notes.some((existing) => existing.message === note.message))
					leaf.notes.push({ ...note, line: 1 });
			}
		}
		if (
			paths &&
			!edited.has(file) &&
			!isTsrx(file) &&
			(source.includes('react-dom/client') || source.includes('\\')) &&
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) === rootProject &&
			originalReactEntry(file, 'react-dom/client')
		) {
			for (const edge of reactClientComponents(file, source, (module) =>
				module === 'react'
					? originalReactEntry(file, module)
					: automaticReactJsx(file) && originalReactEntry(file, module),
			)) {
				const explicit = edge.module.endsWith('.tsx');
				if (!explicit && !canResolveExtensionlessJsx(edge.module)) continue;
				const original = path.resolve(path.dirname(file), edge.module);
				const match = explicit
					? retainedJsxTarget(file, edge.module, edge.name)
					: renamed(file, edge.module);
				if (
					!match ||
					('indirect' in match && match.indirect) ||
					(explicit ? match.file !== original : !isExtensionlessJsxTarget(match.file, original)) ||
					!automaticReactJsx(match.file) ||
					!originalReactEntry(match.file, 'react/jsx-runtime')
				)
					continue;
				const leaf = byFile.get(match.file);
				if (!leaf?.output.endsWith('.tsrx')) continue;
				const { intrinsics, wrappers } = originalReactExports(match.file);
				if (
					(!intrinsics.has(edge.name) && !wrappers.has(edge.name)) ||
					!hasTemplateExport(leaf, edge.name)
				)
					continue;
				const note: Note = {
					rule: 'react-compat',
					severity: 'error',
					line: edge.line,
					message: `The retained React DOM client root in ${name} renders ${leaf.file}. Migrate the root too or keep this component in React.`,
				};
				if (write) return blockedWrite(root, unchangedFile(name, source, note), compiler?.from);
				host.notes.push(note);
				leaf.notes.push({ ...note, line: 1 });
			}
		}
		const retainedServer =
			paths && !isTsrx(file) && (source.includes('react-dom/server') || source.includes('\\'));
		const retainedElement =
			paths &&
			!known.has(file) &&
			file.endsWith('.ts') &&
			((source.includes('react') && source.includes('createElement')) || source.includes('\\'));
		if (
			!edited.has(file) &&
			(retainedJsx || retainedServer || retainedElement) &&
			ts.findConfigFile(path.dirname(file), ts.sys.fileExists) === rootProject
		) {
			const edges: (ReturnType<typeof retainedReactComponentReturns>[number] & {
				renderer: 'JSX' | 'server render' | 'createElement';
			})[] = [];
			if (retainedJsx && automaticReactJsx(file) && originalReactEntry(file, 'react/jsx-runtime'))
				for (const edge of retainedReactComponentReturns(file, source))
					edges.push({ ...edge, renderer: 'JSX' });
			if (retainedServer && originalReactEntry(file, 'react-dom/server'))
				for (const edge of reactServerComponents(file, source, (module) =>
					module === 'react'
						? installedReact(file)
						: automaticReactJsx(file) && originalReactEntry(file, module),
				))
					edges.push({ ...edge, renderer: 'server render' });
			if (retainedElement && installedReact(file))
				for (const edge of retainedReactElementReturns(file, source))
					edges.push({ ...edge, renderer: 'createElement' });
			let installedLazy: boolean | undefined;
			for (const edge of edges) {
				const factory = 'factory' in edge && edge.factory;
				const inferredServerPath =
					edge.renderer === 'server render' && !/\.[jt]sx$/.test(edge.module);
				if (inferredServerPath && !canResolveExtensionlessJsx(edge.module)) continue;
				const original = path.resolve(path.dirname(file), edge.module);
				const direct = edge.renderer === 'createElement' ? null : renamed(file, edge.module);
				const proven =
					edge.renderer === 'createElement' ||
					(edge.renderer === 'JSX' &&
						!factory &&
						!edge.lazy &&
						(!direct || /\.js$/.test(edge.module)))
						? retainedJsxTarget(file, edge.module, edge.name)
						: undefined;
				const match = proven ?? direct;
				if (!match || (edge.renderer === 'createElement' && proven?.indirect)) continue;
				const exportName = proven?.name ?? edge.name;
				const extensionlessServer =
					inferredServerPath && isExtensionlessJsxTarget(match.file, original);
				const explicit =
					match.file === original && (edge.renderer !== 'JSX' || /\.[jt]sx$/.test(edge.module));
				if (
					!explicit &&
					!extensionlessServer &&
					!proven &&
					(factory ||
						edge.renderer !== 'JSX' ||
						!/^\.{1,2}\//.test(edge.module) ||
						/[!%?#\\]/.test(edge.module) ||
						config?.rootDirs ||
						config?.moduleSuffixes?.some(Boolean) ||
						!unambiguousJsxPath(match.file, original))
				)
					continue;
				if (!automaticReactJsx(match.file) || !originalReactEntry(match.file, 'react/jsx-runtime'))
					continue;
				if (edge.lazy && !(installedLazy ??= originalReactEntry(file, 'react'))) continue;
				const leaf = byFile.get(match.file);
				if (!leaf?.output.endsWith('.tsrx')) continue;
				if (factory) {
					let names = jsxFactories.get(match.file);
					if (!names) {
						names = migratedJsxFactories(
							match.file,
							fs.readFileSync(match.file, 'utf8'),
							leaf.code,
						);
						jsxFactories.set(match.file, names);
					}
					if (!names.has(edge.name)) continue;
				} else {
					const originalExports = originalReactExports(match.file);
					if (edge.lazy && originalExports.mayExportThen) continue;
					if (!originalExports.intrinsics.has(exportName)) {
						const extensionlessJsx =
							edge.renderer === 'JSX' &&
							!!direct &&
							canResolveExtensionlessJsx(edge.module) &&
							isExtensionlessJsxTarget(match.file, original);
						const splitIntrinsicDefault =
							edge.renderer === 'createElement' &&
							exportName === 'default' &&
							originalExports.splitIntrinsicDefault;
						if (
							(!explicit &&
								!extensionlessServer &&
								!extensionlessJsx &&
								edge.renderer !== 'createElement') ||
							edge.lazy ||
							(!splitIntrinsicDefault && !originalExports.wrappers.has(edge.name)) ||
							!hasTemplateExport(leaf, edge.name)
						)
							continue;
					}
				}
				const note: Note = {
					rule: 'react-compat',
					severity: 'warning',
					line: edge.line,
					message: factory
						? `The retained React JSX in ${name} uses ${leaf.file}'s ${edge.name} as a JSX child. With standard package resolution, migrate the caller too or keep this factory in React.`
						: edge.renderer === 'JSX'
							? `The retained React JSX in ${name} renders ${leaf.file} ${edge.lazy ? 'through React.lazy' : proven?.indirect ? 'through a re-export' : 'directly'}. With standard package resolution, migrate the caller too or keep this component in React.`
							: edge.renderer === 'createElement'
								? `The retained React createElement call in ${name} uses ${leaf.file}. With standard package resolution, migrate the caller too or keep this component in React.`
								: `The retained React server render in ${name} imports ${leaf.file} directly. With standard package resolution, migrate the server entry too or keep this component in React.`,
				};
				host.notes.push(note);
				leaf.notes.push({ ...note, line: 1 });
			}
		}
		if (!paths) {
			if (host.notes.length && !result) results.push(host);
			continue;
		}
		if (!edited.has(file) && hasServerImport && originalHost(serverBridge)) {
			for (const edge of hostedComponents(file, source, serverBridge)) {
				const match = edge.module.startsWith('.') && renamed(file, edge.module);
				if (!match) continue;
				const leaf = byFile.get(match.file);
				if (!leaf?.output.endsWith('.tsrx')) continue;
				let names = reverseIslands.get(match.file);
				if (!names) {
					names = await reverseIslandExports(leaf.output, leaf.code, (module) =>
						originalOctaneBridge(match.file, module),
					);
					reverseIslands.set(match.file, names);
				}
				if (!names.has(edge.name)) continue;
				const note: Note = {
					rule: 'react-compat',
					severity: 'error',
					line: edge.line,
					message: `React SSR cannot render ${leaf.output} inside OctaneCompat because it returns a ReactCompat island.`,
				};
				if (write) return blockedWrite(root, unchangedFile(name, source, note), compiler?.from);
				host.notes.push(note);
				leaf.notes.push({
					...note,
					line: 1,
					message: `${note.message} Server host: ${name}:${edge.line}.`,
				});
			}
		}
	}

	const pages = await planEntryPages(
		root,
		paths.map((entry) => path.resolve(entry)),
		renames,
		checkLinkedRename,
	);
	for (const [file, reason] of renameConflicts) {
		const conflict = conflictFor(file, fs.readFileSync(file, 'utf8'), renames.get(file)!, reason);
		if (write) return blockedWrite(root, conflict, compiler?.from);
		byFile.get(file)?.notes.push(...conflict.notes);
	}
	const intlConsumer = results.find((file) => file.rules['react-intl']);
	const svg = generatedHelpers.has(svgHelper) && checkedHelpers.get(svgHelper);
	if (write) {
		const updates: {
			file: string;
			source: string;
			state: AdapterState;
			previous: readonly string[];
			rule: string;
		}[] = [];
		if (adapterState && adapterSource && intlConsumer)
			updates.push({
				file: adapter,
				source: adapterSource,
				state: adapterState,
				previous: PREVIOUS_INTL_HASHES,
				rule: 'react-intl',
			});
		if (svg)
			updates.push({
				file: svgHelper,
				source: svg.code,
				state: svg.state,
				previous: PREVIOUS_SVG_HASHES,
				rule: 'svg-paths',
			});
		// Check both shared helpers before writing either. Recheck again at publication.
		const conflict =
			updates.find(
				({ file, source, state, previous }) =>
					!canPublishAdapter(inspectAdapter(file, source, previous), state),
			) ??
			updates.find(
				({ file, source, state, previous }) => !publishAdapter(file, source, state, previous),
			);
		if (conflict) {
			const name = path.relative(root, conflict.file);
			return blockedWrite(
				root,
				unchangedFile(name, '', {
					rule: conflict.rule,
					severity: 'error',
					line: 1,
					message: `Cannot update ${name} because it changed during migration. No caller files were written.`,
				}),
				compiler?.from,
			);
		}
	}
	if (adapterState && adapterSource && intlConsumer) {
		if (adapterState.kind === 'missing' || adapterState.kind === 'previous') {
			results.push({
				file: adapterName,
				output: adapterName,
				changed: true,
				code: adapterSource,
				rules: { 'react-intl-adapter': 1 },
				notes:
					adapterState.kind === 'previous'
						? [
								{
									rule: 'react-intl-adapter',
									severity: 'info',
									line: 1,
									message:
										'Update the previously generated React Intl adapter at its existing path.',
								},
							]
						: [],
				diagnostics: [],
				strong: compiler ? true : null,
				strongFixes: [],
			});
		}
	}
	for (const [output, code] of generatedHelpers) {
		const { state } = checkedHelpers.get(output)!;
		if (state.kind !== 'missing' && state.kind !== 'previous') continue;
		const name = path.relative(root, output);
		if (write && output !== svgHelper) fs.writeFileSync(output, code, { flag: 'wx' });
		results.push({
			file: name,
			output: name,
			changed: true,
			code,
			rules: { [svgHelpers.has(output) ? 'svg-paths-adapter' : 'store-hook-adapter']: 1 },
			notes: [],
			diagnostics: [],
			strong: code.startsWith("'use strong'") ? true : null,
			strongFixes: [],
		});
	}
	for (const asset of svgNamespaceWarnings)
		results.push(
			unchangedFile(path.relative(root, asset), '', {
				rule: 'svg-paths',
				severity: 'warning',
				line: 1,
				message:
					'If the React SVG loader forwards the authored xmlns prop, a fresh Octane mount places it in the XMLNS namespace while React uses the null namespace. Review code that reads the attribute namespace.',
			}),
		);
	if (write) for (const [page, next] of pages) fs.writeFileSync(page, next);
	const html = [...pages.keys()].map((page) => path.relative(root, page));
	const dependencies = addBindings(root, packages, write);
	if (write) {
		for (const result of results) {
			if (
				!result.changed ||
				result.rules['react-intl-adapter'] ||
				result.rules['store-hook-adapter'] ||
				result.rules['svg-paths-adapter']
			)
				continue;
			const output = path.join(root, result.output);
			fs.writeFileSync(output, result.code, { flag: result.output === result.file ? 'w' : 'wx' });
			if (result.output !== result.file) fs.rmSync(path.join(root, result.file));
		}
	}
	return {
		root,
		files: results,
		packages: [...packages].map(([from, to]) => ({ from, to })),
		dependencies,
		patched: patchedPackages(root, packages),
		missing: [...missing.values()].sort((a, b) => a.name.localeCompare(b.name)),
		html,
		compiler: compiler?.from ?? null,
	};
}

type AdapterState =
	{ kind: 'missing' | 'current' | 'conflict' } | { kind: 'previous'; mode: number; hash: string };

// Hash only previously shipped helpers. A locally edited file belongs to the application.
const PREVIOUS_INTL_HASHES = [
	'07ec8e00847ebc6f0bd5ffeb14bc064aa23df42d1d3db5102344c739f54dca98',
	'9cd8a44e85984cab413e73e63999156ac8508518c109cf53c26449c54a973043',
	'b2c10462518bfabfd9aecc774696c8a594b456b4752b6e753cd6311f889fba0e',
	'37cdc7e5d0f17d4d0504bf4a948b724559c584650af441e000563f8ebe7e33e6',
];

const PREVIOUS_SVG_HASHES = [
	'90bc12d849bbed4f1932e9e7ab5b939242237a4b8876d4c0f01e093a7d5b8c80',
	'9068d68b34a68b8dd4199764d16c174f1cf9cbf79172396b1f8960ddf5217916',
	'893474efdb9186489e6c0113d1dedaaf9b7d2a0443f8b5d04048680610696bdf',
	'88de6c9053abe0f94934ebb7cd54cd681e4d2544b3facab0dbdf3d4c588649a5',
	'62ef936e3ce64cfe809297e08e74538f0c409f0bde6a926ca7b88de93161a38d',
	'a3d611226ba955f4f5601caa4c6987f0a5a943fab97362843d16f02c686c6944',
	'058f232bcee5d0caf24d72ec8f9864152b7eb6a9e882614bff3209ff0d145d00',
	'3becf859871f17914f6f0631e8db8058aa4932fd4a9817718b98eb247a902b24',
	'1dbf34eea75c07c21c8ab3814d54e58115e833aa140fc5f34b5f2cba91d018c3',
	'b53641cfbe77205a174179b4d0de60989b34cf4073690fc98536c22a68ee844a',
	'febbdb7b04b5240afe5b417d134e52d963aa077780e54f5ef0582bc581f4dc70',
];

function inspectAdapter(file: string, source: string, previous?: readonly string[]): AdapterState {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return { kind: 'missing' };
	if (!stat.isFile()) return { kind: 'conflict' };
	const bytes = fs.readFileSync(file);
	if (bytes.equals(Buffer.from(source))) return { kind: 'current' };
	if (previous) {
		const hash = createHash('sha256').update(bytes).digest('hex');
		if (previous.includes(hash)) return { kind: 'previous', mode: stat.mode & 0o777, hash };
	}
	return { kind: 'conflict' };
}

function canPublishAdapter(current: AdapterState, planned: AdapterState): boolean {
	return (
		current.kind === 'current' ||
		(current.kind === 'missing' && planned.kind === 'missing') ||
		(current.kind === 'previous' &&
			planned.kind === 'previous' &&
			current.mode === planned.mode &&
			current.hash === planned.hash)
	);
}

function publishAdapter(
	file: string,
	source: string,
	planned: AdapterState,
	previous: readonly string[],
): boolean {
	const current = inspectAdapter(file, source, previous);
	if (current.kind === 'current') return true;
	if (!canPublishAdapter(current, planned)) return false;
	if (current.kind === 'missing') {
		try {
			fs.writeFileSync(file, source, { flag: 'wx' });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			return inspectAdapter(file, source, previous).kind === 'current';
		}
	}

	if (current.kind !== 'previous') return false;
	const stage = fs.mkdtempSync(path.join(path.dirname(file), '.octane-adapter-'));
	try {
		const next = path.join(stage, 'next');
		fs.writeFileSync(next, source, { mode: 0o600 });
		fs.chmodSync(next, current.mode);
		const latest = inspectAdapter(file, source, previous);
		if (latest.kind !== 'previous') return latest.kind === 'current';
		if (!canPublishAdapter(latest, current)) return false;
		fs.renameSync(next, file);
		return true;
	} finally {
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

/** A write conflict stops the batch before any file, entry page or dependency is updated. */
function blockedWrite(
	root: string,
	conflict: FileResult,
	compiler: string | null = null,
): CodemodResult {
	return {
		root,
		files: [conflict],
		packages: [],
		dependencies: [],
		patched: [],
		missing: [],
		html: [],
		compiler,
	};
}

function unchangedFile(file: string, code: string, note: Note): FileResult {
	return {
		file,
		output: file,
		code,
		changed: false,
		rules: {},
		notes: [note],
		strong: null,
		strongFixes: [],
		diagnostics: [],
	};
}

/**
 * Whether Octane compiles this module: `.tsrx`, JSX, or a module that imports
 * the runtime. A declaration file is only types.
 */
function isCompiled(file: string, code: string) {
	if (file.endsWith('.d.ts')) return false;
	return /\.(?:tsrx|[jt]sx)$/.test(file) || /from\s+['"]octane['"]/.test(code);
}

function compile(compiler: Compiler, code: string, file: string, strong: boolean) {
	try {
		const result = compiler.collectDiagnostics(code, file, strong ? { strong: true } : {});
		const found = result.diagnostics.filter((d) => d.severity !== 'hint').map(finding);
		return result.error == null ? found : [...found, thrown(result.error)];
	} catch (error) {
		return [thrown(error)];
	}
}

function dedupe(diagnostics: FileResult['diagnostics']) {
	const seen = new Set<string>();
	return diagnostics.filter((d) => {
		const key = `${d.code}:${d.line}:${d.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * The modules under `entry` that pass `test`: by default, those the codemod
 * migrates.
 */
function collect(entry: string, test: (name: string) => boolean = isSource) {
	if (fs.statSync(entry).isFile()) return test(entry) ? [entry] : [];
	return scanSourceFiles(entry, { limit: Infinity }).filter(test).sort();
}

function isTsrx(name: string) {
	return name.endsWith('.tsrx');
}

// React Router 7's file discovery does not consider .tsrx to be an entry extension.
const REACT_ROUTER_ENTRY_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.mts'];

function reactRouterEntries(root: string): [string, string] | undefined {
	const pkg = readInstalled(root, '@react-router/dev');
	if (
		pkg?.manifest.name !== '@react-router/dev' ||
		!pkg.version.startsWith('7.') ||
		!record(pkg.manifest.exports)['./routes']
	)
		return;

	const findEntry = (dir: string, name: string) =>
		REACT_ROUTER_ENTRY_EXTENSIONS.map((ext) => path.join(dir, name + ext)).find((file) =>
			fs.existsSync(file),
		);
	const config = findEntry(root, 'react-router.config');
	if (!config) return;

	let app = 'app';
	const source = ts.createSourceFile(
		config,
		fs.readFileSync(config, 'utf8'),
		ts.ScriptTarget.Latest,
	);
	const exported = source.statements.find(ts.isExportAssignment);
	const value = exported && !exported.isExportEquals && skipWrappers(exported.expression);
	if (!value || !ts.isObjectLiteralExpression(value)) return;
	let hasAppDirectory = false;
	for (const property of value.properties) {
		if (!property.name || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))
			return;
		if (property.name.text === '__proto__' || property.name.text === 'presets') return;
		if (property.name.text !== 'appDirectory') continue;
		const directory = ts.isPropertyAssignment(property) && skipWrappers(property.initializer);
		if (hasAppDirectory || !directory || !ts.isStringLiteralLike(directory)) return;
		app = directory.text || app;
		hasAppDirectory = true;
	}

	const dir = path.resolve(root, app);
	const relative = path.relative(root, dir);
	if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
		return;
	const rootEntry = findEntry(dir, 'root');
	const routesEntry = findEntry(dir, 'routes');
	if (rootEntry && routesEntry) return [rootEntry, routesEntry];
}

/** Direct registrations in the framework's exported routes array and its literal child groups. */
function registeredReactRoutes(file: string, source: string) {
	const { sf, checker } = bind(file, source);
	const paths: { target: string; line: number }[] = [];
	const exported = sf.statements.find(ts.isExportAssignment);
	if (!exported || exported.isExportEquals) return paths;
	const dir = path.dirname(file);
	function visit(node: ts.Expression) {
		const value = skipWrappers(node);
		if (ts.isArrayLiteralExpression(value)) {
			for (const element of value.elements) {
				if (!ts.isSpreadElement(element)) {
					visit(element);
					continue;
				}
				const group = skipWrappers(element.expression);
				if (
					!ts.isCallExpression(group) ||
					ts.isOptionalChain(group) ||
					!ts.isIdentifier(group.expression) ||
					group.arguments.length !== 2
				)
					continue;
				const helper = namedRuntimeImport(group.expression, checker);
				if (helper?.module !== '@react-router/dev/routes' || helper.name !== 'prefix') continue;
				const children = skipWrappers(group.arguments[1]);
				if (!ts.isSpreadElement(group.arguments[0]) && ts.isArrayLiteralExpression(children))
					visit(children);
			}
			return;
		}
		if (
			!ts.isCallExpression(value) ||
			ts.isOptionalChain(value) ||
			!ts.isIdentifier(value.expression)
		)
			return;
		const callee = namedRuntimeImport(value.expression, checker);
		if (callee?.module !== '@react-router/dev/routes') return;
		const position =
			callee.name === 'route' ? 1 : callee.name === 'index' || callee.name === 'layout' ? 0 : -1;
		if (position < 0) return;
		const raw = value.arguments[position];
		if (
			(position === 1 && value.arguments[0] && ts.isSpreadElement(value.arguments[0])) ||
			(raw && ts.isSpreadElement(raw))
		)
			return;
		const literal = raw && skipWrappers(raw);
		if (
			literal &&
			ts.isStringLiteralLike(literal) &&
			!path.isAbsolute(literal.text) &&
			!/[!%?#\\]/.test(literal.text)
		) {
			paths.push({
				target: path.resolve(dir, literal.text),
				line: sf.getLineAndCharacterOfPosition(literal.getStart(sf)).line + 1,
			});
		}
		if (callee.name === 'index') return;
		const options = value.arguments[position + 1];
		if (!options) return;
		const argument = skipWrappers(options);
		const next = value.arguments[position + 2];
		const children = ts.isObjectLiteralExpression(argument) && next ? skipWrappers(next) : argument;
		if (ts.isArrayLiteralExpression(children)) visit(children);
	}
	const routes = skipWrappers(exported.expression);
	if (ts.isArrayLiteralExpression(routes)) visit(routes);
	return paths;
}

/** The compiler options of the tsconfig that governs `root`, or null. */
function tsconfigOptions(root: string): ts.CompilerOptions | null {
	const file = ts.findConfigFile(root, ts.sys.fileExists);
	if (!file) return null;
	const { config } = ts.readConfigFile(file, ts.sys.readFile);
	return ts.parseJsonConfigFileContent(config ?? {}, ts.sys, path.dirname(file)).options;
}

/** Bundler and tool configs belong to `octane init`, not the codemod. */
function isSource(name: string) {
	return SOURCE.test(name) && !/\.config\.[cm]?[jt]s$/.test(name);
}

/**
 * The project module a relative specifier names, trying the extensions and
 * directory indexes a bundler would.
 */
function resolveModule(
	from: string,
	specifier: string,
	files: Set<string>,
): { file: string; index: boolean } | null {
	if (!specifier.startsWith('.')) return null;
	const base = path.resolve(path.dirname(from), specifier);
	const stem = base.replace(/\.(?:[cm]?[jt]sx?)$/, '');
	for (const file of [base, ...['.tsx', '.ts', '.jsx', '.js'].map((ext) => stem + ext)]) {
		if (files.has(file)) return { file, index: false };
	}
	for (const ext of ['.tsx', '.ts', '.jsx', '.js']) {
		const file = path.join(base, 'index' + ext);
		if (files.has(file)) return { file, index: true };
	}
	return null;
}

function relativeTsImport(from: string, to: string) {
	return relativeImport(from, to.slice(0, -3));
}

function relativeImport(from: string, to: string) {
	const specifier = path.relative(path.dirname(from), to).split(path.sep).join('/');
	return specifier.startsWith('../') ? specifier : './' + specifier;
}

/** Only relative assets and unambiguous directory aliases have a local file to inspect. */
function svgAsset(root: string, dir: string, specifier: string, config: ts.CompilerOptions | null) {
	if (!/\.svg$/i.test(specifier) || /[!%?#\\]/.test(specifier)) return null;
	if (specifier.startsWith('./') || specifier.startsWith('../'))
		return path.resolve(dir, specifier);
	const matches = Object.entries(config?.paths ?? {}).filter(([key]) => {
		const star = key.indexOf('*');
		return star < 0
			? key === specifier
			: specifier.startsWith(key.slice(0, star)) && specifier.endsWith(key.slice(star + 1));
	});
	if (matches.length !== 1) return null;
	const [key, targets] = matches[0];
	if (
		key.indexOf('*') !== key.length - 1 ||
		!key.endsWith('/*') ||
		targets.length !== 1 ||
		targets[0].indexOf('*') !== targets[0].length - 1 ||
		!targets[0].endsWith('/*')
	)
		return null;
	const base =
		config?.baseUrl ?? (typeof config?.pathsBasePath === 'string' ? config.pathsBasePath : root);
	return path.resolve(base, targets[0].slice(0, -1), specifier.slice(key.length - 1));
}

/**
 * Resolve against the files on disk before any rename, including modules
 * outside the selected paths that could win an extensionless lookup.
 */
function renamedImports(
	root: string,
	config: ts.CompilerOptions | null,
	renames: Map<string, string>,
	issuerOptions: (file: string) => ts.CompilerOptions | null,
	linkedRename: (file: string) => string | undefined,
) {
	const options = {
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		...config,
		preserveSymlinks: true,
	};
	const cache = ts.createModuleResolutionCache(root, (file) => file, options);
	const pathsBase =
		options.baseUrl ?? (typeof config?.pathsBasePath === 'string' ? config.pathsBasePath : root);
	const aliases = Object.entries(options.paths ?? {}).map(([key, targets]) => {
		const [start, end] = key.split('*');
		const directory =
			key.endsWith('/*') && targets.length === 1 && targets[0].endsWith('/*')
				? path.resolve(pathsBase, targets[0].slice(0, -1)) + path.sep
				: null;
		return { start, end, directory };
	});
	const runtimeImports = new Map<string, ReadonlySet<string>>();
	function runtimeImport(from: string, specifier: string) {
		if (/\.d\.[cm]?ts$/.test(from)) return false;
		let imports = runtimeImports.get(from);
		if (!imports && !isTsrx(from)) {
			imports = new Set(
				executableImports(
					from,
					fs.readFileSync(from, 'utf8'),
					!!issuerOptions(from)?.verbatimModuleSyntax,
				),
			);
			runtimeImports.set(from, imports);
		}
		return !imports || imports.has(specifier);
	}
	return (
		from: string,
		specifier: string,
		unmatched?: (file: string) => void,
		separateRuntime?: (file: string) => void,
		commonJs?: () => boolean,
	) => {
		const matches = specifier.startsWith('.')
			? []
			: aliases.filter(({ start, end }) =>
					end === undefined
						? specifier === start
						: specifier.startsWith(start) && specifier.endsWith(end),
				);
		if (!renames.size || (!specifier.startsWith('.') && !matches.length)) return null;
		const resolved = ts.resolveModuleName(
			specifier,
			from,
			options,
			ts.sys,
			cache,
			undefined,
			commonJs ? ts.ModuleKind.CommonJS : undefined,
		).resolvedModule;
		// TypeScript returns slash-delimited names, including on Windows.
		const file = resolved && path.normalize(resolved.resolvedFileName);
		const runtime = /^\.{1,2}\/.*\.jsx?$/.test(specifier)
			? path.resolve(path.dirname(from), specifier)
			: null;
		if (file && runtime && file !== runtime) {
			const selectedRuntime = renames.has(runtime) ? runtime : linkedRename(runtime);
			if (
				selectedRuntime &&
				selectedRuntime !== file &&
				(commonJs?.() ?? runtimeImport(from, specifier))
			) {
				separateRuntime?.(selectedRuntime);
				return null;
			}
		}
		const target = file && renames.get(file);
		if (!target) {
			if (file) unmatched?.(file);
			return null;
		}
		if (
			runtime &&
			file.endsWith('.tsx') &&
			ts.sys.fileExists(runtime) &&
			(commonJs?.() ?? runtimeImport(from, specifier))
		) {
			// Preserve the runtime path and the TypeScript source it uses for types.
			separateRuntime?.(file);
			return null;
		}
		// Only a single directory alias preserves the specifier's suffix.
		// A fixed alias or fallback list may resolve elsewhere after a rename.
		const alias = matches.length === 1 ? matches[0] : null;
		if (alias?.directory && target.startsWith(alias.directory)) {
			return {
				file,
				specifier: alias.start + target.slice(alias.directory.length).split(path.sep).join('/'),
			};
		}
		const relative = path.relative(path.dirname(from), target).split(path.sep).join('/');
		return {
			file,
			specifier: relative.startsWith('../') ? relative : './' + relative,
		};
	};
}

/** TS can prefer a source file over a separate JS sibling or directory entry. */
function hasModuleSibling(file: string) {
	const stem = file.slice(0, -path.extname(file).length);
	const dir = path.dirname(stem);
	const stems = path.basename(stem) === 'index' ? [stem, dir] : [stem, path.join(stem, 'index')];
	return (
		stems.some((base) =>
			['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].some(
				(ext) => base + ext !== file && fs.existsSync(base + ext),
			),
		) || fs.existsSync(path.join(path.basename(stem) === 'index' ? dir : stem, 'package.json'))
	);
}

/** Accept only a direct JSX file or directory index without a competing entry. */
function unambiguousJsxPath(file: string, original: string) {
	if (!/\.[jt]sx$/.test(file)) return false;
	const stem = file.slice(0, -4);
	const index = stem === path.join(original, 'index');
	if (stem !== original && !index) return false;
	const exists = (name: string) => fs.lstatSync(name, { throwIfNoEntry: false });
	if (index ? !exists(original)?.isDirectory() : exists(original)) return false;
	return (
		!hasModuleSibling(file) &&
		!exists(original + '.json') &&
		!exists(original + '.tsrx') &&
		(!index || (!exists(stem) && !exists(stem + '.json') && !exists(stem + '.tsrx')))
	);
}

/** Read the selected implementation only when a localized prop needs it. */
type PropDestination = 'text' | 'render' | 'forwarded-text' | 'host-text';
function propsOf(
	file: string,
	importedRender: NonNullable<TransformOptions['forwardedRender']>,
	hostText: (module: string, name: string, prop: string) => boolean,
	types: () => TransformOptions['types'],
): (
	destination: PropDestination,
	name: string,
	prop: string,
	ordinaryCaller?: boolean,
	depth?: number,
) => boolean {
	if (hasModuleSibling(file)) return () => false;
	const { sf, checker } = bind(file, fs.readFileSync(file, 'utf8'));
	const module = checker.getSymbolAtLocation(sf);
	const names = module && new Map(checker.getExportsOfModule(module).map((s) => [s.name, s]));
	const checks = new Map<PropDestination, ReturnType<typeof forwardedProps>>();
	const typeOf = (node: ts.Node) =>
		projectTypeAt(node, types())?.type ?? checker.getTypeAtLocation(node);
	const renderTypes = { typeOf, text: (ref: ts.Node) => textKind(typeOf(ref)) !== 0 };
	return (destination, name, prop, ordinaryCaller, depth) => {
		let accepts = checks.get(destination);
		if (!accepts)
			checks.set(
				destination,
				(accepts = forwardedProps(
					sf,
					checker,
					destination === 'render' ? { imported: importedRender, ...renderTypes } : 'text',
					undefined,
					undefined,
					destination === 'forwarded-text' || destination === 'host-text'
						? { ...renderTypes, next: destination === 'forwarded-text' ? hostText : undefined }
						: undefined,
				)),
			);
		return accepts(names?.get(name), prop, ordinaryCaller, depth);
	};
}

/** Which names each module exports as a context, following `export … from`. */
function contextIndex(
	exports: Map<string, TransformResult['exports']>,
	files: Set<string>,
): (file: string) => Set<string> {
	const resolved: Map<string, Set<string>> = new Map();
	const contextsOf = (file: string) => {
		let names = resolved.get(file);
		if (names) return names;
		names = new Set(exports.get(file)?.contexts);
		// Set before following re-exports, so a cycle ends.
		resolved.set(file, names);
		for (const { specifier, names: pairs } of exports.get(file)?.reexports ?? []) {
			const target = resolveModule(file, specifier, files);
			if (!target) continue;
			const theirs = contextsOf(target.file);
			if (pairs === null) for (const name of theirs) names.add(name);
			else for (const [imported, exported] of pairs) if (theirs.has(imported)) names.add(exported);
		}
		return names;
	};
	return contextsOf;
}

/**
 * The binding that replaces a React package import, recorded so the report
 * can list the dependency changes.
 */
function resolveBinding(
	specifier: string,
	file: string,
	project: {
		root: string;
		original: (file: string, module: string) => boolean;
		motionExports: (file: string) => ReadonlySet<string> | null;
	},
	packages: Map<string, string>,
	notes: Note[],
) {
	if (specifier === 'radix-ui' && !project.original(file, specifier)) {
		notes.push({
			rule: 'bindings',
			severity: 'error',
			line: 1,
			message:
				'`radix-ui` resolves to a different module through a TypeScript alias. Review the local component before migrating this import.',
		});
		return null;
	}
	const name = catalogName(specifier);
	if (name === null) return null;
	const target = CATALOG[name];
	const binding = packageName(target);
	const entry = DATA.bindings.find((candidate) => candidate.name === binding);
	const subpath = target.slice(binding.length) + specifier.slice(name.length);
	const served = entry && entry.exports.some((key) => serves(key, `.${subpath}`));
	const reactMotion = isReactMotion(specifier);
	if (target !== binding || reactMotion) {
		const shadowed = [specifier, binding + subpath].find((name) => !project.original(file, name));
		let message: string | undefined;
		if (shadowed) {
			message = `Resolve \`${shadowed}\` to its original package before migrating this import.`;
		} else if (reactMotion && project.motionExports(file) === null) {
			message = `Could not check the exports of \`${MOTION_BINDING}\`. Install the intended binding version and rerun the codemod.`;
		} else if (
			subpath &&
			(!served || !canUseBindingSubpath(file, project.root, binding, subpath, entry.version))
		) {
			// A module of the package (`react-aria-components/Button`) has no
			// counterpart under the entry that serves the package's root.
			const module = specifier.slice(name.length);
			message =
				module &&
				!served &&
				entry?.exports.some((key) => serves(key, `.${target.slice(binding.length)}`))
					? `\`${target}\` has no \`${module}\` module. Import these names from \`${name}\` if it exports them there.`
					: `Install a version of \`${binding}\` that exports \`.${subpath}\` before migrating this import.`;
		}
		if (message) {
			notes.push({ rule: 'bindings', severity: 'error', line: 1, message });
			return null;
		}
	}
	// Partial bindings are recorded only after their export check accepts a rewrite.
	if (!reactMotion) packages.set(name, binding);
	// An aggregate binding (`@octanejs/visx`, for `@visx/visx`) serves each
	// package of its scope from a subpath: `@visx/hierarchy` is
	// `@octanejs/visx/hierarchy`.
	const upstream = entry?.upstream?.package;
	const aggregate = upstream?.match(/^@([^/]+)\/\1$/);
	if (
		target === binding &&
		aggregate &&
		name !== upstream &&
		name.startsWith(`@${aggregate[1]}/`)
	) {
		return `${binding}/${name.slice(aggregate[1].length + 2)}${specifier.slice(name.length)}`;
	}
	if (subpath === '' || served) {
		return binding + subpath;
	}
	// A binding outside the catalog has exports the codemod cannot see.
	notes.push(
		entry
			? {
					rule: 'bindings',
					severity: 'error',
					line: 1,
					message: `\`${binding}\` has no \`.${subpath}\` export. Import these names from its root if it exports them there.`,
				}
			: {
					rule: 'bindings',
					severity: 'warning',
					line: 1,
					message: `Check that \`${binding}${subpath}\` exists; the binding may export it from its root.`,
				},
	);
	return binding + subpath;
}

/** Read the published binding's authored ESM root without loading it. */
function readMotionExports(manifest: unknown, dir: string): ReadonlySet<string> | null {
	const pkg = record(manifest);
	const target = record(pkg.exports)['.'];
	if (
		pkg.name !== MOTION_BINDING ||
		pkg.type !== 'module' ||
		typeof target !== 'string' ||
		!target.startsWith('./') ||
		!target.endsWith('.ts') ||
		target.endsWith('.d.ts')
	)
		return null;
	const entry = path.resolve(dir, target);
	if (
		!entry.startsWith(dir + path.sep) ||
		!ts.sys.fileExists(entry) ||
		!fs.realpathSync(entry).startsWith(dir + path.sep)
	)
		return null;
	const options = {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		target: ts.ScriptTarget.ESNext,
		skipLibCheck: true,
		types: [],
	};
	const program = ts.createProgram([entry], options, libCachingHost(options));
	const source = program.getSourceFile(entry);
	if (!source) return null;
	const checker = program.getTypeChecker();
	const module = checker.getSymbolAtLocation(source);
	if (!module) return null;
	return new Set(
		checker
			.getExportsOfModule(module)
			.filter(
				(symbol) =>
					MOTION_EXPORTS.has(symbol.name) &&
					(!(symbol.flags & ts.SymbolFlags.Alias) ||
						checker.getAliasedSymbol(symbol).declarations?.length),
			)
			.map(({ name }) => name),
	);
}

function canUseBindingSubpath(
	file: string,
	root: string,
	binding: string,
	subpath: string,
	version: string,
) {
	const dir = path.dirname(file);
	const installed = readInstalled(dir, binding);
	if (installed) {
		if (installed.manifest.name !== binding) return false;
		const entry = record(installed.manifest.exports)[`.${subpath}`];
		let target = entry;
		if (isRecord(entry)) {
			const conditions = Object.entries(entry);
			if (conditions.some(([key]) => !['types', 'import', 'require', 'default'].includes(key)))
				return false;
			target = conditions.find(([key]) => key === 'import' || key === 'default')?.[1];
		}
		if (typeof target !== 'string' || !target.startsWith('./')) return false;
		const resolved = path.resolve(installed.dir, target);
		return (
			resolved.startsWith(installed.dir + path.sep) &&
			fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()
		);
	}
	// New dependencies use the catalog version. Other pins need an installed export proof.
	return bindingDeclarations(root, dir, binding).every((spec) =>
		catalogBindingVersion(spec, version),
	);
}

function bindingDeclarations(root: string, dir: string, binding: string): unknown[] {
	const versions: unknown[] = [];
	for (const project of new Set([root, findRoot(dir)])) {
		const manifestFile = path.join(project, 'package.json');
		if (!fs.existsSync(manifestFile)) continue;
		const manifest = record(JSON.parse(fs.readFileSync(manifestFile, 'utf8')));
		for (const field of DEPENDENCY_FIELDS) {
			const spec = record(manifest[field])[binding];
			if (spec !== undefined) versions.push(spec);
		}
	}
	return versions;
}

function catalogBindingVersion(spec: unknown, version: string) {
	return spec === version || spec === `^${version}`;
}

/**
 * Whether a package `exports` key serves a subpath, directly or through a
 * `*` pattern such as `./locale/*`.
 */
function serves(key: string, subpath: string) {
	const [head, tail] = key.split('*');
	return tail === undefined ? key === subpath : subpath.startsWith(head) && subpath.endsWith(tail);
}

/**
 * The catalog entry for a package specifier, or null. The catalog keys some
 * bindings by subpath (`better-auth/react`), so the longest matching prefix
 * wins.
 */
function catalogName(specifier: string) {
	if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
	const parts = specifier.split('/');
	for (let length = parts.length; length > 0; length--) {
		const candidate = parts.slice(0, length).join('/');
		if (candidate === 'motion/react' && candidate !== specifier) continue;
		// Lottie's exported view still needs explicit renderer ownership at its callers.
		if (candidate !== 'lottie-react' && candidate in CATALOG) return candidate;
	}
	return null;
}

/**
 * The React package a specifier names when the codemod keeps it on React, or null.
 * @param from the importing module
 */
function unportedName(specifier: string, from: string) {
	if (specifier.startsWith('.') || specifier.startsWith('/') || catalogName(specifier) !== null)
		return null;
	const root = packageName(specifier);
	// Any package's `/react` entry renders with React (`@tanstack/markdown/react`).
	if (/\/react(?:\/|$)/.test(specifier.slice(root.length))) return specifier;
	return rendersWithReact(root, from) ? root : null;
}

/**
 * The package a bare specifier imports from: `@pierre/diffs` for
 * `@pierre/diffs/react`.
 */
function packageName(specifier: string) {
	return specifier
		.split('/')
		.slice(0, specifier.startsWith('@') ? 2 : 1)
		.join('/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

/** A shared declaration entry can hide an executable branch from TypeScript resolution. */
function hasRuntimeExportCondition(exports: unknown, conditions: readonly string[]) {
	const map = record(exports);
	const root = Object.keys(map).some((key) => key.startsWith('.')) ? map['.'] : exports;
	function walk(value: unknown, matched: boolean): boolean {
		if (typeof value === 'string' || value === null) return matched;
		if (Array.isArray(value)) return value.some((entry) => walk(entry, matched));
		return Object.entries(record(value)).some(
			([key, entry]) =>
				key !== 'types' &&
				!key.startsWith('types@') &&
				walk(entry, matched || conditions.includes(key)),
		);
	}
	return walk(root, false);
}

/**
 * Add the bindings the migrated code imports to the project's package.json,
 * each at its catalog version and in the field that lists the React package it
 * replaces. TanStack publishes its Octane adapters outside the catalog, so
 * those take `latest`.
 */
function addBindings(
	root: string,
	packages: Map<string, string>,
	write: boolean,
): CodemodResult['dependencies'] {
	const file = path.join(root, 'package.json');
	if (!fs.existsSync(file)) return [];
	const text = fs.readFileSync(file, 'utf8');
	const manifest: unknown = JSON.parse(text);
	if (packages.size === 0) return [];
	if (
		!isRecord(manifest) ||
		DEPENDENCY_FIELDS.some((field) => manifest[field] !== undefined && !isRecord(manifest[field]))
	) {
		throw new Error('Cannot add bindings to malformed package.json dependency fields.');
	}
	const added: CodemodResult['dependencies'] = [];
	for (const [from, to] of packages) {
		if (DEPENDENCY_FIELDS.some((field) => record(manifest[field])[to] !== undefined)) continue;
		const version = DATA.bindings.find((binding) => binding.name === to)?.version;
		const range = version ? `^${version}` : 'latest';
		const field = record(manifest.devDependencies)[packageName(from)]
			? 'devDependencies'
			: 'dependencies';
		manifest[field] = Object.fromEntries(
			Object.entries({ ...record(manifest[field]), [to]: range }).sort(([a], [b]) =>
				a.localeCompare(b),
			),
		);
		added.push({ name: to, range });
	}
	if (write && added.length > 0) {
		const indent = /^[ \t]+/m.exec(text)?.[0] ?? '  ';
		fs.writeFileSync(file, JSON.stringify(manifest, null, indent) + '\n');
	}
	return added;
}

/**
 * The patches a project applies to the React packages the migration replaces,
 * which stop applying once the code imports the binding instead: pnpm's and
 * Bun's `patchedDependencies`, in package.json or pnpm-workspace.yaml, and
 * patch-package's `patches/name+version.patch`. They live where the project
 * installs, so each directory up from `root` is read until a lockfile.
 */
function patchedPackages(root: string, packages: Map<string, string>): CodemodResult['patched'] {
	const replaced = new Set([...packages.keys()].map(packageName));
	const patched: CodemodResult['patched'] = [];
	for (let dir = root; ; dir = path.dirname(dir)) {
		const read = (name: string) => {
			const file = path.join(dir, name);
			return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
		};
		const manifest = record(JSON.parse(read('package.json') ?? '{}'));
		/** `name@version` and its patch */
		const declared = Object.entries({
			...record(record(manifest.pnpm).patchedDependencies),
			...record(manifest.patchedDependencies),
		}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
		const workspace =
			/^patchedDependencies:[ \t]*\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(
				read('pnpm-workspace.yaml') ?? '',
			)?.[1] ?? '';
		for (const [, , key, , patch] of workspace.matchAll(
			/^[ \t]+(["']?)(.+?)\1:[ \t]*(["']?)(.+?)\3[ \t]*$/gm,
		)) {
			declared.push([key, patch]);
		}
		const patches = path.join(dir, 'patches');
		for (const name of fs.existsSync(patches) ? fs.readdirSync(patches) : []) {
			const match = /^((?:@[^+]+\+)?[^+]+)\+[^+]+\.patch$/.exec(name);
			if (match) declared.push([match[1].replace('+', '/'), `patches/${name}`]);
		}
		for (const [key, patch] of declared) {
			const name = key.replace(/(?!^)@[^@]*$/, '');
			if (replaced.has(name))
				patched.push({ name, patch: path.relative(root, path.join(dir, patch)) });
		}
		const installed = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb'];
		if (installed.some((name) => fs.existsSync(path.join(dir, name))) || path.dirname(dir) === dir)
			return patched;
	}
}

/**
 * Whether a package renders through React: it declares `react` as a peer or
 * dependency when installed, or its name says so when it is not. A package
 * with a `./react` entry (`@pierre/trees/react`) renders through React there,
 * which the caller matches by subpath; its other entries need no binding. An
 * optional peer alone does not say which entries use React.
 */
function rendersWithReact(name: string, from: string) {
	if (name === 'octane' || name.startsWith('@octanejs/') || name.startsWith('node:')) return false;
	const manifest: unknown = readInstalled(path.dirname(from), name)?.manifest;
	if (!isRecord(manifest)) return REACT_PACKAGE.test(name);
	if (record(manifest.exports)['./react']) return false;
	return ['peerDependencies', 'dependencies'].some(
		(field) => record(manifest[field]).react !== undefined,
	);
}

/**
 * Point `<script src>` in HTML entry pages at renamed modules.
 * @param targets the paths being migrated
 */
async function planEntryPages(
	root: string,
	targets: string[],
	renames: Map<string, string>,
	unmatched: (file: string, issuer: string) => void,
) {
	const updated = new Map<string, string>();
	const pages = renames.size ? findHtml(root, targets) : [];
	if (!pages.length) return updated;
	const {
		parse,
		html: { NS },
	} = await import('parse5');
	function elements(source: string, scriptingEnabled: boolean) {
		const nodes: DefaultTreeAdapterMap['node'][] = [
			parse(source, { sourceCodeLocationInfo: !scriptingEnabled, scriptingEnabled }),
		];
		const result: DefaultTreeAdapterMap['element'][] = [];
		for (const node of nodes) {
			if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
			if (!scriptingEnabled && 'content' in node) nodes.push(node.content);
			if ('attrs' in node) result.push(node);
		}
		return result;
	}
	for (const page of pages) {
		const source = fs.readFileSync(page, 'utf8');
		let hasBase: boolean | undefined;
		const edits: { start: number; end: number }[] = [];
		// Vite loads scripts in templates and noscript.
		for (const script of elements(source, false)) {
			if (script.tagName !== 'script') continue;
			const src = script.sourceCodeLocation?.attrs?.src;
			if (!src) continue;
			const raw = source.slice(src.startOffset, src.endOffset);
			const quoted = /^src\s*=\s*(["'])([\s\S]*)\1$/i.exec(raw);
			if (!quoted) continue;
			const value = quoted[2];
			const pathname = value.split(/[?#]/, 1)[0];
			const extension = /\.[jt]sx?$/.exec(pathname);
			if (!extension) continue;
			if (pathname !== value) {
				const parsedPath = script.attrs
					.find(({ name, prefix }) => !prefix && name === 'src')
					?.value.split(/[?#]/, 1)[0];
				if (
					!script.attrs.some(
						({ name, prefix, value }) => !prefix && name === 'type' && value === 'module',
					) ||
					script.attrs.some(({ name, prefix }) => !prefix && name === 'vite-ignore') ||
					!/^\.{1,2}\//.test(pathname) ||
					/[\u0000-\u0020%\\]/.test(pathname) ||
					parsedPath !== pathname
				)
					continue;
				// Only an active document base changes resolution in the browser.
				hasBase ??=
					/<base\b/i.test(source) &&
					elements(source, true).some(
						(node) =>
							node.namespaceURI === NS.HTML &&
							node.tagName === 'base' &&
							node.attrs.some(({ name }) => name === 'href'),
					);
				if (hasBase) continue;
			}
			const file = path.join(path.dirname(page), pathname);
			if (!renames.has(file)) {
				unmatched(file, page);
				continue;
			}
			const end = src.endOffset - 1 - (value.length - pathname.length);
			edits.push({ start: end - extension[0].length, end });
		}
		let next = source;
		for (const { start, end } of edits.sort((a, b) => b.start - a.start)) {
			next = next.slice(0, start) + '.tsrx' + next.slice(end);
		}
		if (next !== source) updated.set(page, next);
	}
	return updated;
}

/** A strict identity test observes the loader's main module without exposing it. */
function comparesMainModule(node: ts.Node) {
	const test = node.parent;
	if (
		!ts.isBinaryExpression(test) ||
		(test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
			test.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken)
	)
		return false;
	const [main, module] = ts.isIdentifier(test.left)
		? [test.right, test.left]
		: [test.left, test.right];
	return (
		ts.isIdentifier(module) &&
		module.text === 'module' &&
		ts.isPropertyAccessExpression(main) &&
		main.name.text === 'main' &&
		ts.isIdentifier(main.expression) &&
		main.expression.text === 'require'
	);
}

function observesRequire(member: ts.PropertyAccessExpression) {
	const use = member.parent;
	if (member.name.text === 'main') return comparesMainModule(member);
	if (member.name.text === 'resolve') return ts.isCallExpression(use) && use.expression === member;
	if (member.name.text !== 'cache') return false;
	// Cache entries are mutable Module objects. A presence test or deleting the
	// map entry does not expose an object that can replace the wrapper's loader.
	const entry = ts.isElementAccessExpression(use) && use.expression === member ? use : member;
	const parent = entry.parent;
	return (
		(ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
		(ts.isIfStatement(parent) && parent.expression === entry) ||
		(entry !== member && ts.isDeleteExpression(parent))
	);
}

/** Positions of calls to the CommonJS wrapper's own `require`. */
function commonJsRequires(file: string, code: string) {
	const calls = new Set<number>();
	const format = ts.getImpliedNodeFormatForFile(file, undefined, ts.sys, {
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
	});
	if (format !== ts.ModuleKind.CommonJS) return calls;
	const { sf, checker } = bind(file, code);
	const opaque = contains(sf, (node) => {
		if (ts.isWithStatement(node)) return true;
		if (!ts.isIdentifier(node)) return false;
		const parent = node.parent;
		if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
		// Dynamic scope and the wrapper's arguments can change the loader.
		if (node.text === 'eval' || node.text === 'arguments') return true;
		// Node's wrapper delegates to module.require. Allow ordinary exports assignments.
		if (
			node.text === 'module' &&
			!comparesMainModule(node) &&
			!(
				ts.isPropertyAccessExpression(parent) &&
				parent.expression === node &&
				parent.name.text === 'exports'
			)
		)
			return true;
		if (
			node.text !== 'require' ||
			checker.resolveName(node.text, node, ts.SymbolFlags.Value, false)?.declarations?.length
		)
			return false;
		if (ts.isPropertyAccessExpression(parent)) return !observesRequire(parent);
		if (!ts.isCallExpression(parent) || parent.expression !== node) return true;
		calls.add(node.end);
		return false;
	});
	if (opaque) calls.clear();
	return calls;
}

/**
 * Follow imports outside the migrated paths as well as exact path strings
 * in scripts and configs. Parse TSRX importers with their own grammar so
 * template text that looks like an import remains text.
 */
function rewriteModulePaths(
	code: string,
	file: string,
	root: string,
	renames: Map<string, string>,
	resolveRename: (from: string, specifier: string, commonJs?: () => boolean) => string | null,
	unmatched?: (file: string, issuer: string) => void,
): { code: string; count: number } | null {
	const edits: { start: number; end: number; text: string }[] = [];
	function literal(value: string, start: number, end: number, moduleSource: boolean) {
		if (!moduleSource) {
			const ext = SOURCE.exec(value)?.[0];
			if (ext && code.slice(end - 1 - ext.length, end - 1) === ext) {
				const candidates = [path.dirname(file), root].map((dir) => path.join(dir, value));
				if (candidates.some((candidate) => renames.has(candidate)))
					edits.push({ start: end - 1 - ext.length, end: end - 1, text: '.tsrx' });
				else for (const candidate of candidates) unmatched?.(candidate, file);
			}
			return;
		}
		const next = resolveRename(file, value);
		if (next) {
			const quoted = JSON.stringify(next);
			const text =
				code[start] === "'" ? "'" + quoted.slice(1, -1).replaceAll("'", "\\'") + "'" : quoted;
			edits.push({ start, end, text });
		}
	}
	if (isTsrx(file)) {
		const { program } = parseSync(file, code);
		// TSRX has dialect nodes beyond TypeScript's visitor. Inspect only the fields
		// shared by parsed module sources and recurse through the parser's AST.
		const visit = (node: unknown): void => {
			if (Array.isArray(node)) {
				for (const item of node) visit(item);
				return;
			}
			if (!isRecord(node) || typeof node.type !== 'string') return;
			const source =
				node.source ?? (node.type === 'TSExternalModuleReference' ? node.expression : null);
			if (isRecord(source) && typeof source.start === 'number' && typeof source.end === 'number') {
				if (source.type === 'Literal' && typeof source.value === 'string') {
					literal(source.value, source.start, source.end, true);
				} else if (
					source.type === 'TemplateLiteral' &&
					Array.isArray(source.expressions) &&
					!source.expressions.length &&
					Array.isArray(source.quasis)
				) {
					const quasi: unknown = source.quasis[0];
					if (isRecord(quasi) && isRecord(quasi.value) && typeof quasi.value.cooked === 'string') {
						literal(quasi.value.cooked, source.start, source.end, true);
					}
				}
			}
			for (const child of Object.values(node)) visit(child);
		};
		if (program) visit(program);
	} else {
		const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
		const mayRequire = file.endsWith('.js') && !ts.isExternalModule(sf);
		let requires: Set<number> | undefined;
		const visit = (node: ts.Node) => {
			if (ts.isStringLiteralLike(node)) {
				const p = node.parent;
				if (
					mayRequire &&
					ts.isCallExpression(p) &&
					p.arguments[0] === node &&
					p.arguments.length === 1 &&
					!p.questionDotToken &&
					ts.isIdentifier(p.expression) &&
					p.expression.text === 'require' &&
					/^\.{1,2}\/.*\.js$/.test(node.text)
				) {
					const callee = p.expression;
					let preservesRequire = false;
					resolveRename(file, node.text, () => {
						requires ??= commonJsRequires(file, code);
						preservesRequire = requires.has(callee.end);
						return preservesRequire;
					});
					// A split blocks the rename and keeps this call intact in preview.
					if (preservesRequire) return;
				}
				const moduleSource =
					((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) &&
						p.moduleSpecifier === node) ||
					ts.isExternalModuleReference(p) ||
					(ts.isLiteralTypeNode(p) && ts.isImportTypeNode(p.parent) && p.parent.argument === p) ||
					(ts.isCallExpression(p) &&
						p.expression.kind === ts.SyntaxKind.ImportKeyword &&
						p.arguments[0] === node);
				literal(node.text, node.getStart(sf), node.end, moduleSource);
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
	if (!edits.length) return null;
	for (const { start, end, text } of edits.sort((a, b) => b.start - a.start))
		code = code.slice(0, start) + text + code.slice(end);
	return { code, count: edits.length };
}

/**
 * The HTML pages a Vite or CRA app keeps beside its sources: those in the
 * root, `public/`, `src/`, and each migrated directory.
 */
function findHtml(root: string, targets: string[]) {
	const dirs = new Set([root, path.join(root, 'public'), path.join(root, 'src'), ...targets]);
	return [...dirs]
		.filter((dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory())
		.flatMap((dir) =>
			fs
				.readdirSync(dir)
				.filter((name) => name.endsWith('.html'))
				.map((name) => path.join(dir, name)),
		);
}
