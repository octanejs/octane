import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runCodemod } from '../dist/index.js';
import { bundleRuntime, installDOM } from './bundle-runtime.js';

// Octane's Base UI takes only a function as `render`. Upstream cloned an
// element with `mergeProps(props, element.props)`; the migrated function keeps
// that merge, run here through Base UI's own `mergeProps`.
it("renders a migrated Base UI `render` element with Base UI's props merged as upstream did", async () => {
	const project = await mkdtemp(path.join(os.tmpdir(), 'octane-base-ui-render-'));
	const dom = installDOM();
	try {
		const peers = path.join(import.meta.dirname, '../node_modules');
		const modules = path.join(project, 'node_modules');
		await mkdir(path.join(modules, '@octanejs/base-ui'), { recursive: true });
		await Promise.all(
			['react', 'react-dom', 'octane'].map((name) =>
				symlink(path.join(peers, name), path.join(modules, name), 'dir'),
			),
		);
		const mergeProps = path.join(import.meta.dirname, '../../base-ui/src/merge-props/index.ts');
		const files = {
			'package.json': '{}',
			'tsconfig.json':
				'{"compilerOptions":{"strict":true,"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'node_modules/@octanejs/base-ui/package.json': JSON.stringify({
				name: '@octanejs/base-ui',
				type: 'module',
				exports: { './menu': './menu.tsrx', './merge-props': './merge-props.js' },
			}),
			'node_modules/@octanejs/base-ui/merge-props.js': `export { mergeProps } from ${JSON.stringify(mergeProps)};`,
			// A trigger that renders as Base UI's do: through the function, with its own props.
			'node_modules/@octanejs/base-ui/menu.tsrx': `export const log: string[] = [];
				function Trigger({ render }: { render: unknown }) {
					if (typeof render !== 'function') throw new Error('render takes only a function');
					return render({ id: 'base', className: 'base', 'data-base': '', onClick: () => log.push('base') }, {});
				}
				export const Menu = { Trigger };`,
			'App.tsx': `import { Menu } from '@base-ui/react/menu';
				export function App({ onMine }: { onMine(): void }) {
					return (
						<div>
							<Menu.Trigger render={<button id="mine" className="mine" onClick={onMine}>Open</button>} />
							<Menu.Trigger render={<a id="link" href="/docs">Docs</a>} />
						</div>
					);
				}`,
		};
		await Promise.all(
			Object.entries(files).map(([name, code]) => writeFile(path.join(project, name), code)),
		);
		const { files: report } = await runCodemod([path.join(project, 'App.tsx')], {
			root: project,
			write: false,
		});
		const [app] = report;
		expect([...app.notes, ...app.diagnostics]).toEqual([]);
		await writeFile(path.join(project, 'App.tsrx'), app.code);

		const client = await bundleRuntime(
			project,
			'client',
			"export { App } from './App.tsrx'; export { log } from '@octanejs/base-ui/menu'; export { createRoot } from 'octane';",
		);
		const host = document.body.appendChild(document.createElement('div'));
		const root = client.createRoot(host);
		try {
			root.render(client.App, { onMine: () => client.log.push('mine') });
			// The element's own props win; Base UI's others pass through.
			const button = /** @type {HTMLButtonElement} */ (host.querySelector('#mine'));
			const link = /** @type {HTMLAnchorElement} */ (host.querySelector('#link'));
			expect(host.querySelector('#base')).toBeNull();
			expect([
				button.textContent,
				[...button.classList].sort(),
				button.hasAttribute('data-base'),
			]).toEqual(['Open', ['base', 'mine'], true]);
			expect([
				link.textContent,
				link.getAttribute('href'),
				link.className,
				link.hasAttribute('data-base'),
			]).toEqual(['Docs', '/docs', 'base', true]);
			// Both handlers run, the element's first.
			button.click();
			expect(client.log).toEqual(['mine', 'base']);
		} finally {
			root.unmount();
		}
	} finally {
		dom.window.close();
		vi.unstubAllGlobals();
		await rm(project, { recursive: true, force: true });
	}
});
