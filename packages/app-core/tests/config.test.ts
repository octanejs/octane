// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveOctaneConfig } from '../src/config.js';

describe('Strong mode configuration', () => {
	it('keeps Strong mode opt-in by default', () => {
		expect(resolveOctaneConfig({}).compiler.strong).toBe(false);
	});

	it.each([true, false])('preserves compiler.strong=%s', (strong) => {
		const config = resolveOctaneConfig({ compiler: { strong } });
		expect(config.compiler.strong).toBe(strong);
		expect(resolveOctaneConfig(config).compiler.strong).toBe(strong);
	});

	it.each(['true', 1, null, {}])('rejects non-boolean compiler.strong=%j', (strong) => {
		expect(() =>
			resolveOctaneConfig({
				compiler: {
					// @ts-expect-error JavaScript configuration still receives runtime validation.
					strong,
				},
			}),
		).toThrow('[octane] compiler.strong must be a boolean when provided.');
	});

	it('keeps compiler.strongImports opt-in and validates it', () => {
		expect(resolveOctaneConfig({}).compiler.strongImports).toBe(false);
		const config = resolveOctaneConfig({ compiler: { strongImports: true } });
		expect(config.compiler.strongImports).toBe(true);
		expect(resolveOctaneConfig(config).compiler.strongImports).toBe(true);
		expect(() =>
			// @ts-expect-error JavaScript configuration still receives runtime validation.
			resolveOctaneConfig({ compiler: { strongImports: 'yes' } }),
		).toThrow('[octane] compiler.strongImports must be a boolean when provided.');
	});
});

describe('proxy trust configuration', () => {
	it('keeps proxy trust opt-in by default', () => {
		expect(resolveOctaneConfig({}).server.trustProxy).toBe(false);
	});

	it.each([true, false])('preserves server.trustProxy=%s', (trustProxy) => {
		expect(resolveOctaneConfig({ server: { trustProxy } }).server.trustProxy).toBe(trustProxy);
	});

	it.each(['false', 'true', 1, null])('rejects non-boolean server.trustProxy=%j', (trustProxy) => {
		expect(() =>
			resolveOctaneConfig({
				server: {
					// @ts-expect-error JavaScript configuration still receives runtime validation.
					trustProxy,
				},
			}),
		).toThrow('[octane] server.trustProxy must be a boolean when provided.');
	});
});

describe('adapter server targets', () => {
	it('accepts the node server target without custom runtime primitives', () => {
		const adapter = { serverTarget: 'node' as const };
		expect(resolveOctaneConfig({ adapter }).adapter).toBe(adapter);
	});

	it('accepts a webworker adapter with platform runtime primitives', () => {
		const adapter = {
			serverTarget: 'webworker' as const,
			runtime: {
				hash: () => '00000000',
				createAsyncContext: <T>() => ({
					run: <R>(_store: T, fn: () => R | Promise<R>) => fn(),
					getStore: (): T | undefined => undefined,
				}),
			},
		};
		expect(resolveOctaneConfig({ adapter }).adapter).toBe(adapter);
	});

	it.each([
		{},
		{ runtime: {} },
		{ runtime: { hash: () => '00000000' } },
		{ runtime: { createAsyncContext: () => ({ run: () => undefined }) } },
	])('rejects a webworker adapter without complete runtime primitives', (shape) => {
		expect(() =>
			resolveOctaneConfig({
				adapter: {
					serverTarget: 'webworker',
					...shape,
				} as never,
			}),
		).toThrow('webworker adapter must provide runtime.hash and runtime.createAsyncContext');
	});

	it('rejects unsupported server targets', () => {
		expect(() =>
			resolveOctaneConfig({
				adapter: {
					// @ts-expect-error Exercise runtime validation for JavaScript configs.
					serverTarget: 'edge',
				},
			}),
		).toThrow("adapter.serverTarget must be 'node' or 'webworker'");
	});
});

describe('server-function security configuration', () => {
	it('keeps explicit streamed-response budgets separate from the request limit', () => {
		const resultLimits = { maxFrameBytes: 2_000_000, maxTotalBytes: 8_000_000, timeoutMs: 5000 };
		expect(resolveOctaneConfig({ server: { rpc: { resultLimits } } }).server.rpc).toEqual({
			allowedOrigins: [],
			maxBodyBytes: 1_048_576,
			resultLimits,
		});
	});

	it.each([
		{ timeoutMs: 0 },
		{ maxFrameBytes: -1 },
		{ maxTotalBytes: 1.5 },
		{ maxFrameBytes: 2048, maxTotalBytes: 1024 },
	])('rejects invalid streamed-response budgets %j', (resultLimits) => {
		expect(() => resolveOctaneConfig({ server: { rpc: { resultLimits } } })).toThrow(
			'resultLimits',
		);
	});

	it('defaults to a one-mebibyte same-origin request policy', () => {
		expect(resolveOctaneConfig({}).server.rpc).toEqual({
			allowedOrigins: [],
			maxBodyBytes: 1_048_576,
		});
	});

	it('normalizes configured additional browser origins', () => {
		expect(
			resolveOctaneConfig({
				server: {
					rpc: {
						allowedOrigins: ['HTTPS://Trusted.Octane.Test:443'],
						maxBodyBytes: 4096,
					},
				},
			}).server.rpc,
		).toEqual({
			allowedOrigins: ['https://trusted.octane.test'],
			maxBodyBytes: 4096,
		});
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		'rejects the invalid maximum request size %s',
		(maxBodyBytes) => {
			expect(() => resolveOctaneConfig({ server: { rpc: { maxBodyBytes } } })).toThrow(
				'server.rpc.maxBodyBytes must be a positive safe integer',
			);
		},
	);

	it.each([
		'*',
		'null',
		'http://trusted.octane.test/path',
		'https://trusted.octane.test?token=secret',
		'https://user:password@trusted.octane.test',
		'file:///tmp/action',
	])('rejects the unsafe allowed origin %s', (origin) => {
		expect(() => resolveOctaneConfig({ server: { rpc: { allowedOrigins: [origin] } } })).toThrow(
			'server.rpc.allowedOrigins must contain only HTTP or HTTPS origins',
		);
	});

	it('rejects a non-array origin allowlist', () => {
		expect(() =>
			resolveOctaneConfig({
				server: {
					rpc: {
						// @ts-expect-error JavaScript configuration still receives runtime validation.
						allowedOrigins: 'https://trusted.octane.test',
					},
				},
			}),
		).toThrow('server.rpc.allowedOrigins must be an array');
	});
});

describe('router route configuration', () => {
	// A config built without the class (a plain object, or a JSON-shaped config)
	// meets the same rules as `new RouterRoute()`.
	it.each([
		[{ routes: './src/routes.ts' }, 'RouterRoute `routes` must be a project-root module ID'],
		[
			{ routes: '/src/routes.ts', hydrate: 'islands' },
			"RouterRoute hydrates fully: `hydrate` can only be 'full'",
		],
	])('rejects the router route %j', (options, message) => {
		expect(() =>
			resolveOctaneConfig({
				router: {
					// @ts-expect-error JavaScript configuration still receives runtime validation.
					routes: [{ type: 'router', path: '/', before: [], ...options }],
				},
			}),
		).toThrow(message);
	});
});
