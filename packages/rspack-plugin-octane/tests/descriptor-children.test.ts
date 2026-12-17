import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadDescriptorChildrenImports } from '../src/descriptor-children.js';

let root: string;

function write(relativePath: string, code: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, code);
	return file;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'octane-descriptor-cycle-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

it('does not inspect Octane runtime imports when a built-in is a JSX tag', async () => {
	const importer = write(
		'src/App.tsrx',
		`import { Hydrate } from 'octane'; export function App() @{ <Hydrate><main /></Hydrate> }`,
	);
	const getResolve = vi.fn();
	const result = await loadDescriptorChildrenImports(
		{ getResolve },
		`import { Hydrate } from 'octane'; export function App() @{ <Hydrate><main /></Hydrate> }`,
		importer,
	);
	expect(result).toBeNull();
	expect(getResolve).not.toHaveBeenCalled();
});

it('settles concurrent cyclic re-export lookups without claiming an unmarked component', async () => {
	const first = write('src/first.ts', `export { Slot } from './second.ts';\n`);
	const second = write('src/second.ts', `export { Slot } from './first.ts';\n`);
	const importer = write(
		'src/App.tsrx',
		`import { Slot as First } from './first.ts';
import { Slot as Second } from './second.ts';
export function App() @{ <main><First /><Second /></main> }
`,
	);
	const dependencies: string[] = [];
	const context = {
		getResolve: () => async (issuer: string, request: string) => resolve(issuer, request),
		addDependency: (filename: string) => dependencies.push(filename),
	};
	const proof = await loadDescriptorChildrenImports(
		context,
		`import { Slot as First } from './first.ts';
import { Slot as Second } from './second.ts';
export function App() @{ <main><First /><Second /></main> }
`,
		importer,
	);
	expect(proof).toBeNull();
	expect(new Set(dependencies)).toEqual(new Set([first, second]));
});

it('carries prop slots through a renaming re-export and watches both files', async () => {
	const item = write(
		'src/item.tsrx',
		`import { propSlot } from 'octane';
function Root(props) @{ <div /> }
export const ActionItem = Object.assign(Root, { Input: propSlot(Root, 'input') });
`,
	);
	const barrel = write('src/barrel.ts', `export { ActionItem as Item } from './item.tsrx';\n`);
	const source = `import { Item } from './barrel.ts';
export function App() @{ <Item><Item.Input message="a" /></Item> }
`;
	const importer = write('src/App.tsrx', source);
	const dependencies: string[] = [];
	const proof = await loadDescriptorChildrenImports(
		{
			getResolve: () => async (issuer: string, request: string) => resolve(issuer, request),
			addDependency: (filename: string) => dependencies.push(filename),
		},
		source,
		importer,
	);
	expect(proof?.propSlotsForImport('./barrel.ts', 'Item')).toEqual(new Map([['Input', 'input']]));
	expect(proof?.isDescriptorChildrenImport('./barrel.ts', 'Item')).toBe(false);
	expect(proof?.propSlotsForImport('./barrel.ts', 'Other')).toBeUndefined();
	expect(new Set(dependencies)).toEqual(new Set([item, barrel]));
});

it('keeps the contract of an imported component that gains or replaces members', async () => {
	write(
		'src/item.tsrx',
		`import { descriptorChildren, propSlot } from 'octane';
export const Item = descriptorChildren(Impl);
Item.Input = propSlot(Item, 'input');
`,
	);
	write(
		'src/extended.ts',
		`import { propSlot } from 'octane';
import { Item } from './item.tsrx';
import { Missing } from './missing.tsrx';
export const Extended = Object.assign(Item, { Extra: propSlot(Item, 'extra'), Icon });
export const Decorated = Object.assign(Item, { Icon });
export const Replaced = Object.assign(Item, { Input: Icon });
export const Unread = Object.assign(Missing, { Extra: propSlot(Missing, 'extra') });
`,
	);
	const source = `import { Extended, Decorated, Replaced, Unread } from './extended.ts';
export function App() @{ <main><Extended /><Decorated /><Replaced /><Unread /></main> }
`;
	const proof = await loadDescriptorChildrenImports(
		{ getResolve: () => async (issuer: string, request: string) => resolve(issuer, request) },
		source,
		write('src/App.tsrx', source),
	);
	const contracts = ['Extended', 'Decorated', 'Replaced', 'Unread'].map((name) => [
		name,
		proof?.isDescriptorChildrenImport('./extended.ts', name),
		Object.fromEntries(proof?.propSlotsForImport('./extended.ts', name) ?? []),
	]);
	expect(contracts).toEqual([
		['Extended', true, { Input: 'input', Extra: 'extra' }],
		['Decorated', true, { Input: 'input' }],
		['Replaced', true, {}],
		['Unread', false, { Extra: 'extra' }],
	]);
});
