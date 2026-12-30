import { useDebouncedValue as useOctaneDebouncedValue } from 'octane';
import { useDebouncedValue } from '@octanejs/mantine-hooks';

export function DebouncedValues({ value, wait }: { value: string; wait: number }) @{
	const octane = useOctaneDebouncedValue(value, wait);
	const [mantine, cancel] = useDebouncedValue(value, wait);
	const [leading, , { flush }] = useDebouncedValue(value, wait, { leading: true });

	<section>
		<output>{`${octane}:${mantine}`}</output>
		<span>{leading as string}</span>
		<button id="cancel" onClick={cancel}>
			cancel
		</button>
		<button id="flush" onClick={flush}>
			flush
		</button>
	</section>
}
