import type { CodeInformation, Mapping } from '@volar/language-core';
import type { TextTypeFacts } from './typescript.js';

export type { TextTypeFacts } from './typescript.js';
export type {
	ValdiAdapter,
	ValdiChild,
	ValdiComponent,
	ValdiComponentRuntimeAdapter,
	ValdiContext,
	ValdiHookSlot,
	ValdiSignalRuntimeAdapter,
	ValdiWriter,
} from './valdi.js';

export interface CompileRenderer {
	/** Valdi adapter entry for signals when the signal-bindings capability is enabled. */
	readonly signalsModule?: string;
	id: string;
	module: string;
	target: 'dom' | 'universal' | 'valdi';
	server?: string;
	/**
	 * `scoped-styles` requires registerUniversalStyles and normalizeClass in module.
	 * `layout-snapshot` accepts useLayoutSnapshot and the layout phase API, which
	 * module re-exports from octane/universal/native.
	 */
	capabilities?: readonly string[];
	/** Additional normalized renderer capabilities. */
	[option: string]: unknown;
}

export interface CompileRendererBoundary {
	ownerRenderer: string;
	childRenderer: string;
	prop: string;
	server?: string;
}

/**
 * An explicit provider guarantee, checked against the final module's literal
 * exports. Each supplied value must already be initialized and remain the same
 * string for every read. `default` requires own immutable data properties; an
 * ordinary mutable CSS-module default object does not satisfy that contract.
 */
export interface OctaneCssModuleConstants {
	named?: Readonly<Record<string, string>>;
	default?: Readonly<Record<string, string>>;
}

/** The version checked by compiler-emitted external Valdi adapter calls. */
export const VALDI_COMPILER_ABI_VERSION: 1;

/** Compiler-owned native presentation, known-shape spreads, and direct signal artifacts. */
export const DOM_BINDING_COMPILER_ABI_VERSION: 1;

export type ValdiWriterEffectiveType = 'boolean' | 'number' | 'string' | 'function' | 'style';

/** An exact authored-expression fact supplied by an integration's type checker. */
export interface ValdiWriterExpressionFact {
	/** UTF-16 source offset, inclusive. */
	start: number;
	/** UTF-16 source offset, exclusive. */
	end: number;
	effectiveType: ValdiWriterEffectiveType;
	/** Typed adapter setters must also accept and clear nullish values. */
	isNullable: boolean;
}

export interface ValdiWriterFacts {
	version: 1;
	expressions: readonly ValdiWriterExpressionFact[];
}

/**
 * A provider guarantee for a pure factory returning nullish or an object with
 * exactly these own data fields. Result fields must remain stable throughout
 * the render; getters or a shared result mutated during render are not valid.
 */
export interface KnownAttributeSpread {
	/** Exact module specifier and imported export (`*` for a namespace). */
	source: string;
	imported: string;
	/** Statically named member path from the imported binding to the factory. */
	members?: readonly string[];
	/** Exact stable own native presentation data fields; never accessors. */
	fields: readonly string[];
	/** Every successful return must make `result == null` false; throwing is unchanged. */
	nonNull?: boolean;
	/** Use signal-aware style-object bindings; fields must include style. Omitted retains CSS text. */
	style?: 'object';
	/** Opt-in native JSX expression shorthand, passed as one argument to this factory. */
	jsxAttribute?: string;
}

/**
 * An import that is one of Octane's built-in hooks under another name, as a
 * bundler proves it by following re-exports and aliases into other modules.
 */
export interface BuiltinHookImport {
	/** Exact module specifier and imported export. */
	source: string;
	imported: string;
	/** The built-in hook the import is, such as `useLayoutEffect`. */
	hook: string;
}

/**
 * What a call to `imported` from `request` reaches in the module that defines
 * it, and an opaque description of what the call returns. `args` describes what
 * the call proves about each argument, or is `null` for a spread. `context` says
 * where a call outside render runs.
 */
export type ImportedCallCheck = (
	request: string,
	imported: string,
	args: readonly unknown[] | null,
	context?: unknown,
) => {
	found: { code: string; message: string; source: string; location: string }[];
	returned: unknown;
};

/**
 * The values a compiler memo export renders from its props, each a member path
 * joined with dots: `content` is a prop, `config.icon` a member of one, and `''`
 * the props object itself, so every prop.
 */
export type CompilerMemoRenderedProps = readonly string[];

export interface CompileOptions {
	/** Preserve TypeScript syntax and declaration comments for DOM/SSR and Valdi. */
	output?: 'js' | 'ts';
	mode?: 'client' | 'server';
	hmr?: boolean | 'vite' | 'webpack';
	dev?: boolean;
	/** Assert pure immutable-snapshot renders, enable bounded checks, and trust production call memoization. */
	strong?: boolean;
	/** Strong diagnostics check a call through one of these as a call to its built-in. Output does not change. */
	builtinHookImports?: readonly BuiltinHookImport[];
	/** Strong diagnostics report what this finds a render call to an import reaches. Output does not change. */
	importedCall?: ImportedCallCheck;
	profile?: boolean;
	profileFilename?: string;
	/** Include out-of-band source-origin inspection data. */
	inspect?: boolean;
	/** Diagnostic escape hatches for production compiler memoization. */
	autoMemo?: boolean;
	inlineHookMemo?: boolean;
	dataCallbackHooks?: readonly string[];
	/** Exact authored-source facts from octane/compiler/typescript. */
	textTypeFacts?: TextTypeFacts;
	/** Trusted provider contracts for pure, fixed-shape native attribute factories. */
	knownAttributeSpreads?: readonly KnownAttributeSpread[];
	/** Opt in to fixed primitive child props by name. Keep text and IDs live to share extracted programs. */
	domBindingFixedProps?: readonly string[];
	/**
	 * Bind signal handles that reach opaque holes, such as `{row.label as string}`,
	 * in every module. By default only modules with an import from
	 * `octane/signals` (a type-only `SignalHandle` import is enough), and
	 * `$`-named expressions anywhere, bind handles, so plain apps do not ship the
	 * signal binding runtime. Enable it for untyped components that render
	 * handles from a lazily loaded signals engine.
	 * @default false
	 */
	opaqueSignalHandles?: boolean;
	/** Optional exact attribute-expression proofs; used only by the Valdi target. */
	valdiWriterFacts?: ValdiWriterFacts;
	/**
	 * Trusted bundler/provider proof of an already initialized, immutable CSS
	 * class string. `property` is null for a named string import, or the static
	 * member name for a default/namespace import. Returning undefined leaves the
	 * expression dynamic. The host must preserve the stylesheet's side effects.
	 */
	resolveCssModuleConstant?: (
		request: string,
		imported: string,
		property: string | null,
	) => string | undefined;
	/**
	 * CSS modules whose extraction depends on retaining a live export. Keep one
	 * original class read in each static host subtree that uses such a module;
	 * unused/lazy component styles then retain their normal bundler ownership.
	 */
	preserveCssModuleReferences?: readonly string[];
	renderer?: CompileRenderer;
	rendererBoundaries?: Readonly<Record<string, Readonly<Record<string, CompileRendererBoundary>>>>;
	rendererRegistry?: Readonly<
		Record<
			string,
			{
				module: string;
				target: 'dom' | 'universal' | 'valdi';
				server?: string;
				capabilities?: readonly string[];
			}
		>
	>;
	universalRuntime?: { runtime: string; thread: 'background' | 'main-thread' };
	clientOnlyImports?: readonly unknown[];
	isVoidComponentImport?: (request: string, imported: string) => boolean;
	/** Whether an imported component's module published a compiler memo proof for it. */
	isCompilerMemoImport?: (request: string, imported: string) => boolean;
	/**
	 * The values an imported memo export renders from its props, as its module
	 * published them in `compilerMemoRenderedProps`.
	 */
	compilerMemoImportRenderedProps?: (
		request: string,
		imported: string,
	) => CompilerMemoRenderedProps | null | undefined;
	/** Whether an imported component's module published it as a lite export. */
	isLiteComponentImport?: (request: string, imported: string) => boolean;
	/** Whether a Strong module published an export whose lite subtree holds hook state. */
	isStrongLiteComponentImport?: (request: string, imported: string) => boolean;
	/** Whether a lite import's module also published its body root as anchorless-safe. */
	isAnchorlessComponentImport?: (request: string, imported: string) => boolean;
	isDescriptorChildrenImport?: (request: string, imported: string) => boolean;
	/** The prop each member of an imported component supplies (`propSlot`), by member name. */
	propSlotsForImport?: (
		request: string,
		imported: string,
	) => ReadonlyMap<string, string> | undefined;
	/** Preserve the compiler's existing experimental integration options. */
	[option: string]: unknown;
}

export interface CompilePosition {
	offset: number;
	line: number;
	column: number;
}

/** A source replacement, as offsets into the module text the compiler received. */
export interface CompileEdit {
	start: number;
	end: number;
	text: string;
}

/**
 * How to resolve a diagnostic. `edits` are applied together, or not at all;
 * a suggestion without them names the replacement in `message` only.
 */
export interface CompileSuggestion {
	message: string;
	/** The Octane hook the replacement uses, such as `useLazyRef`. */
	hook?: string;
	edits?: readonly CompileEdit[];
}

/** Rename an event attribute, such as a native text `onChange` to `onInput`. */
export interface CompileAttributeSuggestion {
	start: CompilePosition;
	end: CompilePosition;
	attribute: string;
}

export interface CompileDiagnostic {
	code: string;
	severity: 'warning' | 'error' | 'hint';
	message: string;
	filename: string;
	start: CompilePosition;
	end: CompilePosition;
	suggestions?: readonly (CompileSuggestion | CompileAttributeSuggestion)[];
	/** For a call that reaches the problem in another module, under `strongImports`. */
	cause?: CompileDiagnosticCause;
}

/** The expression a call reaches in another module. Calls that reach one share it. */
export interface CompileDiagnosticCause {
	/** The diagnostic's message without the call. */
	message: string;
	/** The expression's source text. */
	source: string;
	/** Its file, relative to the project root, and line: `src/clock.ts:3`. */
	location: string;
}

export interface CompileSourceMap {
	version: number;
	sources: string[];
	sourcesContent?: (string | null)[];
	names: string[];
	mappings: string;
	file?: string;
	sourceRoot?: string;
}

/** Parser-specific node fields remain opaque to ordinary compiler consumers. */
export interface CompilerAstNode {
	type: string;
	start?: number;
	end?: number;
	loc?: {
		start: { line: number; column: number };
		end: { line: number; column: number };
	} | null;
	[field: string]: unknown;
}

export interface CompilerProgram extends CompilerAstNode {
	type: 'Program';
	sourceType: 'script' | 'module';
	body: CompilerAstNode[];
}

export interface CompileParseError extends Error {
	code?: string;
	pos?: number;
	raisedAt?: number;
	end?: number;
	loc?: CompilerAstNode['loc'];
	fileName: string | null;
	type: 'fatal' | 'usage';
}

export type CompileCodeMapping = Mapping<
	CodeInformation & { customData: Record<string, unknown> }
> & { generatedLengths: number[] };

export interface VolarCompileResult {
	code: string;
	mappings: CompileCodeMapping[];
	cssMappings: CompileCodeMapping[];
	scriptMappings: CompileCodeMapping[];
	errors: CompileParseError[];
	sourceAst: CompilerProgram;
	generatedAst: CompilerProgram;
	diagnostics: readonly CompileDiagnostic[];
}

export interface CompileInspection {
	ast: CompilerProgram;
	templates: {
		name: string | null;
		ast: unknown;
		html: string;
		raw?: string;
		/** Client templates: the namespace flag passed to `template()`. */
		ns?: number;
		/** Client templates: a raw multi-root template's root count, else 0. */
		frag?: number;
		origins: {
			start: number;
			end: number;
			srcStart: number;
			srcEnd: number;
			kind: string;
		}[];
	}[];
	segments: {
		genLine: number;
		genCol: number;
		genEndCol: number | null;
		srcStart: number;
		srcEnd: number | null;
	}[];
	aliases: { srcStart: number; srcEnd: number; ofStart: number }[];
}

export interface CompileResult {
	code: string;
	/** Present for output: 'ts'. Templates are lowered; no JSX remains. */
	lang?: 'ts';
	map: CompileSourceMap;
	diagnostics: readonly CompileDiagnostic[];
	inspect?: CompileInspection;
	universalRuntime?: CompileOptions['universalRuntime'];
	/** This module contains compiler-proven signal declarations or native reads. */
	streamedSignals?: true;
	/** Exports carrying a production compiler memo proof; build-time adapter metadata. */
	compilerMemoExports?: readonly string[];
	/**
	 * `[export, paths]` for each `compilerMemoExports` entry that renders a value
	 * from its props; build-time adapter metadata for
	 * `compilerMemoImportRenderedProps`.
	 */
	compilerMemoRenderedProps?: readonly (readonly [string, CompilerMemoRenderedProps])[];
	/** Production client constants used by compiled binding views; build-time adapter metadata. */
	bindingConstants?: {
		version: 1;
		source: string;
		names: readonly string[];
	};
}

/** Compile authored TSRX/JSX to JavaScript, or TypeScript for DOM/SSR and Valdi. */
export function compile(
	source: string,
	filename: string,
	options: CompileOptions & { inspect: true },
): CompileResult & { inspect: CompileInspection };
export function compile(source: string, filename: string, options?: CompileOptions): CompileResult;

/**
 * Every diagnostic a module produces, where `compile()` throws the first error.
 * Strong violations are all reported, with their suggestions. `error` is any
 * other compilation failure; code generation did not run, so diagnostics only
 * it would raise are absent.
 */
export function collectDiagnostics(
	source: string,
	filename: string,
	options?: CompileOptions,
): { diagnostics: CompileDiagnostic[]; error: unknown };

/**
 * The "Move to module worker" action at `offset` of a Strong module: the
 * handler, effect, `useMemo` callback or render region there becomes an export
 * of the file's `module worker` block, and its place calls that export. The
 * result names the region's verdict, with `edits` only when a worker helps and
 * the move keeps the code's behavior; apply them together. Null when nothing
 * at `offset` can move, or the module is not Strong.
 */
export function moveToWorker(
	source: string,
	filename: string,
	offset: number,
	options?: CompileOptions & {
		/** The export's name, in place of one derived from the region. */
		name?: string;
	},
): CompileSuggestion | null;

/**
 * Produce typed virtual TSX and authored-source mappings for language tooling.
 * `intrinsics` selects its JSX type namespace independently of the runtime
 * renderer and any authored pragma.
 */
export function compileToVolarMappings(
	source: string,
	filename?: string,
	options?: {
		loose?: boolean;
		renderers?: unknown;
		intrinsics?: string;
		strong?: boolean;
		builtinHookImports?: readonly BuiltinHookImport[];
		knownAttributeSpreads?: readonly KnownAttributeSpread[];
	},
): VolarCompileResult;

/** @internal Shared authored-JSX diagnostic analysis for compiler integrations. */
export function __analyzeNativeChangeDiagnostics(
	ast: { type: string; body?: readonly unknown[] },
	source: string,
	filename?: string,
	options?: Pick<CompileOptions, 'renderer' | 'rendererBoundaries' | 'rendererRegistry'> & {
		dom?: boolean;
	},
): {
	diagnostics: CompileDiagnostic[];
	classifications: Map<number, 'safe' | 'runtime-check' | 'statically-warned'>;
};
