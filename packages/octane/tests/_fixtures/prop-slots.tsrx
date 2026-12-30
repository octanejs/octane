'use strong';
import { Item as ActionItem } from './prop-slots-barrel.ts';
import type { Action } from './prop-slots-item.tsrx';

interface MenuProps {
	id: string;
	emoji: string;
	react: Action<{ message: string; emoji: string }>;
	bookmark: Action<{ message: string }>;
}

export function Menu(props: MenuProps) @{
	<nav>
		<ActionItem action={props.react}>
			<ActionItem.Icon name={props.emoji} />
			<ActionItem.Input message={props.id} emoji={props.emoji} />
			<ActionItem.Label text="React" />
		</ActionItem>
		<ActionItem action={props.bookmark}>
			<ActionItem.Input message={props.id} />
		</ActionItem>
	</nav>
}

// Under another name the slot has no parent to give its prop to.
const Unplaced = ActionItem.Input as (props: any) => never;

export function UnplacedSlot() @{
	<Unplaced message="a" />
}
