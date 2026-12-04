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
