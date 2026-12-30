import type { OctaneNode } from 'octane';
import { effectRowNumber } from './auto-memo-effect-imports';

function Live() @{
	<i id="live-value">{String(effectRowNumber)}</i>
}

function Slot(props: { content: OctaneNode }) @{
	<span>{props.content}</span>
}

// `Live` is handed to Slot as a value, so the cached call must witness the live
// import Live reads rather than Live's identity alone.
export function LiveValueApp(props: { name: string }) @{
	<div>
		<Slot content={Live as unknown as OctaneNode} />
		<b>{props.name}</b>
	</div>
}
