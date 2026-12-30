import { createHash } from 'node:crypto';
import { parseModule } from '@tsrx/core';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compiler/compile.js';
import { createOctaneCompiler } from '../../src/compiler/bundler.js';

const source = `
module server {
	import { basename as base } from 'node:path';
	export async function greet(name: string) {
		return 'hello ' + base(name);
	}
	export const add = (a: number, b: number) => a + b;
}

import { greet as callGreet, add } from 'server';

export function App() @{
	<button onClick={() => callGreet('/tmp/octane')}>{'Sum: ' + add(1, 2)}</button>
}
`;

const filename = '/src/App.tsrx';
const hash = (name: string) =>
	createHash('sha256')
		.update(filename + '#' + name)
		.digest('hex')
		.slice(0, 8);

describe('module server compilation', () => {
	it('emits browser RPC stubs without shipping the server implementation', () => {
		const code = compile(source, filename, { mode: 'client' }).code;
		expect(code).toContain('__serverRpc as _$__serverRpc');
		expect(code).toContain(`_$__serverRpc("${hash('greet')}", args)`);
		expect(code).toContain(`_$__serverRpc("${hash('add')}", args)`);
		// Once per module, so only pages that can call the server preload a reader.
		expect(code.match(/_\$__serverRpcPreload\(\)/g)).toHaveLength(1);
		// Their devalue results seed hydration, so the module installs the decoder.
		expect(code.match(/_\$__serverRpcSeeds\(\)/g)).toHaveLength(1);
		expect(compile('export const x = 1;', filename, { mode: 'client' }).code).not.toContain(
			'__serverRpcPreload',
		);
		expect(code).not.toContain('node:path');
		expect(code).not.toContain('hello ');
	});

	it('emits a server namespace, external imports, and dev registrations', () => {
		const code = compile(source, filename, { mode: 'server' }).code;
		const output = parseModule(code, 'compiled.js');
		expect(code).toContain('export const _$_server_$_ = (() => {');
		expect(
			output.body.some(
				(node) => node.type === 'ImportDeclaration' && node.source.value === 'node:path',
			),
		).toBe(true);
		expect(code).toContain('server["greet"] = _$__serverFunction(greet, "greet")');
		expect(code).toContain(`set("${hash('greet')}", ["${filename}", "greet"])`);
		expect(code).toContain('const callGreet = _$_server_$_["greet"]');
	});

	it('supports aliased exports only when they resolve to local functions', () => {
		const aliased = `
module server {
	function implementation(value: string) { return value; }
	const alias = implementation;
	export { alias as invoke };
}
import { invoke } from 'server';
`;
		const client = compile(aliased, filename, { mode: 'client' }).code;
		const server = compile(aliased, filename, { mode: 'server' }).code;
		expect(client).toContain(`_$__serverRpc("${hash('invoke')}", args)`);
		expect(server).toContain('server["invoke"] = _$__serverFunction(alias, "invoke")');

		expect(() =>
			compile(`module server { export const value = 42; }`, filename, { mode: 'server' }),
		).toThrow(/initialized with a function/);
		expect(() =>
			compile(`module server { const value = 42; export { value }; }`, filename, {
				mode: 'server',
			}),
		).toThrow(/reference local functions/);
	});

	it('registers trusted final ServerCallContext and keeps it out of browser arguments', () => {
		const contextual = `
module server {
	import type { ServerCallContext } from 'octane/server';
	export async function save(value: string, context: ServerCallContext) {
		return context.viewer ? value : 'anonymous';
	}
}
import { save } from 'server';
export function App() @{ <button onClick={() => save('draft')}>Save</button> }
`;
		const client = compile(contextual, filename, { mode: 'client' }).code;
		const server = compile(contextual, filename, { mode: 'server' }).code;
		expect(client).toContain(`_$__serverRpcStream("${hash('save')}", args.slice(0, 1), args[1])`);
		expect(client).not.toContain('context.viewer');
		// Streamed results are JSON values: no devalue seeds to decode.
		expect(client).not.toContain('__serverRpcSeeds');
		expect(server).toContain('__registerServerFunction');
		expect(server).toContain(`id: "${hash('save')}"`);
		expect(server).toContain(`module: "${filename}"`);
		expect(server).toContain('export: "save"');
	});

	it('only recognizes the trusted context type in final position', () => {
		const untrusted = `module server {
		interface ServerCallContext { viewer: unknown }
		export function inspect(context: ServerCallContext) { return context.viewer; }
	}`;
		expect(compile(untrusted, filename, { mode: 'server' }).code).not.toContain(
			'__registerServerFunction',
		);
		expect(() =>
			compile(
				`module server {
					import type { ServerCallContext } from 'octane/server';
					export function invalid(context: ServerCallContext, value: string) { return value; }
				}`,
				filename,
				{ mode: 'server' },
			),
		).toThrow(/final parameter/);
	});

	it('rejects invalid local server imports and duplicate submodules', () => {
		expect(() =>
			compile(`import { nope } from 'server'; export function App() @{ <p /> }`, filename),
		).toThrow(/no `module server`/);
		expect(() =>
			compile(`module server { export function ok() {} } import { nope } from 'server';`, filename),
		).toThrow(/does not export `nope`/);
		expect(() => compile(`module server {} module server {}`, filename)).toThrow(
			/Only one `module server`/,
		);
		expect(() =>
			compile(
				`import { database } from './database.js'; module server { export function save() { return database.save(); } }`,
				filename,
			),
		).toThrow(/declare or import them inside the server block/);
		expect(() =>
			compile(`function nested() { module server { export function nope() {} } }`, filename),
		).toThrow(/only be declared at module level/);
	});
});

describe('`x.tsrx?server` imports', () => {
	// The component file a route's shared loader module imports with `?server`.
	// Its own boundary import names only `greet`; the block exports three.
	const routeSource = `
import { useState } from 'octane';

module server {
	import { basename as base } from 'node:path';
	import type { ServerCallContext } from 'octane/server';
	export async function greet(name: string) {
		return 'hello ' + base(name);
	}
	export const add = (a: number, b: number) => a + b;
	export async function save(value: string, context: ServerCallContext) {
		return context.viewer ? value : 'anonymous';
	}
}

import { greet } from 'server';

export function App() @{
	const [count] = useState(0);
	<button onClick={() => greet('/tmp/octane')}>{'component-template ' + count}</button>
}
`;
	const compiler = createOctaneCompiler({ root: '/' });
	const transform = (id: string, environment: 'client' | 'server') =>
		compiler.transform(routeSource, id, { environment })!;
	const exportedNames = (code: string) =>
		parseModule(code, 'compiled.js').body.flatMap((node) =>
			node.type === 'ExportNamedDeclaration'
				? node.specifiers.map((specifier) => (specifier.exported as { name: string }).name)
				: [],
		);
	const importSources = (code: string) =>
		parseModule(code, 'compiled.js').body.flatMap((node) =>
			node.type === 'ImportDeclaration' ? [node.source.value] : [],
		);

	it('stubs every block export for the browser under the plain file ids, without the component', () => {
		const stubs = transform('/src/App.tsrx?server', 'client');
		expect(stubs.kind).toBe('server-stubs');
		expect(exportedNames(stubs.code)).toEqual(['greet', 'add', 'save']);
		// The same ids the plain file's own boundary import sends, so one server
		// registration answers both.
		const plain = transform('/src/App.tsrx', 'client').code;
		expect(plain).toContain(`_$__serverRpc("${hash('greet')}", args)`);
		expect(stubs.code).toContain(`_$__serverRpc("${hash('greet')}", args)`);
		expect(stubs.code).toContain(`_$__serverRpc("${hash('add')}", args)`);
		expect(stubs.code).toContain(
			`_$__serverRpcStream("${hash('save')}", args.slice(0, 1), args[1])`,
		);
		// Only the RPC client: no component, template, hooks, or server code.
		expect(importSources(stubs.code)).toEqual(['octane/internal/server-rpc']);
		expect(stubs.code).not.toContain('component-template');
		expect(stubs.code).not.toContain('App');
		expect(stubs.code).not.toContain('hello ');
		expect(stubs.map).toMatchObject({ version: 3, sources: ['App.tsrx'] });
	});

	it('re-exports the plain server module block instead of evaluating it again', () => {
		const facade = transform('/src/App.tsrx?server', 'server');
		expect(facade.kind).toBe('server-stubs');
		expect(importSources(facade.code)).toEqual(['./App.tsrx']);
		expect(exportedNames(facade.code)).toEqual(['greet', 'add', 'save']);
		expect(facade.code).toContain('_$_server_$_["greet"]');
		expect(facade.code).not.toContain('rpc_modules');
		expect(facade.code).not.toContain('component-template');
		// The plain module is the one that evaluates and registers the block.
		expect(transform('/src/App.tsrx', 'server').code).toContain('export const _$_server_$_');
	});

	it.each(['client', 'server'] as const)(
		'exports a block re-export named by a reserved word (%s)',
		(environment) => {
			// `delete` is a valid export name but not a binding.
			const source =
				'module server {\n\tasync function remove(id: string) {\n\t\treturn id;\n\t}\n\texport { remove as delete };\n}\n';
			const { code } = compiler.transform(source, '/src/App.tsrx?server', { environment })!;
			expect(exportedNames(code)).toEqual(['delete']);
			if (environment === 'client') expect(code).toContain(`"${hash('delete')}"`);
		},
	);

	it('leaves other queries and files without a block to their own handling', () => {
		expect(transform('/src/App.tsrx?raw', 'client').kind).toBe('compile');
		expect(() =>
			compiler.transform('export function App() @{ <p /> }', '/src/App.tsrx?server', {
				environment: 'client',
			}),
		).toThrow(/has no `module server` declaration/);
		expect(() =>
			compiler.transform(
				'module server { function f() {} export { f as "not-an-identifier" }; }',
				'/src/App.tsrx?server',
				{ environment: 'client' },
			),
		).toThrow(/use an identifier/);
	});
});
