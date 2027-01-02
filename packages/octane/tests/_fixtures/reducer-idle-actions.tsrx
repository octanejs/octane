import {
	Activity,
	flushSync,
	startTransition,
	use,
	useActionState,
	useEffect,
	useLayoutEffect,
	useOptimistic,
	useReducer,
	useState,
} from 'octane';

type Measure = { width: number; start: number; measured: () => void };
type Reduce = (width: number, action: string) => number;

const latest = (_previous: number, next: number) => next;
const sum = (count: number, by: number) => count + by;

export function DeclaredRef({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	function measure(element: Element | null) {
		if (element === null) return;
		measured();
		setSize(width);
	}
	<p ref={measure}>{String(size)}</p>
}

export function ReturnedRef({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	const measurer = () => (element: Element | null) => {
		if (element === null) return;
		measured();
		setSize(width);
	};
	<p ref={measurer()}>{String(size)}</p>
}

export function SpreadRef({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	function measure(element: Element | null) {
		if (element === null) return;
		measured();
		setSize(width);
	}
	const props = { ref: measure };
	<p {...props}>{String(size)}</p>
}

function Box({ ref, size }: { ref: (element: Element | null) => void; size: number }) @{
	<p ref={ref}>{String(size)}</p>
}

export function ChildRef({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	function measure(element: Element | null) {
		if (element === null) return;
		measured();
		setSize(width);
	}
	<Box ref={measure} {size} />
}

export function LayoutEffect({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	useLayoutEffect(() => {
		measured();
		setSize(width);
	}, null);
	<p>{String(size)}</p>
}

export function PassiveEffect({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	useEffect(() => {
		measured();
		setSize(width);
	}, null);
	<p>{String(size)}</p>
}

// The action changes nothing with the reducer of the last render, and the next render has another.
export function NewReducer({ first }: { first: 'action' | 'factor' }) @{
	const [factor, setFactor] = useState(1);
	const [size, scale] = useReducer((_previous: number) => 10 * factor, 10);
	useLayoutEffect(() => {
		if (first === 'factor') setFactor(2);
		scale();
		if (first === 'action') setFactor(2);
	}, []);
	<p>{String(size)}</p>
}

function Scaled({ factor, grow }: { factor: number; grow: () => void }) @{
	const [size, scale] = useReducer((_previous: number) => 10 * factor, 10);
	useLayoutEffect(() => {
		scale();
		grow();
	}, []);
	<p>{String(size)}</p>
}

export function NewReducerFromParent() @{
	const [factor, setFactor] = useState(1);
	<Scaled {factor} grow={() => setFactor(2)} />
}

export function CancelledOut({ changed }: { changed: (count: number) => void }) @{
	const [count, add] = useReducer(sum, 0);
	useLayoutEffect(() => changed(count), [count]);
	useLayoutEffect(() => {
		add(1);
		add(-1);
	}, []);
	<p>{String(count)}</p>
}

export function CountedReducer({ reduce }: { reduce: Reduce }) @{
	const [size, send] = useReducer(reduce, 0);
	useLayoutEffect(() => {
		send('keep');
		send('grow');
	}, []);
	<p>{String(size)}</p>
}

type Drawing = {
	reduce: (ticket: number, action: string) => number;
	load: (round: number) => Promise<string>;
	also: string;
};

function Ticket(props: Drawing & { round: number; nextRound: () => void }) @{
	const text = use(props.load(props.round));
	const [, setOpen] = useState(false);
	const [ticket, draw] = useReducer(props.reduce, 0);
	useLayoutEffect(() => {
		if (props.also === 'after a state of its own') setOpen(true);
		draw('draw');
		if (props.also === 'before a state of its own') setOpen(true);
		if (props.also.includes('parent')) props.nextRound();
	}, []);
	<p>{text + ' ' + ticket}</p>
}

export function Tickets({ reduce, load, also }: Drawing) @{
	const [round, setRound] = useState(0);
	@try {
		<Ticket {reduce} {load} {also} {round} nextRound={() => setRound(1)} />
	} @pending {
		<i>loading</i>
	}
}

export function ActionInTransition({ saved }: { saved: Promise<void> }) @{
	const [size, grow] = useReducer(sum, 0);
	useLayoutEffect(() => {
		grow(0);
		startTransition(async () => {
			grow(1);
			await saved;
		});
	}, []);
	<p>{String(size)}</p>
}

export function CaughtReducer({ reduce }: { reduce: Reduce }) @{
	<div>
		@try {
			<CountedReducer {reduce} />
		} @catch (error) {
			<p>{(error as Error).message}</p>
		}
	</div>
}

export function SyncUpdate({ width, start, measured }: Measure) @{
	const [size, setSize] = useReducer(latest, start);
	useLayoutEffect(() => {
		measured();
		flushSync(() => setSize(width));
	}, null);
	<p>{String(size)}</p>
}

export function HiddenRef(props: Measure & { mode: 'visible' | 'hidden' }) @{
	<Activity mode={props.mode}>
		<DeclaredRef width={props.width} start={props.start} measured={props.measured} />
	</Activity>
}

function Loaded({ data }: { data: Promise<string> }) @{
	const text = use(data);
	<i>{text}</i>
}

type Waiting = { load: (tab: number) => Promise<string>; other: number };

// The reducer's transition waits for data. An effect dispatches without a change before and after it.
export function WaitingTransition({ load, other }: Waiting) @{
	const [tab, setTab] = useReducer((current: number, next: number | null) => next ?? current, 0);
	useLayoutEffect(() => {
		setTab(null);
		if (other === 1) startTransition(() => setTab(1));
	}, [other]);
	<div>
		@try {
			<Loaded data={load(tab)} />
		} @pending {
			<i>loading</i>
		}
	</div>
}

export type Controls = {
	setFactor?: (factor: number) => void;
	scale?: () => void;
	scaleFromEffect?: () => void;
};
type Factors = {
	controls: Controls;
	load: (factor: number) => Promise<string>;
	work: (factor: number) => void;
};

function Size({ factor, controls }: { factor: number; controls: Controls }) @{
	const [size, scale] = useReducer((_previous: number) => 10 * factor, 20);
	controls.scale = scale;
	<p>{String(size)}</p>
}

function FromEffect({ controls }: { controls: Controls }) @{
	const [turn, setTurn] = useState(0);
	controls.scaleFromEffect = () => setTurn(1);
	useLayoutEffect(() => {
		if (turn === 1) controls.scale!();
	}, [turn]);
	<b>{String(turn)}</b>
}

function Row({
	row,
	factor,
	controls,
	work,
}: Omit<Factors, 'load'> & { row: number; factor: number }) @{
	work(factor);
	<li>
		{String(factor)}
		@if (row === 7) {
			<FromEffect {controls} />
		}
	</li>
}

// A transition renders <Size> with another factor. Before it commits, the last row scales.
export function UncommittedReducer({ controls, load, work }: Factors) @{
	const [factor, setFactor] = useState(1);
	controls.setFactor = setFactor;
	<div>
		<Size {factor} {controls} />
		<ul>
			@for (const row of [0, 1, 2, 3, 4, 5, 6, 7]; key row) {
				<Row {row} {factor} {controls} {work} />
			}
		</ul>
		@try {
			<Loaded data={load(factor)} />
		} @pending {
			<i>loading</i>
		}
	</div>
}

export function OtherStates({
	width,
	start,
	measured,
	save,
}: Measure & { save: () => Promise<string> }) @{
	const [size, setSize] = useReducer(latest, start);
	const [saved, submit, saving] = useActionState(save, 'old');
	const [shown, show] = useOptimistic(saved);
	function measure(element: Element | null) {
		if (element === null) return;
		measured();
		setSize(width);
	}
	<div>
		<button
			onClick={() =>
				startTransition(async () => {
					show('new');
					submit();
					await save();
				})
			}
		/>
		<p ref={measure}>{size + ' ' + shown + (saving ? ', saving' : '')}</p>
	</div>
}
