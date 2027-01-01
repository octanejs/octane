import { createContext, Hydrate, useContext, useState, type HydrateProps } from 'octane';

// One context for each component, so that neither decides for the other.
const Inside = createContext('none');
const Outside = createContext('none');

type Props = {
	when: HydrateProps['when'];
	id: string;
	value: string;
	onHydrated?: () => void;
};

function Counter(props: { value: string }) @{
	const [count, setCount] = useState(0);
	<button onClick={() => setCount(count + 1)}>{(props.value + ' ' + count) as string}</button>
}

function InsideReader() @{
	<Counter value={useContext(Inside)} />
}

function OutsideReader() @{
	<Counter value={useContext(Outside)} />
}

export function KeyInside(props: Props) @{
	<main>
		<Inside value={props.value + ' outside'}>
			<InsideReader />
		</Inside>
		<Hydrate when={props.when} onHydrated={props.onHydrated}>
			<section key={props.id}>
				<Inside value={props.value}>
					<InsideReader />
				</Inside>
			</section>
		</Hydrate>
	</main>
}

export function KeyOutside(props: Props) @{
	<main>
		<section key={props.id}>
			<Outside value={props.value}>
				<OutsideReader />
				<Hydrate when={props.when} onHydrated={props.onHydrated}>
					<OutsideReader />
				</Hydrate>
			</Outside>
		</section>
		<OutsideReader />
	</main>
}
