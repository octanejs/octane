'use strong';
import { propSlot, type OctaneNode } from 'octane';

export interface Action<Input> {
	id: string;
	run: (input: Input) => void;
}

function Root<Input>(props: { action: Action<Input>; input: Input; children?: OctaneNode }) @{
	<button
		data-props={Object.keys(props).sort().join(' ')}
		data-input={JSON.stringify(props.input)}
		onClick={() => props.action.run(props.input)}
	>
		{props.children}
	</button>
}

function Icon(props: { name: string }) @{
	<i>{props.name as string}</i>
}

function Label(props: { text: string }) @{
	<b>{props.text as string}</b>
}

export const ActionItem = Object.assign(Root, { Input: propSlot(Root, 'input'), Icon, Label });

/** Has a member called `Input` too, which is an ordinary component. */
export const Field = Object.assign(Label, { Input: Icon });
