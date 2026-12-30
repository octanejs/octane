import { createRoot, hydrateRoot, useEffect, useState } from 'octane';
import { derived$, signal$ } from 'octane/signals';

const score$ = signal$(2, { key: 'fixture:score' });
const doubledScore$ = derived$(() => score$.get() * 2, { key: 'fixture:doubled' });
// Read once at boot and never rendered, so a new score leaves it stale.
const tripledScore$ = derived$(() => score$.get() * 3, { key: 'fixture:tripled' });
tripledScore$.get();

// One behavior per driver operation: a click (tap), an effect that copies the
// count after paint (clock), a text field (type), signals, and a console line (logs).
function Greeting(props: { name: string }) @{
	const [shown] = useState('hello');
	<p data-testid="greeting">{`${shown} ${props.name}`}</p>
}

function HydratedMismatch() @{
	<p data-testid="hydrated-value">{'client'}</p>
}

// Mismatches a report names past the dev HMR wrapper, a hookless child that
// renders in its parent's block, a control-flow arm and a try body.
export function HydratedExported() @{
	<p>{'client'}</p>
}

function HydratedLabel(props: { text: string }) @{
	<p>{props.text}</p>
}

function HydratedParent() @{
	<div>
		<HydratedLabel text="client" />
	</div>
}

function HydratedArm(props: { shown: boolean }) @{
	@if (props.shown) {
		<p>{'client'}</p>
	}
}

function HydratedTry() @{
	@try {
		<HydratedLabel text="client" />
	} @catch (error) {
		<i>{'caught'}</i>
	}
}

function HydratedAttribute() @{
	<p class="client">{'same'}</p>
}

function App() @{
	const [count, setCount] = useState(0);
	const [seen, setSeen] = useState(0);
	const [name, setName] = useState('');
	useEffect(() => {
		setSeen(count);
	}, [count]);
	<main>
		<h1>{'Agent fixture'}</h1>
		<button
			data-testid="add"
			onClick={() => {
				setCount(count + 1);
				score$.set(score$.get() + 1);
			}}
		>
			{'Add one'}
		</button>
		<p data-testid="count">{`count ${count}`}</p>
		<p data-testid="seen">{`seen ${seen}`}</p>
		<p data-testid="score">{`score ${doubledScore$.get()}`}</p>
		<p data-testid="note">{'Note: #1'}</p>
		<input aria-label="Name" value={name} onInput={(event) => setName(event.currentTarget.value)} />
		<Greeting name={name} />
	</main>
}

console.info('fixture booted');
createRoot(document.getElementById('root')!).render(<App />);
if (new URLSearchParams(location.search).has('mismatch')) {
	hydrateRoot(document.getElementById('hydrated')!, <HydratedMismatch />);
	hydrateRoot(document.getElementById('hydrated-exported')!, <HydratedExported />);
	hydrateRoot(document.getElementById('hydrated-child')!, <HydratedParent />);
	hydrateRoot(document.getElementById('hydrated-arm')!, <HydratedArm shown={true} />);
	hydrateRoot(document.getElementById('hydrated-try')!, <HydratedTry />);
	hydrateRoot(document.getElementById('hydrated-attribute')!, <HydratedAttribute />);
}
