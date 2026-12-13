'use strong';
// Strong components whose slow handler, effect or render the long-task
// warning explains (#3479). `work` stands in for main-thread time.
import { useEffect, useMemo, useRef, useState } from 'octane';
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
