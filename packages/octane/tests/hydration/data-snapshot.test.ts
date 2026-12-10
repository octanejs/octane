import { expect, it, vi } from 'vitest';
import { createDataStore } from '../../src/data/index.js';
import * as ClientData from '../../src/data/octane.js';
import * as ServerData from '../../src/data/octane.server.js';
import { act, hydrateRoot } from '../../src/runtime.js';
import { renderToString } from '../../src/runtime.server.js';
import { createServer, todos } from '../_data-todos.js';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

const source = `import { useReadSnapshot } from 'octane/data/octane';
export function Title(props) @{
	const { value, status } = useReadSnapshot(props.handle, { fetch: false });
	<output>{(value?.[0]?.title ?? status) as string}</output>
}`;
const options = {
	id: '/src/title.tsrx',
	runtimeModules: { 'octane/data/octane': ClientData, 'octane/data/octane/server': ServerData },
};

it('renders pending on the server, hydrates a seeded snapshot and observes updates without fetching', async () => {
	const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
	const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
	const { transport, rows, log } = createServer();
	const rendering = createDataStore({ transport });
	const handle = rendering.read(todos);
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.Title, { handle }).html;
	expect(container.querySelector('output')?.textContent).toBe('pending');

	await rendering.publish(todos, undefined, rows);
	container.innerHTML = renderToString(server.Title, { handle }).html;
	const output = container.querySelector('output')!;
	expect(output.textContent).toBe('Tides');
	const store = createDataStore({ transport, seed: rendering.dehydrate() });
	const onRecoverableError = vi.fn();
	const root = await act(() =>
		hydrateRoot(container, client.Title, { handle: store.read(todos) }, { onRecoverableError }),
	);
	try {
		expect(container.querySelector('output')).toBe(output);
		expect(output.textContent).toBe('Tides');
		await act(() => store.publish(todos, undefined, [{ id: 'a', title: 'Atoll', done: true }]));
		expect(output.textContent).toBe('Atoll');
		expect(onRecoverableError).not.toHaveBeenCalled();
		expect(log).toEqual([]);
	} finally {
		root.unmount();
		await store.dispose();
		await rendering.dispose();
	}
});

it('directs JavaScript snapshot callers to useReadSnapshot before reading the handle', () => {
	const handle = createDataStore({ transport: createServer().transport }).read(todos);
	const getSnapshot = vi.spyOn(handle, 'getSnapshot');
	function Legacy() {
		// @ts-expect-error JavaScript callers can still pass the removed options.
		ServerData.useRead(handle, { suspend: false, fetch: false });
		return null;
	}
	expect(() => renderToString(Legacy, {})).toThrow(/useReadSnapshot/);
	expect(getSnapshot).not.toHaveBeenCalled();
});
