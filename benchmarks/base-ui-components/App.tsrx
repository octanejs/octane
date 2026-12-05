import {
	Accordion,
	Collapsible,
	Combobox,
	Dialog,
	Drawer,
	Menu,
	NavigationMenu,
	Select,
	Toast,
} from '@octanejs/base-ui';

export type Lane =
	| 'select'
	| 'menu'
	| 'combobox'
	| 'dialog'
	| 'drawer'
	| 'navigation-menu'
	| 'collapsible'
	| 'accordion'
	| 'toast';
export type ToastManager = ReturnType<typeof Toast.createToastManager>;

export interface AppProps {
	lane: Lane;
	indices: readonly number[];
	generation: number;
	open: boolean;
	manager: ToastManager;
}

interface RowProps {
	index: number;
	generation: number;
	open: boolean;
}

const ITEMS = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];

function SelectRow({ index, generation, open }: RowProps) @{
	<Select.Root defaultValue={ITEMS[index % ITEMS.length]} open={open}>
		<Select.Trigger data-row={index} data-generation={generation}>
			<Select.Value />
		</Select.Trigger>
		<Select.Portal>
			<Select.Positioner>
				<Select.Popup data-popup={index}>
					@for (const item of ITEMS; key item) {
						<Select.Item value={item}>
							<Select.ItemText>{item as string}</Select.ItemText>
						</Select.Item>
					}
				</Select.Popup>
			</Select.Positioner>
		</Select.Portal>
	</Select.Root>
}

function MenuRow({ index, generation, open }: RowProps) @{
	<Menu.Root open={open}>
		<Menu.Trigger data-row={index} data-generation={generation}>
			{'Actions ' + index}
		</Menu.Trigger>
		<Menu.Portal>
			<Menu.Positioner>
				<Menu.Popup data-popup={index}>
					@for (const item of ITEMS; key item) {
						<Menu.Item>{item as string}</Menu.Item>
					}
				</Menu.Popup>
			</Menu.Positioner>
		</Menu.Portal>
	</Menu.Root>
}

function ComboboxRow({ index, generation, open }: RowProps) @{
	<Combobox.Root items={ITEMS} open={open}>
		<Combobox.Input data-row={index} data-generation={generation} aria-label={'Search ' + index} />
		<Combobox.Portal>
			<Combobox.Positioner>
				<Combobox.Popup data-popup={index}>
					<Combobox.List>
						{(item: string) => (
							<Combobox.Item key={item} value={item}>
								{item as string}
							</Combobox.Item>
						)}
					</Combobox.List>
				</Combobox.Popup>
			</Combobox.Positioner>
		</Combobox.Portal>
	</Combobox.Root>
}

function DialogRow({ index, generation, open }: RowProps) @{
	<Dialog.Root open={open} modal={false}>
		<Dialog.Trigger data-row={index} data-generation={generation}>
			{'Edit ' + index}
		</Dialog.Trigger>
		<Dialog.Portal>
			<Dialog.Popup data-popup={index}>
				<Dialog.Title>{'Item ' + index}</Dialog.Title>
				<Dialog.Description>{'Edit item ' + index}</Dialog.Description>
				<Dialog.Close>{'Close'}</Dialog.Close>
			</Dialog.Popup>
		</Dialog.Portal>
	</Dialog.Root>
}

function DrawerRow({ index, generation, open }: RowProps) @{
	<Drawer.Root open={open} modal={false}>
		<Drawer.Trigger data-row={index} data-generation={generation}>
			{'Details ' + index}
		</Drawer.Trigger>
		<Drawer.Portal>
			<Drawer.Viewport>
				<Drawer.Popup data-popup={index}>
					<Drawer.Title>{'Item ' + index}</Drawer.Title>
					<Drawer.Description>{'Details for item ' + index}</Drawer.Description>
					<Drawer.Close>{'Close'}</Drawer.Close>
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	</Drawer.Root>
}

function CollapsibleRow({ index, generation, open }: RowProps) @{
	<Collapsible.Root open={open}>
		<Collapsible.Trigger data-row={index} data-generation={generation}>
			{'Section ' + index}
		</Collapsible.Trigger>
		<Collapsible.Panel data-popup={index}>{'Details for section ' + index}</Collapsible.Panel>
	</Collapsible.Root>
}

const ACCORDION_OPEN = ['first'];
const ACCORDION_CLOSED: string[] = [];

function AccordionRow({ index, generation, open }: RowProps) @{
	<Accordion.Root value={open ? ACCORDION_OPEN : ACCORDION_CLOSED}>
		<Accordion.Item value="first">
			<Accordion.Header>
				<Accordion.Trigger data-row={index} data-generation={generation}>
					{'Question ' + index}
				</Accordion.Trigger>
			</Accordion.Header>
			<Accordion.Panel data-popup={index}>{'Answer ' + index}</Accordion.Panel>
		</Accordion.Item>
		<Accordion.Item value="second">
			<Accordion.Header>
				<Accordion.Trigger>{'Follow-up ' + index}</Accordion.Trigger>
			</Accordion.Header>
			<Accordion.Panel>{'More about ' + index}</Accordion.Panel>
		</Accordion.Item>
	</Accordion.Root>
}

function NavigationMenuRow({ index, generation, open }: RowProps) @{
	<NavigationMenu.Root value={open ? 'links' : null}>
		<NavigationMenu.List>
			<NavigationMenu.Item value="links">
				<NavigationMenu.Trigger data-row={index} data-generation={generation}>
					{'Links ' + index}
				</NavigationMenu.Trigger>
				<NavigationMenu.Content data-popup={index}>
					@for (const item of ITEMS; key item) {
						<NavigationMenu.Link href={'#' + item}>{item as string}</NavigationMenu.Link>
					}
				</NavigationMenu.Content>
			</NavigationMenu.Item>
		</NavigationMenu.List>
		<NavigationMenu.Portal>
			<NavigationMenu.Positioner>
				<NavigationMenu.Popup>
					<NavigationMenu.Viewport />
				</NavigationMenu.Popup>
			</NavigationMenu.Positioner>
		</NavigationMenu.Portal>
	</NavigationMenu.Root>
}

function ToastList({ generation }: { generation: number }) @{
	const toastManager = Toast.useToastManager();
	<Toast.Viewport>
		@for (const toast of toastManager.toasts; key toast.id) {
			<Toast.Root toast={toast} data-row={toast.id} data-generation={generation}>
				<Toast.Content>
					<Toast.Title />
					<Toast.Description />
				</Toast.Content>
				<Toast.Close aria-label="Close">{'×'}</Toast.Close>
			</Toast.Root>
		}
	</Toast.Viewport>
}

export function App({ lane, indices, generation, open, manager }: AppProps) @{
	<main>
		@switch (lane) {
			@case 'select': {
				@for (const index of indices; key index) {
					<SelectRow index={index} generation={generation} open={open} />
				}
			}
			@case 'menu': {
				@for (const index of indices; key index) {
					<MenuRow index={index} generation={generation} open={open} />
				}
			}
			@case 'combobox': {
				@for (const index of indices; key index) {
					<ComboboxRow index={index} generation={generation} open={open} />
				}
			}
			@case 'dialog': {
				@for (const index of indices; key index) {
					<DialogRow index={index} generation={generation} open={open} />
				}
			}
			@case 'drawer': {
				@for (const index of indices; key index) {
					<DrawerRow index={index} generation={generation} open={open} />
				}
			}
			@case 'collapsible': {
				@for (const index of indices; key index) {
					<CollapsibleRow index={index} generation={generation} open={open} />
				}
			}
			@case 'accordion': {
				@for (const index of indices; key index) {
					<AccordionRow index={index} generation={generation} open={open} />
				}
			}
			@case 'navigation-menu': {
				@for (const index of indices; key index) {
					<NavigationMenuRow index={index} generation={generation} open={open} />
				}
			}
			@default: {
				<Toast.Provider toastManager={manager} timeout={0} limit={indices.length}>
					<ToastList generation={generation} />
				</Toast.Provider>
			}
		}
	</main>
}
