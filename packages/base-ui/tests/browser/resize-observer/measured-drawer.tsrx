import { Drawer } from '@octanejs/base-ui/drawer';

export function MeasuredDrawer() @{
	<Drawer.Root open modal={false}>
		<Drawer.Portal>
			<Drawer.Viewport>
				<Drawer.Popup id="popup" style={{ width: '220px' }}>
					<Drawer.Title>Measured drawer</Drawer.Title>
					<Drawer.Description>Layout follows the reported frontmost height.</Drawer.Description>
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	</Drawer.Root>
}

export function NestedMeasuredDrawer() @{
	<Drawer.Root open modal={false}>
		<Drawer.Portal>
			<Drawer.Viewport>
				<Drawer.Popup id="parent-popup" className="parent-popup">
					<div className="parent-content" />
					<Drawer.Root modal={false}>
						<Drawer.Trigger>Open nested drawer</Drawer.Trigger>
						<Drawer.Portal>
							<Drawer.Viewport>
								<Drawer.Popup id="child-popup" className="child-popup">
									<div className="child-content" />
									<Drawer.Close>Close nested drawer</Drawer.Close>
								</Drawer.Popup>
							</Drawer.Viewport>
						</Drawer.Portal>
					</Drawer.Root>
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	</Drawer.Root>
}

export function EmptyParentNestedDrawer() @{
	<Drawer.Root open modal={false} snapPoints={['60px', 1]}>
		<Drawer.Portal>
			<Drawer.Viewport className="parent-viewport">
				<Drawer.Popup id="parent-popup" className="parent-popup">
					<Drawer.Root open modal={false}>
						<Drawer.Portal>
							<Drawer.Viewport>
								<Drawer.Popup id="child-popup" className="child-popup">
									<div className="late-child-content" />
								</Drawer.Popup>
							</Drawer.Viewport>
						</Drawer.Portal>
					</Drawer.Root>
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	</Drawer.Root>
}
