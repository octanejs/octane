// TypeScript's declaration emit from volar.js JSDoc is checked against this
// formatted file at build time, before the standalone entry is bundled.
export function compileToVolarMappings(
	source: string,
	filename?: string,
	options?: {
		loose?: boolean;
		renderers?: unknown;
		intrinsics?: string;
		defaultIntrinsics?: string;
		strong?: boolean;
		builtinHookImports?: readonly import('./index.js').BuiltinHookImport[];
		knownAttributeSpreads?: readonly import('./index.js').KnownAttributeSpread[];
		importedCall?: import('./index.js').ImportedCallCheck;
	},
): import('./index.js').VolarCompileResult;

/** `compileToVolarMappings` with the project's own `compiler.strongImports` checks, for editors. */
export function compile_to_volar_mappings(
	source: string,
	filename: string,
	options?: {
		loose?: boolean;
		knownAttributeSpreads?: readonly import('./index.js').KnownAttributeSpread[];
	},
): import('./index.js').VolarCompileResult;

/** Virtual TSX and authored ranges used by compiler inspection tooling. */
export function compileTypesInspection(
	source: string,
	filename?: string,
	options?: { renderers?: unknown },
): {
	code: string;
	sourceAst: import('./index.js').CompilerProgram;
	generatedAst: import('./index.js').CompilerProgram;
	segments: (import('./index.js').CompileInspection['segments'][number] & { exact?: true })[];
};
