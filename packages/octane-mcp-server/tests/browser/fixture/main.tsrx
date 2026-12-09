import { createRoot, hydrateRoot, useEffect, useState } from 'octane';
import { derived$, signal$ } from 'octane/signals';

const score$ = signal$(2, { key: 'fixture:score' });
const doubledScore$ = derived$(() => score$.get() * 2, { key: 'fixture:doubled' });

// One behavior per driver operation: a click (tap), an effect that copies the
// count after paint (clock), a text field (type), signals, and a console line (logs).
function Greeting(props: { name: string }) @{
	const [shown] = useState('hello');
	<p data-testid="greeting">{`${shown} ${props.name}`}</p>
}

function HydratedMismatch() @{
	<p data-testid="hydrated-value">{'client'}</p>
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
		<input aria-label="Name" value={name} onInput={(event) => setName(event.currentTarget.value)} />
		<Greeting name={name} />
	</main>
}

console.info('fixture booted');
createRoot(document.getElementById('root')!).render(<App />);
if (new URLSearchParams(location.search).has('mismatch')) {
	hydrateRoot(document.getElementById('hydrated')!, <HydratedMismatch />);
}
