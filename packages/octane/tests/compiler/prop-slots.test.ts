import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';
import { findComponentContracts } from 'octane/compiler/bundler';

const FILE = '/src/menu.tsrx';
const ITEM = `import { propSlot } from 'octane';
function Root(props) @{ <div>{props.children}</div> }
function Icon() @{ <i /> }
const ActionItem = Object.assign(Root, { Input: propSlot(Root, 'input'), Icon });
`;

const code = (source: string, options: Record<string, unknown> = {}) =>
	compile(source, FILE, options).code;

const menu = (attributes: string, children: string) =>
	`export function Menu(props) @{ <ActionItem action={props.action}${attributes}>${children}</ActionItem> }\n`;

const compileError = (source: string) => {
	try {
		compile(source, FILE);
	} catch (error) {
		return error as Error & { code?: string };
	}
	return null;
};

describe('prop slots', () => {
	const slot =
		'<ActionItem.Input message={props.id()} pinned label="a &amp; b" data-id="1" {...props.extra} icon={<b />} />';
	// Padded so that what follows sits at the same source position in both forms.
	const prop =
		" input={{ message: props.id(), pinned: true, label: 'a & b', 'data-id': '1', ...props.extra, icon: <b /> }}".padEnd(
			slot.length,
		);

	for (const strong of [true, false]) {
		for (const mode of ['client', 'server']) {
			for (const build of [{}, { dev: true }]) {
				const name = `${strong ? 'Strong ' : ''}${build.dev ? 'dev ' : ''}${mode}`;
				it(`compiles a slot to the code of its prop in ${name} output`, () => {
					const head = (strong ? '"use strong";\n' : '') + ITEM;
					const options = { mode, ...build };
					for (const others of ['<ActionItem.Icon /> tail', '']) {
						expect(code(head + menu('', slot + others), options)).toBe(
							code(head + menu(prop, others), options),
						);
					}
					// A value, not a template child, has the same lowering.
					const value = (attributes: string, child: string) =>
						`${head}export const item = (props) => <ActionItem${attributes}>${child}<b /></ActionItem>;\n`;
					expect(code(value('', slot), options)).toBe(code(value(prop, ''), options));
				});
			}
		}
	}

	it('recognizes every way a module declares a slot', () => {
		const head = `import { propSlot as slot } from 'octane';\nfunction Root(props) @{ <div /> }\n`;
		for (const declaration of [
			`const ActionItem = Object.assign(Root, { Input: slot(Root, 'input') });`,
			`const ActionItem = Object.assign(Root, { Input: slot(Root, 'input') } as const) as any;`,
			`const Input = slot(Root, 'input');\nconst ActionItem = Object.assign(Root, { Input });`,
			`function ActionItem() @{ <div /> }\nActionItem.Input = slot(ActionItem, 'input');`,
			`Root.Input = slot(Root, 'input');\nconst ActionItem = Object.assign(Root, { Icon: Root });`,
		]) {
			const output = code(`${head}${declaration}\n${menu('', '<ActionItem.Input message="a" />')}`);
			expect(output, declaration).toMatch(/'input': \{ message: 'a' \}/);
			expect(output, declaration).not.toContain("'children'");
		}
	});

	it('leaves ordinary members and shadowed names as children', () => {
		const ordinary = ITEM.replace("propSlot(Root, 'input')", 'Icon');
		const local = `${ITEM}export function Menu({ ActionItem }) @{ <ActionItem><ActionItem.Input /></ActionItem> }\n`;
		for (const source of [ordinary + menu('', '<ActionItem.Input message="a" />'), local]) {
			expect(code(source)).toContain('ActionItem.Input');
		}
		// An inherited Map or Object member is not a slot.
		expect(code(ITEM + menu('', '<ActionItem.get /><ActionItem.toString />'))).toContain(
			'ActionItem.toString',
		);
	});

	it('keeps the slots of an imported component that gains or replaces members', () => {
		const source = `import { Item } from './item.tsrx';
const Decorated = Object.assign(Item, { Icon });
const Replaced = Object.assign(Item, { Input: Icon });
export function Menu(props) @{
	<nav><Decorated><Decorated.Input a={props.a} /></Decorated><Replaced><Replaced.Input /></Replaced></nav>
}
`;
		const output = code(source, { propSlotsForImport: () => new Map([['Input', 'input']]) });
		expect(output).not.toContain('Decorated.Input');
		expect(output).toMatch(/input['"]?: \{ a: props\.a \}/);
		expect(output).toContain('Replaced.Input');
	});

	it('passes `ref` and `__proto__` on a slot as ordinary fields', () => {
		const output = code(ITEM + menu('', '<ActionItem.Input ref={props.r} __proto__={props.p} />'));
		expect(output).toMatch(/\{ ref: props\.r, \[['"]__proto__['"]\]: props\.p \}/);
	});

	it('rejects a slot that cannot be one prop of its parent', () => {
		const input = '<ActionItem.Input message="a" />';
		const placed =
			/<ActionItem\.Input> supplies `input`, so it must be a direct, unconditional child/;
		const cases: [string, string, RegExp][] = [
			[menu('', input + input), input, /which <ActionItem> already has/],
			[menu(' input={props.input}', input), input, /which <ActionItem> already has/],
			[menu('', `@if (props.on) { ${input} }`), input, placed],
			[menu('', `@for (const a of props.all; key a) { ${input} }`), input, placed],
			[menu('', `{props.on && ${input}}`), input, placed],
			[menu('', `<>${input}</>`), input, placed],
			[menu('', `<ActionItem.Icon>${input}</ActionItem.Icon>`), input, placed],
			[`export function Menu() @{ ${input} }\n`, input, placed],
			[menu('', '<ActionItem.Input>text</ActionItem.Input>'), 'text', /cannot have children/],
			[menu('', '<ActionItem.Input key="a" />'), 'key=', /cannot have a `key`/],
		];
		for (const [source, at, message] of cases) {
			const error = compileError(ITEM + source);
			expect(error?.message, source).toMatch(message);
			expect(error?.code).toBe('OCTANE_PROP_SLOT');
			// The last occurrence is the offending one in every case.
			const line = ITEM.split('\n').length;
			expect(error?.message).toContain(`(${FILE}:${line}:${source.lastIndexOf(at)})`);
		}
		expect(
			compileError(
				ITEM + menu('', '<ActionItem.Input message="a">{/* note */}</ActionItem.Input>'),
			),
		).toBeNull();
	});

	it('publishes the slots a module exports and follows the rest through re-exports', () => {
		const { contracts, reexports } = findComponentContracts(
			`${ITEM}Root.Extra = propSlot(Root, 'extra');
export { ActionItem as Item };
export function Panel() @{ <div /> }
Panel.Title = propSlot(Panel, 'title');
export const Plain = Object.assign(Root, { Extra: Icon });
export default Object.assign(Panel, { Input: propSlot(Panel, 'input') });
export { Other as Renamed } from './other.tsrx';
`,
			FILE,
		);
		expect(
			Object.fromEntries(
				[...contracts].map(([name, { propSlots }]) => [name, Object.fromEntries(propSlots ?? [])]),
			),
		).toEqual({
			Item: { Input: 'input' },
			Panel: { Title: 'title' },
			default: { Title: 'title', Input: 'input' },
		});
		expect(reexports).toEqual([
			{ request: './other.tsrx', imported: 'Other', exported: 'Renamed' },
		]);
		expect(findComponentContracts('export const = ;', FILE)).toEqual({
			contracts: new Map(),
			reexports: [],
		});
	});

	it('keeps both contracts of a component that also inspects its children', () => {
		const { contracts } = findComponentContracts(
			`import { descriptorChildren, propSlot } from 'octane';
export const Slot = descriptorChildren(Root);
Slot.Input = propSlot(Slot, 'input');
`,
			FILE,
		);
		expect(contracts.get('Slot')).toEqual({
			descriptorChildren: true,
			propSlots: new Map([['Input', 'input']]),
		});
	});
});
