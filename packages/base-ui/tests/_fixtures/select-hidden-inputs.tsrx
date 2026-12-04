import { Select } from '@octanejs/base-ui/select';

// A multiple Select with a name submits one hidden input per selected value.
export function SelectMultipleHidden(props: { value: string[] }) @{
	<form class="sel-form">
		<Select.Root multiple name="fruits" value={props.value}>
			<Select.Trigger className="sel-trigger">
				<Select.Value />
			</Select.Trigger>
		</Select.Root>
	</form>
}
