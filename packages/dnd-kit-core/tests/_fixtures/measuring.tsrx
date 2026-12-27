import {
	DndContext,
	DragOverlay,
	useDndContext,
	useDraggable,
	useSensor,
	useSensors,
} from '@octanejs/dnd-kit-core';
import type { DragMoveEvent, SensorProps } from '@octanejs/dnd-kit-core';

/** The latest scroll-adjusted drag distance. */
export const drag = { y: 0 };

/** Starts on pointer down and stays active until it unmounts. */
class HoldSensor {
	static activators = [{ eventName: 'onPointerDown' as const, handler: () => true }];
	autoScrollEnabled = false;

	constructor(props: SensorProps<object>) {
		props.onStart({ x: 0, y: 0 });
	}
}

function Item() @{
	const { setNodeRef, listeners } = useDraggable({ id: 'item' });
	<div id="item" ref={setNodeRef} {...listeners} />
}

function Measurements() @{
	const { activeNodeRect, scrollableAncestorRects, dragOverlay } = useDndContext();
	const widths = [
		activeNodeRect?.width,
		scrollableAncestorRects[0]?.width,
		dragOverlay.rect?.width,
	];
	<output>{widths.join() as string}</output>
}

export function MeasuredDrag() @{
	const sensors = useSensors(useSensor(HoldSensor));
	<DndContext
		sensors={sensors}
		onDragMove={(event: DragMoveEvent) => {
			drag.y = event.delta.y;
		}}
	>
		<Item />
		<DragOverlay>
			<b>{'item'}</b>
		</DragOverlay>
		<Measurements />
	</DndContext>
}
