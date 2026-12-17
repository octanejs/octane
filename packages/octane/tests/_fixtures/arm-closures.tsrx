import { useState, Activity, type OctaneNode } from 'octane';

// Each component renders button a, which bumps `count`, b, which reports it,
// and n, which renders again. Both handlers close over the same binding.
type Props = { on: boolean; items: number[]; report: (count: number) => void };

function Report({ report }: { report: () => void }) @{
	<button name="b" onClick={report}>
		{'b'}
	</button>
}

function Slot({ render }: { render: () => OctaneNode }) @{
	<span>{render()}</span>
}

export function IfArm(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		@if (props.on) {
			<button name="b" onClick={() => props.report(count)}>
				{'b'}
			</button>
		}
	</div>
}

export function ElseArm(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		@if (!props.on) {
			<i>{count as number}</i>
		} @else {
			<button name="b" onClick={() => props.report(count)}>
				{'b'}
			</button>
		}
	</div>
}

export function SwitchCase(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		@switch (props.on) {
			@case true: {
				<button name="b" onClick={() => props.report(count)}>
					{'b'}
				</button>
			}
			@default: {
				<i />
			}
		}
	</div>
}

export function TryArm(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		@try {
			<button name="b" onClick={() => props.report(count)}>
				{'b'}
			</button>
		} @pending {
			<i />
		} @catch {
			<i />
		}
	</div>
}

export function ForRow(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		<ul>
			@for (const item of props.items; key item) {
				<li>
					<button name="b" onClick={() => props.report(count)}>
						{item as number}
					</button>
				</li>
			}
		</ul>
	</div>
}

export function EmptyArm(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		<ul>
			@for (const item of props.items.slice(1); key item) {
				<li>{item as number}</li>
			} @empty {
				<button name="b" onClick={() => props.report(count)}>
					{'b'}
				</button>
			}
		</ul>
	</div>
}

export function ActivityBody(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		<Activity mode={props.on ? 'visible' : 'hidden'}>
			<button name="b" onClick={() => props.report(count)}>
				{'b'}
			</button>
		</Activity>
	</div>
}

// A cached call reuses the props it last passed unless they can change.
export function ChildProp(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	<div>
		<button name="a" onClick={bump}>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		@if (props.on) {
			<Report report={() => props.report(count)} />
		}
	</div>
}

export function MappedRow(props: Props) {
	const [n, setN] = useState(0);
	let count = 0;
	const bump = () => {
		count++;
	};
	return (
		<div>
			<button name="a" onClick={bump}>
				{'a'}
			</button>
			<button name="n" onClick={() => setN(n + 1)}>
				{n as number}
			</button>
			<ul>
				{props.items.map((item) => (
					<li key={item}>
						<button name="b" onClick={() => props.report(count)}>
							{item as number}
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}

// The arm is written inside a callback that owns the binding.
export function CallbackArm(props: Props) @{
	const [n, setN] = useState(0);
	const row = (item: number) => {
		let count = 0;
		const bump = () => {
			count++;
		};
		return (
			<p>
				<button name="a" onClick={bump}>
					{item as number}
				</button>
				@if (props.on) {
					<button name="b" onClick={() => props.report(count)}>
						{'b'}
					</button>
				}
			</p>
		);
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{row(1)}
	</div>
}

// The arm itself writes the binding the callback owns, as it renders and in a
// handler.
export function CallbackArmWrites(props: Props) @{
	const [n, setN] = useState(0);
	const row = (item: number) => {
		let count = 0;
		return (
			<p>
				@if (props.on) {
					count = item - 1;
					<button
						name="a"
						onClick={() => {
							count += item;
						}}
					>
						{'a'}
					</button>
				}
				<button name="b" onClick={() => props.report(count)}>
					{'b'}
				</button>
			</p>
		);
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{row(1)}
	</div>
}

// The handler calls a function setup declares after the arm.
export function DeclaredLater(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const arm = (
		@if (props.on) {
			<button name="b" onClick={() => report()}>
				{'b'}
			</button>
		}
	);
	const report = () => props.report(count);
	<div>
		<button
			name="a"
			onClick={() => {
				count++;
			}}
		>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{arm}
	</div>
}

// The handler constructs a class setup declares after the arm.
export function ClassDeclaredLater(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const arm = (
		@if (props.on) {
			<button name="b" onClick={() => new Reporter().report()}>
				{'b'}
			</button>
		}
	);
	class Reporter {
		report() {
			props.report(count);
		}
	}
	<div>
		<button
			name="a"
			onClick={() => {
				count++;
			}}
		>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{arm}
	</div>
}

// The arm's callback renders a component setup declares after the arm.
export function TagDeclaredLater(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const arm = (
		@if (props.on) {
			<Slot render={() => <Later />} />
		}
	);
	const Later = () => <Report report={() => props.report(count)} />;
	<div>
		<button
			name="a"
			onClick={() => {
				count++;
			}}
		>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{arm}
	</div>
}

// As TagDeclaredLater, through a member tag.
export function MemberTagDeclaredLater(props: Props) @{
	const [n, setN] = useState(0);
	let count = 0;
	const arm = (
		@if (props.on) {
			<Slot render={() => <views.Later />} />
		}
	);
	const views = { Later: () => <Report report={() => props.report(count)} /> };
	<div>
		<button
			name="a"
			onClick={() => {
				count++;
			}}
		>
			{'a'}
		</button>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{arm}
	</div>
}
