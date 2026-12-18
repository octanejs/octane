import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const LYNX_ROOT = resolve(import.meta.dirname, '..');
const REPOSITORY_ROOT = resolve(LYNX_ROOT, '../..');
const evidence = JSON.parse(
	readFileSync(resolve(LYNX_ROOT, 'audit/runtime-compatibility.json'), 'utf8'),
) as {
	selectedSdk: string;
	selectedRspeedy: string;
	runtimes: Record<string, { compileGraph: string }>;
	universalCoreBuiltins: {
		diagnosedApplicationGlobals: string[];
		documentedOrBaseline: string[];
		microtaskContract: string;
		symbolContract: string;
	};
};
const toolchain = JSON.parse(readFileSync(resolve(LYNX_ROOT, 'audit/toolchain.json'), 'utf8')) as {
	nativeSdk: { version: string };
	packages: Array<{ name: string; version: string }>;
};
// Built-in use may move into shared helpers without changing the native contract.
const universalCore = runtimeSourceGraph(
	resolve(REPOSITORY_ROOT, 'packages/octane/src/universal-core.ts'),
)
	.files.map((filename) => readFileSync(resolve(LYNX_ROOT, filename), 'utf8'))
	.join('\n');
const lifecycleData = readFileSync(resolve(LYNX_ROOT, 'src/core/lifecycle-data.ts'), 'utf8');

function runtimeSourceGraph(entry: string): { files: string[]; packages: string[] } {
	const pending = [entry];
	const files = new Set<string>();
	const packages = new Set<string>();
	while (pending.length > 0) {
		const filename = pending.pop()!;
		if (files.has(filename)) continue;
		files.add(filename);
		const source = readFileSync(filename, 'utf8');
		const parsed = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
		for (const statement of parsed.statements) {
			if (ts.isImportDeclaration(statement)) {
				if (statement.importClause?.isTypeOnly) continue;
			} else if (ts.isExportDeclaration(statement)) {
				if (statement.isTypeOnly) continue;
			} else continue;
			if (!statement.moduleSpecifier) continue;
			if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
			const request = statement.moduleSpecifier.text;
			if (!request.startsWith('.')) {
				packages.add(request);
				continue;
			}
			const resolved = resolve(dirname(filename), request.replace(/\.js$/, '.ts'));
			pending.push(resolved);
		}
	}
	return {
		files: [...files].map((filename) => relative(LYNX_ROOT, filename).replaceAll('\\', '/')).sort(),
		packages: [...packages].sort(),
	};
}

describe('Lynx runtime compatibility evidence', () => {
	it('stays aligned with the immutable SDK and Rspeedy pins', () => {
		expect(evidence.selectedSdk).toBe(toolchain.nativeSdk.version);
		expect(evidence.selectedRspeedy).toBe(
			toolchain.packages.find((entry) => entry.name === '@lynx-js/rspeedy')?.version,
		);
		expect(Object.keys(evidence.runtimes)).toEqual(['main-thread', 'background']);
		expect(
			new Set(Object.values(evidence.runtimes).map((runtime) => runtime.compileGraph)),
		).toEqual(new Set(['packages/rspeedy-plugin-octane/tests/build.test.ts']));
	});

	it('records every non-baseline built-in used by the native universal core', () => {
		expect(universalCore).toContain('.flatMap(');
		expect(universalCore).toContain('.finally(');
		expect(universalCore).toContain('globalThis');
		expect(universalCore).not.toMatch(/\bqueueMicrotask\s*\(/);
		expect(universalCore).not.toMatch(
			/\b(?:FinalizationRegistry|structuredClone|WeakRef)\b|\.(?:toReversed|toSorted)\s*\(/,
		);
		expect(lifecycleData).not.toMatch(/\.at\s*\(/);
		expect(universalCore).toContain("typeof AggregateError === 'function'");
		expect(universalCore).toContain('.description');
		expect(evidence.universalCoreBuiltins.documentedOrBaseline).toEqual(
			expect.arrayContaining([
				'Array.prototype.flatMap',
				'globalThis',
				'Promise.prototype.finally',
				'Symbol.prototype.description',
			]),
		);
		expect(evidence.universalCoreBuiltins.microtaskContract).toMatch(/options\.scheduleMicrotask/);
		expect(evidence.universalCoreBuiltins.symbolContract).toMatch(/Symbol\.prototype\.description/);
		expect(evidence.universalCoreBuiltins.diagnosedApplicationGlobals).toEqual(
			expect.arrayContaining(['queueMicrotask', 'structuredClone']),
		);
	});

	it('keeps background and main-thread runtime ownership in separate source graphs', () => {
		expect(runtimeSourceGraph(resolve(LYNX_ROOT, 'src/root.ts'))).toEqual({
			files: [
				'src/core/background-lifecycle.ts',
				'src/core/client-driver.ts',
				'src/core/environment.ts',
				'src/core/host-props.ts',
				'src/core/lifecycle-data.ts',
				'src/core/native-event-receiver.ts',
				'src/core/native-events.ts',
				'src/core/nodes-ref.ts',
				'src/core/own-symbols.ts',
				'src/core/plain-object.ts',
				'src/core/portal.ts',
				'src/core/profiling.ts',
				'src/core/protocol.ts',
				'src/core/renderer-id.ts',
				// Issue #156 slice 1: the codec is in both graphs by design. Each
				// thread encodes what it sends and decodes what it receives, so
				// shared ownership of the encoding is the point rather than a leak.
				'src/core/transport-codec.ts',
				'src/core/transport.ts',
				'src/core/worklets.ts',
				'src/resource.ts',
				'src/root.ts',
			],
			packages: ['octane/universal/native'],
		});
		expect(runtimeSourceGraph(resolve(LYNX_ROOT, 'src/main-thread.ts'))).toEqual({
			files: [
				'src/core/environment.ts',
				'src/core/first-screen-host.ts',
				'src/core/first-screen.ts',
				'src/core/host-driver.ts',
				'src/core/host-props.ts',
				'src/core/lifecycle-data.ts',
				'src/core/list.ts',
				'src/core/main-thread-worklet-feature.ts',
				'src/core/native-events.ts',
				'src/core/nodes-ref.ts',
				'src/core/own-symbols.ts',
				'src/core/papi.ts',
				'src/core/plain-object.ts',
				'src/core/portal.ts',
				'src/core/profiling.ts',
				'src/core/protocol.ts',
				'src/core/renderer-id.ts',
				// Issue #156 slice 1: the other half of the shared codec above.
				'src/core/transport-codec.ts',
				'src/core/worklets.ts',
				'src/main-renderer.ts',
				'src/main-thread.ts',
				'src/resource.ts',
			],
			packages: ['octane/internal/context', 'octane/internal/universal-children'],
		});
		expect(
			runtimeSourceGraph(resolve(REPOSITORY_ROOT, 'packages/octane/src/internal/context.ts')),
		).toEqual({
			files: [
				'../octane/src/context-identity.ts',
				'../octane/src/function-cache.ts',
				'../octane/src/internal/context.ts',
				'../octane/src/universal-cache.ts',
			],
			packages: [],
		});
		expect(
			runtimeSourceGraph(
				resolve(REPOSITORY_ROOT, 'packages/octane/src/internal/universal-children.ts'),
			),
		).toEqual({
			// Compiled universal output also imports the pure `__methodDep` helper here.
			files: [
				'../octane/src/has-own.ts',
				'../octane/src/internal/universal-children.ts',
				'../octane/src/method-dep.ts',
				'../octane/src/universal-children.ts',
			],
			packages: [],
		});
	});
});
