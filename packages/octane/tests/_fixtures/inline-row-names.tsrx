import { Hydrate, type OctaneNode } from 'octane';
import { load } from 'octane/hydration';

// A row that writes a local of the component, or reads one that is assigned
// later, keeps its function inside the component. Everything in the row still has
// to know the names that the row declares. Every component renders the title of
// each item and passes it to `save` on click.
type Item = { id: string; title: string; tags: string[] };
type Props = { items: Item[]; save: (title: string) => void };

const row = { id: 'module', title: 'module', tags: ['module'] };

function Box({ children }: { children?: OctaneNode }) @{
	<section>{children}</section>
}

function Fail({ message }: { message: string }) {
	throw new Error(message);
}

export function IfInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@if (item.title) {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

export function IfInRowThatReads({ items, save }: Props) @{
	let dragged = '';
	<ul
		onDragEnd={() => {
			dragged = 'dropped';
		}}
	>
		@for (const item of items; key item.id) {
			<li onDragStart={() => save(dragged)}>
				@if (item.title) {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

export function ElseInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@if (!item.title) {
					<i />
				} @else {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

export function ForInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@for (const tag of item.tags; key tag) {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

export function SwitchInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@switch (item.tags.length) {
					@case 1: {
						<button onClick={() => save(item.title)}>{item.title}</button>
					}
				}
			</li>
		}
	</ul>
}

export function TryInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@try {
					<Fail message={item.title} />
				} @catch {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

export function TernaryInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				{item.title ? <button onClick={() => save(item.title)}>{item.title}</button> : null}
			</li>
		}
	</ul>
}

export function MapInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				{item.tags.map((tag) => (
					<button key={tag} onClick={() => save(item.title)}>
						{item.title}
					</button>
				))}
			</li>
		}
	</ul>
}

export function IfInMappedRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		{items.map((item) => (
			<li
				key={item.id}
				onDragStart={() => {
					dragged = item;
				}}
			>
				@if (item.title) {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		))}
	</ul>
}

export function IfInComponentInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				<Box>
					@if (item.title) {
						<button onClick={() => save(item.title)}>{item.title}</button>
					}
				</Box>
			</li>
		}
	</ul>
}

export function KeyInRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				@for (const tag of ['tag']; key item.tags.indexOf(tag)) {
					<button onClick={() => save(item.title)}>{item.title}</button>
				}
			</li>
		}
	</ul>
}

// The module has a `row` of its own.
export function ModuleName({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const row of items; key row.id) {
			<li
				onDragStart={() => {
					dragged = row;
				}}
			>
				@if (row.title) {
					<button onClick={() => save(row.title)}>{row.title}</button>
				}
			</li>
		}
	</ul>
}

// The component has a `row` of its own, and the row a nested one.
export function ComponentName({ items, save }: Props) @{
	let dragged: Item | null = null;
	const row = 'component';
	<ul title={row}>
		@for (const row of items; key row.id) {
			<li
				onDragStart={() => {
					dragged = row;
				}}
			>
				@if (row.title) {
					<button onClick={() => save(row.title)}>{row.title}</button>
				}
				@for (const row of ['nested']; key row) {
					@if (row !== 'nested') {
						<button onClick={() => save(row)}>{row}</button>
					}
				}
			</li>
		}
	</ul>
}

export function BlockHandler({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const item of items; key item.id) {
			<li
				onDragStart={() => {
					dragged = item;
				}}
			>
				<button
					onClick={(event) => {
						event.stopPropagation();
						save(item.title);
					}}
				>
					{item.title}
				</button>
			</li>
		}
	</ul>
}

export function BlockHandlerModuleName({ items, save }: Props) @{
	let dragged: Item | null = null;
	<ul>
		@for (const row of items; key row.id) {
			<li
				onDragStart={() => {
					dragged = row;
				}}
			>
				<button
					onClick={(event) => {
						event.stopPropagation();
						save(row.title);
					}}
				>
					{row.title}
				</button>
			</li>
		}
	</ul>
}

// A split child unpacks the values of the page after its rows are created, as far
// as the compiler can see, so a row that uses one stays inside too.
export function SplitHydrate({ items, save }: Props) @{
	<main>
		<Hydrate when={load()}>
			<ul>
				@for (const item of items; key item.id) {
					<li>
						@if (item.title) {
							<b>{item.id}</b>
						}
						<button
							onClick={(event) => {
								event.stopPropagation();
								save(item.title);
							}}
						>
							{item.title}
						</button>
					</li>
				}
			</ul>
		</Hydrate>
	</main>
}

// After the row, the name is the module's again.
export function AfterTheRow({ items, save }: Props) @{
	let dragged: Item | null = null;
	<div>
		@for (const row of items; key row.id) {
			<li
				onDragStart={() => {
					dragged = row;
				}}
			>
				@if (row.title) {
					<button onClick={() => save(row.title)}>{row.title}</button>
				}
			</li>
		}
		@if (row.title) {
			<em>{row.title}</em>
		}
	</div>
}
