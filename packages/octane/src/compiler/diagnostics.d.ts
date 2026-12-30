export type StrongDiagnosticCategory =
	'Security' | 'Bugs' | 'Performance' | 'Accessibility' | 'Maintainability';

export interface StrongDiagnosticEntry {
	readonly code: string;
	readonly section: 'effects' | 'state' | 'render' | 'templates' | 'dom' | 'coverage' | 'data';
	/** The strongest severity the code reports. */
	readonly severity: 'error' | 'hint';
	readonly category: StrongDiagnosticCategory;
	/**
	 * `advisory` codes are reported in modules that have not opted into Strong;
	 * `opt-in-only` codes only in modules that have. Absent for the `data` section,
	 * which is not Strong.
	 */
	readonly doctor?: 'advisory' | 'opt-in-only';
	readonly detects: string;
	readonly replacement: string;
	readonly primitives?: readonly string[];
	/** Documentation page for the code. */
	readonly url: string;
}

export const strongDiagnostics: readonly StrongDiagnosticEntry[];

export interface CompilerDiagnosticEntry {
	readonly code: string;
	readonly section:
		| 'templates'
		| 'components'
		| 'hydration'
		| 'renderer-boundaries'
		| 'universal'
		| 'client-only'
		| 'native-reads'
		| 'typescript'
		| 'dom-bindings'
		| 'tooling';
	/** The strongest severity the code reports. */
	readonly severity: 'error' | 'warning' | 'hint';
	readonly category: StrongDiagnosticCategory;
	readonly detects: string;
	readonly replacement: string;
	readonly primitives?: readonly string[];
	/** Documentation page for the code. */
	readonly url: string;
}

/** Every non-Strong compiler and CLI diagnostic, with the URL of its documentation. */
export const compilerDiagnostics: readonly CompilerDiagnosticEntry[];
