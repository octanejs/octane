'use strong';
import { useState, Fragment } from 'octane';

// As in arm-closures.tsrx. Strong rejects a component local written after it
// renders, so here a nested template owns `count`.
type Props = { on: boolean; items: number[]; report: (count: number) => void };

export function NestedIfArm(props: Props) @{
	const [n, setN] = useState(0);
	const view = () => @{
		let count = 0;
		const bump = () => {
			count++;
		};
		<p>
			<button name="a" onClick={bump}>
				{'a'}
			</button>
			@if (props.on) {
				<button name="b" onClick={() => props.report(count)}>
					{'b'}
				</button>
			}
		</p>
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{view}
	</div>
}

export function NestedForRow(props: Props) @{
	const [n, setN] = useState(0);
	const view = () => @{
		let count = 0;
		const bump = () => {
			count++;
		};
		<ul>
			<button name="a" onClick={bump}>
				{'a'}
			</button>
			@for (const item of props.items; key item) {
				<li>
					<button name="b" onClick={() => props.report(count)}>
						{item as number}
					</button>
				</li>
			}
		</ul>
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{view}
	</div>
}

export function NestedKeyedFragment(props: Props) @{
	const [n, setN] = useState(0);
	const view = () => @{
		let count = 0;
		<p>
			<Fragment key={n}>
				<button
					name="a"
					onClick={() => {
						count++;
					}}
				>
					{'a'}
				</button>
			</Fragment>
			<button name="b" onClick={() => props.report(count)}>
				{'b'}
			</button>
		</p>
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{view}
	</div>
}

export function DeclaredLater(props: Props) @{
	const [n, setN] = useState(0);
	const view = () => @{
		let count = 0;
		const arm = (
			@if (props.on) {
				<button name="b" onClick={() => report()}>
					{'b'}
				</button>
			}
		);
		const report = () => props.report(count);
		<p>
			<button
				name="a"
				onClick={() => {
					count++;
				}}
			>
				{'a'}
			</button>
			{arm}
		</p>
	};
	<div>
		<button name="n" onClick={() => setN(n + 1)}>
			{n as number}
		</button>
		{view}
	</div>
}
