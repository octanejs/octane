'use strong';
// Strong components whose slow handler, effect or render the long-task
// warning explains (#3479). `work` stands in for main-thread time.
import {
	useEffect,
	useImperativeHandle,
	useLayoutSnapshot,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	useTrackedLayoutSnapshot,
} from 'octane';
import * as clock from './long-task-clock';
import { record, work } from './long-task-clock';

type Row = { id: number; parent: number; name: string; n: number };

const WEIGHT = 2;

function score(row: Row, query: string): number {
	return row.name.includes(query) ? row.n * WEIGHT : 0;
}

export function SelectedRows(props: { rows: Row[]; ids: number[] }) @{
	const [count, setCount] = useState(0);
	<button
		onClick={() => {
			work(60);
			let hits = 0;
			for (const row of props.rows) if (props.ids.includes(row.id)) hits++;
			setCount(hits);
		}}
	>
		{String(count)}
	</button>
}

export function WordCount() @{
	const [words, setWords] = useState(0);
	<label>
		{String(words)}
		<textarea
			onInput={(event) => {
				work(60);
				let total = 0;
				for (const line of event.currentTarget.value.split('\n')) total += line.split(' ').length;
				setWords(total);
			}}
		/>
	</label>
}

export function SortRows(props: { rows: Row[] }) @{
	const [sorted, setSorted] = useState(() => props.rows);
	<button
		onClick={() => {
			work(60);
			setSorted([...props.rows].sort((a, b) => a.n - b.n));
		}}
	>
		{String(sorted.length)}
	</button>
}

export function SearchRows(props: { rows: Row[]; query: string }) @{
	const [hits, setHits] = useState(0);
	<button
		onClick={() => {
			work(60);
			const ranked = props.rows.filter((row) => score(row, props.query) > 0);
			setHits(ranked.length);
		}}
	>
		{String(hits)}
	</button>
}

export function MeasureRows(props: { rows: Row[] }) @{
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	<div ref={box}>
		<button
			onClick={() => {
				work(60);
				let total = 0;
				for (const row of props.rows) total += row.n * box.current!.offsetWidth;
				setWidth(total);
			}}
		>
			{String(width)}
		</button>
		<button
			onClick={() => {
				let total = 0;
				for (const row of props.rows) total += row.n;
				setWidth(total);
			}}
		>
			sum
		</button>
	</div>
}

export function TreeTotals(props: { rows: Row[] }) @{
	const totals = useMemo(() => {
		const sums = new Map<number, number>();
		for (const row of props.rows) {
			let sum = 0;
			for (const other of props.rows) if (other.parent === row.id) sum += other.n;
			sums.set(row.id, sum);
		}
		return sums;
	}, [props.rows]);
	work(70);
	<p>{String(totals.size)}</p>
}

export function Simulation(props: { steps: number }) @{
	useEffect(() => {
		work(80);
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps)}</p>
}

export function Brightness(props: { pixels: Uint8ClampedArray }) @{
	const [level, setLevel] = useState(0);
	<button
		onClick={() => {
			work(60);
			const copy = new Uint8ClampedArray(props.pixels);
			let sum = 0;
			for (let i = 0; i < copy.length; i += 4) sum += copy[i];
			setLevel(sum);
		}}
	>
		{String(level)}
	</button>
}

export function TwoEffects(props: { steps: number }) @{
	useEffect(() => {
		work(80);
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	useEffect(() => record(props.steps));
	<p>{String(props.steps)}</p>
}

// The input's two handlers share its line: the warning cannot tell them apart.
export function TagInput() @{
	const box = useRef<HTMLInputElement>(null);
	const [letters, setLetters] = useState(0);
	<label>
		{String(letters)}
		<input
			ref={box}
			onInput={(event) => {
				let total = 0;
				for (const word of event.currentTarget.value.split(' ')) total += word.length;
				setLetters(total);
			}}
			onKeyDown={() => {
				work(60);
				box.current!.select();
			}}
		/>
	</label>
}

// A spread can carry handlers of its own.
export function SpreadButton(props: { rows: Row[]; extra: { onKeyDown: () => void } }) @{
	const [total, setTotal] = useState(0);
	<button
		{...props.extra}
		onClick={() => {
			let sum = 0;
			for (const row of props.rows) sum += row.n;
			setTotal(sum);
		}}
	>
		{String(total)}
	</button>
}

export function SpaceCount() @{
	const [spaces, setSpaces] = useState(0);
	<label>
		{String(spaces)}
		<textarea
			onInput={(event) => {
				work(60);
				let total = 0;
				for (const char of event.currentTarget.value) if (char === ' ') total++;
				setSpaces(total);
			}}
		/>
	</label>
}

export function Gaps(props: { rows: Row[] }) @{
	const [gap, setGap] = useState(0);
	<button
		onClick={() => {
			work(60);
			let widest = 0;
			for (let i = 0; i < props.rows.length - 1; i++)
				widest = Math.max(widest, props.rows[i + 1].n - props.rows[i].n);
			setGap(widest);
		}}
	>
		{String(gap)}
	</button>
}

export function FirstRows(props: { rows: Row[]; limit: number }) @{
	const [total, setTotal] = useState(0);
	<button
		onClick={() => {
			work(60);
			let sum = 0;
			for (let i = 0; i < props.limit; i++) sum += props.rows[i].n;
			setTotal(sum);
		}}
	>
		{String(total)}
	</button>
}

// The custom hook runs an effect of its own.
export function HookedSimulation(props: { steps: number }) @{
	clock.useSlowEffect(80);
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps)}</p>
}

// Built-in hooks that run a slow callback in an effect of their own, beside
// one movable effect.
export function SnapshotBeside(props: { steps: number }) @{
	const width = useLayoutSnapshot(
		() => {
			work(80);
			return 1;
		},
		{ initial: 0 },
	);
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps + width)}</p>
}

export function TrackedSnapshotBeside(props: { steps: number }) @{
	const width = useTrackedLayoutSnapshot(
		() => {
			work(80);
			return 1;
		},
		{ initial: 0 },
	);
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps + width)}</p>
}

function subscribeSlowly(_notify: () => void): () => void {
	work(80);
	return () => {};
}

function storeValue(): number {
	return 1;
}

export function StoreBeside(props: { steps: number }) @{
	const value = useSyncExternalStore(subscribeSlowly, storeValue, storeValue);
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps + value)}</p>
}

export function HandleBeside(props: { steps: number; handle: { current: unknown } }) @{
	useImperativeHandle(props.handle, () => {
		work(80);
		return {};
	});
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps)}</p>
}
