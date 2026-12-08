import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runCodemod } from '../dist/index.js';
import { bundleRuntime, installDOM } from './bundle-runtime.js';

// React gives an element without attributes an empty props object, and a root
// component may destructure it.
it('gives a migrated root component a props object to read', async () => {
	const project = await mkdtemp(path.join(os.tmpdir(), 'octane-root-props-'));
	const dom = installDOM();
	try {
		const modules = path.join(project, 'node_modules');
		await mkdir(modules);
		await symlink(
			path.join(import.meta.dirname, '../node_modules/octane'),
			path.join(modules, 'octane'),
			'dir',
		);
		const files = {
			'package.json': '{}',
			'App.tsx': `export function App({ title = 'Parts' }: { title?: string }) {
	return <h1>{title}</h1>;
}
`,
			'client.tsx': `import { createElement, StrictMode } from 'react';
import { render } from 'react-dom';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { App } from './App';

export const mounts = {
	element: (host: HTMLElement) => createRoot(host).render(<App />),
	strict: (host: HTMLElement) => createRoot(host).render(<StrictMode><App /></StrictMode>),
	factory: (host: HTMLElement) => createRoot(host).render(createElement(App)),
	nullish: (host: HTMLElement) => createRoot(host).render(createElement(App, null)),
	legacy: (host: HTMLElement) => render(<App />, host),
	hydrate: (host: HTMLElement) => hydrateRoot(host, <App />),
};
`,
			'server.tsx': `import { renderToString } from 'react-dom/server';
import { App } from './App';

export const html = () => renderToString(<App />);
`,
		};
		for (const [name, source] of Object.entries(files))
			await writeFile(path.join(project, name), source);
		const { files: report } = await runCodemod([project], { root: project, write: false });
		for (const { output, code } of report) {
			// The mounted components are what matters here, not the element they replace.
			if (output.includes('client')) expect(code).not.toMatch(/<App|createElement\(/);
			await writeFile(path.join(project, output), code);
		}

		const server = await bundleRuntime(project, 'server', "export { html } from './server.tsrx';");
		const html = server.html();
		expect(html).toContain('Parts');
		const client = await bundleRuntime(
			project,
			'client',
			"export { mounts } from './client.tsrx';",
		);
		for (const [name, mount] of Object.entries(client.mounts)) {
			const host = document.createElement('div');
			if (name === 'hydrate') host.innerHTML = html;
			mount(host);
			expect(host.textContent, name).toBe('Parts');
		}
	} finally {
		vi.unstubAllGlobals();
		dom.window.close();
		await rm(project, { recursive: true, force: true });
	}
});
