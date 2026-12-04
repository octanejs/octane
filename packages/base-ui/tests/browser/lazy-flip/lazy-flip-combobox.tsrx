import { Combobox } from '@octanejs/base-ui/combobox';

const ITEMS = Array.from({ length: 12 }, (_, index) => `item-${index}`);

// The input sits 60px above the bottom of the viewport, so the full list only fits above it.
export function LazyFlipCombobox() @{
	<div style={{ position: 'fixed', bottom: '60px', left: '100px' }}>
		<Combobox.Root open items={ITEMS}>
			<Combobox.Input id="input" />
			<Combobox.Portal>
				<Combobox.Positioner id="positioner" side="bottom" sideOffset={0}>
					<Combobox.Popup>
						<Combobox.List>
							{(item: string) => (
								<Combobox.Item key={item} value={item} style={{ height: '30px' }}>
									{item as string}
								</Combobox.Item>
							)}
						</Combobox.List>
					</Combobox.Popup>
				</Combobox.Positioner>
			</Combobox.Portal>
		</Combobox.Root>
	</div>
}
