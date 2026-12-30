import type { OctaneNode } from 'octane';
import { effectRowNumber } from './auto-memo-effect-imports';

function SidePanel({ children }: { children: OctaneNode }) @{
	<aside>{children}</aside>
}

// Leaf reads a live import, so a cache over SidePanel's call must witness it
// even though the call site never names it.
function Leaf({ title }: { title: string }) @{
	<i class="children-capture">{title + ':' + effectRowNumber}</i>
}

export function ChildrenCaptureApp({ name }: { name: string }) @{
	<div>
		<SidePanel>
			<Leaf title="t" />
		</SidePanel>
		<span>{name}</span>
	</div>
}
