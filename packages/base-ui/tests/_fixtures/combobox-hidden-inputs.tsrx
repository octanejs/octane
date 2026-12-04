import { Autocomplete } from '@octanejs/base-ui/autocomplete';
import { Combobox } from '@octanejs/base-ui/combobox';

const ITEMS = ['apple', 'banana', 'cherry', 'date'];

// A multiple Combobox with a name submits one hidden input per selected value.
export function ComboboxMultipleHidden(props: { value: string[] }) @{
	<form class="cb-form">
		<Combobox.Root multiple name="fruits" items={ITEMS} value={props.value}>
			<Combobox.Input className="cb-input" />
		</Combobox.Root>
	</form>
}

// A controlled inline Autocomplete that highlights its first match whenever it opens.
export function AutocompleteControlledInline(props: { value: string; open: boolean }) @{
	<Autocomplete.Root
		items={ITEMS}
		mode="both"
		autoHighlight="always"
		value={props.value}
		open={props.open}
	>
		<Autocomplete.Input className="ac-input" />
		<Autocomplete.Portal>
			<Autocomplete.Positioner>
				<Autocomplete.Popup>
					<Autocomplete.List>
						{(item: string) => (
							<Autocomplete.Item key={item} value={item}>
								{item as string}
							</Autocomplete.Item>
						)}
					</Autocomplete.List>
				</Autocomplete.Popup>
			</Autocomplete.Positioner>
		</Autocomplete.Portal>
	</Autocomplete.Root>
}
