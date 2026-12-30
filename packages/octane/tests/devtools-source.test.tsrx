// #3132: dev-compiled templates stamp EVERY host element with its authored
// location, and the devtools hook's sourceFor() reads it back.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import {
	__devtoolsSetSourceComponents,
	installDevtoolsGlobal,
	type OctaneDevtoolsHook,
} from '../src/devtools-hook';
import { sourceComponents } from '../src/runtime/engine';
import { SourcesApp } from './_fixtures/devtools-sources.tsrx';
import { act, mount } from './_helpers';

const FIXTURE = 'packages/octane/tests/_fixtures/devtools-sources.tsrx';
// The octane-prod project compiles without dev, which stamps nothing.
const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';

function hook(): OctaneDevtoolsHook {
	// What a profile build's runtime does; this project compiles dev without profile.
	installDevtoolsGlobal();
	__devtoolsSetSourceComponents(sourceComponents);
	return globalThis.__OCTANE_DEVTOOLS__!;
}

// Each element resolves to the full fixture path, at the column where its own
// opening tag starts: static elements, component output, @if arms and
// multi-root fragments included. Its components chain names the hookless
// (Badge) or hookful (Stat) child that wrote it, then any wrapper (the hookless
// Panel), then SourcesApp, skipping the @if arm in between.
function expectEveryElementLocated(container: Element): void {
	// A <template>'s children live in its content fragment, out of the tree.
	const elements = [...container.querySelectorAll('*')];
	elements.push(
		...container
			.querySelector<HTMLTemplateElement>(':scope > main > template')!
			.content.querySelectorAll('*'),
	);
	expect(elements.map((el) => el.localName)).toEqual([
		'main',
		'h1',
		'em',
		'i',
		'p',
		'strong',
		'a',
		'section',
		'b',
		'aside',
		'var',
		'footer',
		'svg',
		'template',
		'g',
		'template',
		'u',
	]);
	for (const el of elements) {
		const source = hook().sourceFor(el);
		if (!dev) {
			expect(source, el.localName).toBeNull();
			continue;
		}
		expect(source, el.localName).not.toBeNull();
		// The bundler's canonical id: root-relative, so it is the Vite URL too.
		expect(source!.file).toBe(`/${FIXTURE}`);
		const lines = readFileSync(`.${source!.file}`, 'utf8').split('\n');
		const line = lines[source!.line - 1];
		expect(line.slice(source!.column), el.localName).toMatch(new RegExp(`^<${el.localName}[ >]`));
		const owner =
			el.localName === 'em' || el.localName === 'i'
				? ['Badge']
				: el.localName === 'aside'
					? ['Panel']
					: el.localName === 'var'
						? ['Stat', 'Panel']
						: [];
		expect(
			source!.components.map((c) => c.name),
			el.localName,
		).toEqual([...owner, 'SourcesApp']);
		for (const component of source!.components) {
			expect(component.file).toBe(source!.file);
			expect(lines[component.line! - 1].slice(component.column)).toMatch(
				new RegExp(`^(export )?function ${component.name}\\(`),
			);
		}
	}
	expect(hook().sourceFor(document.createElement('div'))).toBeNull();
}

describe('devtools sourceFor', () => {
	let server: ReturnType<typeof import('./_server-fixture').loadServerFixture>;
	beforeAll(async () => {
		const { loadServerFixture } = await import('./_server-fixture');
		server = loadServerFixture(FIXTURE);
	}, 30_000);

	it('locates every host element of a client mount', () => {
		const { container, unmount } = mount(SourcesApp, { show: true });
		try {
			expectEveryElementLocated(container);
		} finally {
			unmount();
		}
	});

	it('names the other components when one has a throwing displayName getter', () => {
		// A hydration mismatch report names its component through the same walk.
		function Child() {}
		function Parent() {}
		Object.defineProperty(Parent, 'displayName', {
			get() {
				throw new Error('displayName getter');
			},
		});
		const parent = { kind: 'root', body: Parent, parent: null };
		const child = { kind: 'dynamic', body: Child, parent: null, parentBlock: parent };
		expect(sourceComponents(child).map((component) => component.name)).toEqual([
			'Child',
			'Unknown',
		]);
	});

	it('locates every adopted element after hydration', async () => {
		const container = document.createElement('div');
		document.body.append(container);
		container.innerHTML = renderToString(server['SourcesApp'], { show: true }).html;
		const main = container.querySelector('main');
		const root = hydrateRoot(container, SourcesApp, { show: true });
		try {
			await act(() => {});
			expect(container.querySelector('main')).toBe(main);
			expectEveryElementLocated(container);
		} finally {
			root.unmount();
			container.remove();
		}
	});
});
