import { Activity } from 'octane';
import { useTransition } from '../../src/internal/spring.tsrx';

export function TransitionRafFixture(props: { items: string[] }) {
	const rows = useTransition(props.items, {
		key: (item: string) => item,
		enter: { phase: 'enter' },
		update: { phase: 'update' },
		leave: { phase: 'leave' },
	});
	return <ul>{rows((style, item, { key }) => <li key={key}>{`${item}:${style.phase.get()}`}</li>)}</ul>;
}

export function HiddenTransitionFixture(props: { items: string[]; hidden: boolean }) {
	return <Activity mode={props.hidden ? 'hidden' : 'visible'}>
		<TransitionRafFixture items={props.items} />
	</Activity>;
}
