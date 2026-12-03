import type {
	BuiltinHookImport,
	CompilerProgram,
	CompileDiagnostic,
	CompileSourceMap,
} from './index.js';

/** Options for the plain-module hook transform used by compiler adapters. */
export interface SlotHooksOptions {
	environment?: 'client' | 'server';
	strong?: boolean;
	builtinHookImports?: readonly BuiltinHookImport[];
	hmr?: boolean;
	dev?: boolean;
	profile?: boolean;
	profileFilename?: string;
	inlineHookMemo?: boolean;
	manualSlots?: boolean;
	/** Octane owns the module, so its custom-hook calls get slots without an Octane import or pragma. */
	owned?: boolean;
	/** Opaque activation signal; the transform only checks its presence. */
	universalRuntime?: unknown;
	renderer?: { target?: string };
	isVoidComponentImport?: (request: string, imported: string) => boolean;
}

export interface SlotHooksResult {
	code: string;
	/** The surgical transform preserves source lines and returns no map. */
	map: CompileSourceMap | null;
	/** Nonfatal authored Strong diagnostics, including redundant dependency hints. */
	diagnostics?: readonly CompileDiagnostic[];
}

export interface VoidComponentImport {
	request: string;
	imported: string;
}

/** Returns null when the module can pass through unchanged. */
export function slotHooks(
	source: string,
	id: string,
	options?: SlotHooksOptions,
): SlotHooksResult | null;

export function findVoidRootImports(source: string, id: string): VoidComponentImport[];

export function findVoidComponentImports(
	source: string | CompilerProgram,
	id: string,
): VoidComponentImport[];
