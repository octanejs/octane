import { Hydrate, memo } from 'octane';
import { interaction } from 'octane/hydration';

interface Props {
	items: string[];
	onPress: (item: string) => void;
	onHydrated: () => void;
}

// Each component puts a `<Hydrate>` into JSX that is a value, not part of the
// component's own template.

export function Mapped({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.map((item) => (
				<div key={item}>
					<Hydrate when={interaction()} onHydrated={onHydrated}>
						<p>
							{item}
							<input />
						</p>
						<button onClick={() => onPress(item)}>Press {item}</button>
					</Hydrate>
				</div>
			))}
		</main>
	);
}

export function MappedDirectly({ items, onPress, onHydrated }: Props) @{
	<main>
		{items.map((item) => (
			<Hydrate key={item} when={interaction()} onHydrated={onHydrated}>
				<p>
					{item}
					<input />
				</p>
				<button onClick={() => onPress(item)}>Press {item}</button>
			</Hydrate>
		))}
	</main>
}

export function MappedBlock({ items, onPress, onHydrated }: Props) @{
	<main>
		{items.map((item) => @{
			const label = item;
			<div key={item}>
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{label}
						<input />
					</p>
					<button onClick={() => onPress(label)}>Press {label}</button>
				</Hydrate>
			</div>
		})}
	</main>
}

export function Condition({ items, onPress, onHydrated }: Props) @{
	<main>
		{items.length > 0 && (
			<div>
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{items[0]}
						<input />
					</p>
					<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
				</Hydrate>
			</div>
		)}
	</main>
}

export function Ternary({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.length > 0 ? (
				<div>
					<Hydrate when={interaction()} onHydrated={onHydrated}>
						<p>
							{items[0]}
							<input />
						</p>
						<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
					</Hydrate>
				</div>
			) : null}
		</main>
	);
}

function Slot({ content }: { content: unknown }) @{
	<section>{content}</section>
}

export function PropValue({ items, onPress, onHydrated }: Props) @{
	<Slot
		content={
			<div>
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{items[0]}
						<input />
					</p>
					<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
				</Hydrate>
			</div>
		}
	/>
}

export function ArrayValue({ items, onPress, onHydrated }: Props) @{
	<main>
		{[
			<i key="a">a</i>,
			<div key="b">
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{items[0]}
						<input />
					</p>
					<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
				</Hydrate>
			</div>,
		]}
	</main>
}

export function LocalValue({ items, onPress, onHydrated }: Props) @{
	const content = (
		<div>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				<p>
					{items[0]}
					<input />
				</p>
				<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
			</Hydrate>
		</div>
	);
	<main>{content}</main>
}

export function FragmentWithText({ items, onPress, onHydrated }: Props) @{
	<main>
		{items.length > 0 && (
			<>
				before{' '}
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{items[0]}
						<input />
					</p>
					<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
				</Hydrate>{' '}
				after
			</>
		)}
	</main>
}

function Row({ item, onPress }: { item: string; onPress: (item: string) => void }) @{
	<>
		<p>
			{item}
			<input />
		</p>
		<button onClick={() => onPress(item)}>Press {item}</button>
	</>
}

export function DirectiveContent({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.map((item) => (
				<div key={item}>
					<Hydrate when={interaction()} onHydrated={onHydrated}>
						@if (item) {
							<p>
								{item}
								<input />
							</p>
						} <button onClick={() => onPress(item)}>Press {item}</button>
					</Hydrate>
				</div>
			))}
		</main>
	);
}

export function DirectiveInFragment({ items, onPress, onHydrated }: Props) {
	return (
		<>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				@if (items.length > 0) {
					<div>
						<p>
							{items[0]}
							<input />
						</p>
						<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
					</div>
				}
			</Hydrate>
			<em>end</em>
		</>
	);
}

export function DirectiveInFragmentAfterGuard({ items, onPress, onHydrated }: Props) {
	if (items.length === 0) return null;
	return (
		<>
			<em>start</em>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				@try {
					<div>
						<p>
							{items[0]}
							<input />
						</p>
						<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
					</div>
				} @catch {
					<em>failed</em>
				}
			</Hydrate>
		</>
	);
}

function Panel({ children }: { children: unknown }) @{
	<section>{children}</section>
}

export function DirectiveInComponent({ items, onPress, onHydrated }: Props) {
	return (
		<Panel>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				@for (const item of items.slice(0, 1); key item) {
					<div>
						<p>
							{item}
							<input />
						</p>
						<button onClick={() => onPress(item)}>Press {item}</button>
					</div>
				}
			</Hydrate>
		</Panel>
	);
}

export function BlockInComponent({ items, onPress, onHydrated }: Props) {
	return (
		<Panel>
			<Hydrate when={interaction()} onHydrated={onHydrated}>@{
				const label = items[0];
				<div>
					<p>
						{label}
						<input />
					</p>
					<button onClick={() => onPress(label)}>Press {label}</button>
				</div>
			}</Hydrate>
		</Panel>
	);
}

export function HeadTagInFragment({ items, onPress, onHydrated }: Props) {
	return (
		<>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				<meta name="description" content={items[0]} />
				<p>
					{items[0]}
					<input />
				</p>
				<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
			</Hydrate>
			<em>end</em>
		</>
	);
}

export function ComponentContent({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.map((item) => (
				<div key={item}>
					<Hydrate when={interaction()} onHydrated={onHydrated}>
						<Row item={item} onPress={onPress} />
					</Hydrate>
				</div>
			))}
		</main>
	);
}

export function NestedPart({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.map((item) => (
				<div key={item}>
					<Hydrate when={interaction()} onHydrated={onHydrated}>
						<section>
							<p>
								{item}
								<input />
							</p>
							<Hydrate when={interaction()}>
								<em>{item}</em>
							</Hydrate>
						</section>
						<button onClick={() => onPress(item)}>Press {item}</button>
					</Hydrate>
				</div>
			))}
		</main>
	);
}

// The compiler writes such a function twice: once to render it, once to call it.
interface RowProps {
	item: string;
	onHydrated?: (() => void) | undefined;
}
function List({ row, item, onHydrated }: RowProps & { row: (props: RowProps) => unknown }) @{
	<section>{row({ item, onHydrated })}</section>
}
function RenderedList({
	row: Row,
	item,
	onHydrated,
}: RowProps & { row: (props: RowProps) => unknown }) @{
	<section>
		<b>{Row({ item, onHydrated })}</b>
		<Row item={item} />
	</section>
}

export function CalledRow({ items, onPress, onHydrated }: Props) @{
	<main>
		<List
			item={items[0]}
			onHydrated={onHydrated}
			row={(props: RowProps) => @{
				<div>
					<Hydrate when={interaction()} onHydrated={() => props.onHydrated?.()}>
						<p>
							{props.item}
							<input />
						</p>
						<button onClick={() => onPress(props.item)}>Press {props.item}</button>
					</Hydrate>
				</div>
			}}
		/>
	</main>
}

export function RenderedAndCalledRow({ items, onPress, onHydrated }: Props) @{
	<main>
		<RenderedList
			item={items[0]}
			onHydrated={onHydrated}
			row={(props: RowProps) => @{
				<div>
					<Hydrate when={interaction()} onHydrated={() => props.onHydrated?.()}>
						<p>
							{props.item}
							<input />
						</p>
						<button onClick={() => onPress(props.item)}>Press {props.item}</button>
					</Hydrate>
				</div>
			}}
		/>
	</main>
}

export function CalledRowWithParts({ items, onPress, onHydrated }: Props) @{
	<main>
		<List
			item={items[0]}
			onHydrated={onHydrated}
			row={(props: RowProps) => @{
				<div>
					<Hydrate when={interaction()} onHydrated={() => props.onHydrated?.()}>
						<p>
							{props.item}
							<input />
						</p>
						<button onClick={() => onPress(props.item)}>Press {props.item}</button>
						<Hydrate when={interaction()}>
							<em>{'inner ' + props.item}</em>
						</Hydrate>
					</Hydrate>
					<Hydrate when={interaction()}>
						<em>{'second ' + props.item}</em>
						<em>{items.length}</em>
					</Hydrate>
				</div>
			}}
		/>
	</main>
}

// The part shows a variable as it was when the JSX was created.
export function CountedRows({ items, onPress, onHydrated }: Props) {
	let count = 0;
	const rows = items.map((item) => {
		count++;
		return (
			<div key={item}>
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{count}
						<input />
					</p>
					<button onClick={() => onPress(item)}>Press {item}</button>
				</Hydrate>
			</div>
		);
	});
	count = 100;
	return <main>{rows}</main>;
}

// The same with the part itself as the row, also read in a function.
export function CountedParts({ items, onPress, onHydrated }: Props) {
	let count = 0;
	return (
		<main>
			{items.map((item) => {
				count++;
				return (
					<Hydrate key={item} when={interaction()} onHydrated={onHydrated}>
						<p>
							{count}
							{['.'].map((mark) => mark + count)}
							<input />
						</p>
						<button onClick={() => onPress(item)}>Press {item}</button>
					</Hydrate>
				);
			})}
		</main>
	);
}

export function LoopVariable({ items, onPress, onHydrated }: Props) {
	const rows = [];
	for (var index = 0; index < items.length; index++) {
		const item = items[index]!;
		rows.push(
			<Hydrate key={item} when={interaction()} onHydrated={onHydrated}>
				<p>
					{index}
					<input />
				</p>
				<button onClick={() => onPress(item)}>Press {item}</button>
			</Hydrate>,
		);
	}
	return <main>{rows}</main>;
}

export function ChangedParameter({ items, onPress, onHydrated }: Props) {
	const rows = items.map((item) => {
		const row = (
			<div key={item}>
				<Hydrate when={interaction()} onHydrated={onHydrated}>
					<p>
						{item}
						<input />
					</p>
					<button onClick={() => onPress(item)}>Press {item}</button>
				</Hydrate>
			</div>
		);
		item = 'changed';
		return row;
	});
	return <main>{rows}</main>;
}

let position = 0;

export function ModuleCount({ items, onPress, onHydrated }: Props) {
	position = 0;
	return (
		<main>
			{items.map((item) => {
				position++;
				return (
					<div key={item}>
						<Hydrate when={interaction()} onHydrated={onHydrated}>
							<p>
								{position}
								<input />
							</p>
							<button onClick={() => onPress(item)}>Press {item}</button>
						</Hydrate>
					</div>
				);
			})}
		</main>
	);
}

// The JSX is created before `label` has its value.
export function LabelBelow({ items, onPress, onHydrated }: Props) {
	const rows = items.map((item) => (
		<div key={item}>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				<p>
					{label}
					<input />
				</p>
				<button onClick={() => onPress(item)}>Press {label}</button>
			</Hydrate>
		</div>
	));
	const label = items[0];
	return <main>{rows}</main>;
}

// `label` changes, but it has no value to copy when the JSX is created.
export function ChangedLabelBelow({ items, onPress, onHydrated }: Props) {
	const rows = items.map((item) => (
		<div key={item}>
			<Hydrate when={interaction()} onHydrated={onHydrated}>
				<p>
					{label}
					<input />
				</p>
				<button onClick={() => onPress(item)}>Press {label}</button>
			</Hydrate>
		</div>
	));
	let label = items[0];
	label += '!';
	return <main>{rows}</main>;
}

// The same for JSX that is created when the module loads.
const current: Partial<Props> = {};
let level = 1;

const partRows = ['a'].map((item) => (
	<Hydrate key={item} when={interaction()} onHydrated={() => current.onHydrated?.()}>
		<PartBelow item={item} />
		<button onClick={() => current.onPress?.(item)}>Press {item}</button>
	</Hydrate>
));
const elementRows = ['a'].map((item) => (
	<div key={item}>
		<Hydrate when={interaction()} onHydrated={() => current.onHydrated?.()}>
			<RowBelow item={item} />
			<button onClick={() => current.onPress?.(item)}>Press {item}</button>
		</Hydrate>
	</div>
));
const levelRows = ['a'].map((item) => (
	<div key={item}>
		<Hydrate when={interaction()} onHydrated={() => current.onHydrated?.()}>
			<p>
				{level}
				<input />
			</p>
			<button onClick={() => current.onPress?.(item)}>Press {item}</button>
		</Hydrate>
	</div>
));

// Only the part uses `unit` and `size`, so they move into its file.
function Show({ item, children }: { item: string; children: (text: string) => unknown }) @{
	<section>
		<p>
			{children(item)}
			<input />
		</p>
		<button onClick={() => current.onPress?.(item)}>Press {item}</button>
	</section>
}
const unitRows = ['a'].map((item) => (
	<Hydrate key={item} when={interaction()} onHydrated={() => current.onHydrated?.()}>
		<Show item={item}>{(text) => <em onClick={() => setUnit('g')}>{text + unit}</em>}</Show>
	</Hydrate>
));
const sizeRows = ['a'].map((item) => (
	<Hydrate key={item} when={interaction()} onHydrated={() => current.onHydrated?.()}>
		<Show item={item}>{(text) => <em>{text + size}</em>}</Show>
	</Hydrate>
));

let unit = 'kg';
function setUnit(next: string) {
	unit = next;
}
var size = 'XL';
const PartBelow = memo(function PartBelow({ item }: { item: string }) @{
	<p>
		{item}
		<input />
	</p>
});
const RowBelow = memo(function RowBelow({ item }: { item: string }) @{
	<p>
		{item}
		<input />
	</p>
});
level = 100;

export function ModuleParts({ onPress, onHydrated }: Props) {
	Object.assign(current, { onPress, onHydrated });
	return <main>{partRows}</main>;
}

export function ModuleRows({ onPress, onHydrated }: Props) {
	Object.assign(current, { onPress, onHydrated });
	return <main>{elementRows}</main>;
}

export function ModuleUnitRows({ onPress, onHydrated }: Props) {
	Object.assign(current, { onPress, onHydrated });
	return <main>{unitRows}</main>;
}

export function ModuleSizeRows({ onPress, onHydrated }: Props) {
	Object.assign(current, { onPress, onHydrated });
	return <main>{sizeRows}</main>;
}

export function ModuleLevelRows({ onPress, onHydrated }: Props) {
	Object.assign(current, { onPress, onHydrated });
	return <main>{levelRows}</main>;
}

export function UnsplitMapped({ items, onPress, onHydrated }: Props) {
	return (
		<main>
			{items.map((item) => (
				<div key={item}>
					<Hydrate split={false} when={interaction()} onHydrated={onHydrated}>
						<p>
							{item}
							<input />
						</p>
						<button onClick={() => onPress(item)}>Press {item}</button>
					</Hydrate>
				</div>
			))}
		</main>
	);
}

export function UnsplitCondition({ items, onPress, onHydrated }: Props) @{
	<main>
		{items.length > 0 && (
			<div>
				<Hydrate split={false} when={interaction()} onHydrated={onHydrated}>
					<p>
						{items[0]}
						<input />
					</p>
					<button onClick={() => onPress(items[0])}>Press {items[0]}</button>
				</Hydrate>
			</div>
		)}
	</main>
}
