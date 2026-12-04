import { Select } from '@octanejs/base-ui/select';

const ITEMS = Array.from({ length: 40 }, (_, index) => `item-${index}`);

// The trigger sits near the top with the 21st item selected, so the aligned list scrolls.
export function AlignedSelect() @{
	<div style={{ position: 'fixed', top: '40px', left: '100px' }}>
		<Select.Root defaultValue="item-20" items={ITEMS}>
			<Select.Trigger id="trigger" style={{ width: '200px', height: '32px' }}>
				<Select.Value />
			</Select.Trigger>
			<Select.Portal>
				<Select.Positioner id="positioner">
					<Select.Popup style={{ width: '220px', maxHeight: 'none' }}>
						<Select.List id="list" style={{ overflowY: 'auto' }}>
							@for (const item of ITEMS; key item) {
								<Select.Item value={item} style={{ height: '32px' }}>
									{item as string}
								</Select.Item>
							}
						</Select.List>
					</Select.Popup>
				</Select.Positioner>
			</Select.Portal>
		</Select.Root>
	</div>
}
