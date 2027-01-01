// @vitest-environment node

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build, type Rolldown } from 'vite';
import { octane } from '../../src/compiler/vite.js';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The requests of the parts of `App` in a production build. */
async function buildParts(extension: 'tsx' | 'tsrx', view: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-nested-hydrate-')));
	roots.push(root);
	const files = {
		[`App.${extension}`]: `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { Widget } from './Widget.tsrx';
interface Props { label: string }
export function App(props: Props) ${extension === 'tsx' ? `{ return ${view}; }` : `@{ ${view} }`}`,
		'Widget.tsrx': `export function Widget() @{ <b title="widget" /> }`,
		'package.json': JSON.stringify({ type: 'module', dependencies: { octane: '0.0.0' } }),
	};
	for (const [file, source] of Object.entries(files)) writeFileSync(join(root, file), source);
	const result = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		plugins: [octane({ hmr: false })],
		build: {
			write: false,
			rolldownOptions: {
				input: join(root, `App.${extension}`),
				preserveEntrySignatures: 'strict',
				external: (id) => id === 'octane' || id.startsWith('octane/'),
			},
		},
	});
	const [{ output }] = [result].flat() as Rolldown.RolldownOutput[];
	return output
		.flatMap((chunk) => (chunk.type === 'chunk' ? chunk.moduleIds : []))
		.filter((id) => id.includes('?octane-hydrate='))
		.map((id) => id.split('?')[1])
		.sort();
}

const nest = (kind: string, inner: string) =>
	`<Hydrate ${kind} when={load()}><section>${inner}</section></Hydrate>`;

// Vite reads the language from the end of a module ID and took the `.0` for it.
describe('nested Hydrate parts in a Vite build', () => {
	it.each(['split', 'independent'])(
		'builds %s parts at every depth of a .tsx file',
		async (kind) => {
			const view = nest(kind, nest(kind, nest(kind, '<i />')));
			expect(await buildParts('tsx', `<main>${view}</main>`)).toEqual([
				'octane-hydrate=0',
				'octane-hydrate=0.0&lang.tsx',
				'octane-hydrate=0.0.0&lang.tsx',
			]);
		},
	);

	it('builds a part whose only child is an imported component', async () => {
		const view = nest('independent', '<Hydrate independent when={load()}><Widget /></Hydrate>');
		expect(await buildParts('tsx', `<main>${view}</main>`)).toContain(
			'octane-hydrate=0.0&octane-island-renderer=1&lang.tsx',
		);
	});

	it('keeps the request of a .tsrx file', async () => {
		const view = nest('split', nest('split', '<i />'));
		expect(await buildParts('tsrx', `<main>${view}</main>`)).toEqual([
			'octane-hydrate=0',
			'octane-hydrate=0.0',
		]);
	});
});
