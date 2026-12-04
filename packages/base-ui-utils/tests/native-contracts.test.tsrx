import { expect, it, vi } from 'vitest';
import { useEffect, useId, type Ref } from 'octane';
import { act, render, screen } from '@octanejs/testing-library';
import { useMergedRefs } from '../src/useMergedRefs';
import { isReactVersionAtLeast } from '../src/reactVersion';
import { useStableCallback } from '../src/useStableCallback';
import { useValueAsRef } from '../src/useValueAsRef';
import { usePreviousValue } from '../src/usePreviousValue';
import { useOnMount } from '../src/useOnMount';
import { useForcedRerendering } from '../src/useForcedRerendering';
import packageJson from '../package.json';

function Input({
	ref: forwardedRef = null,
	secondaryRef,
}: {
	ref?: Ref<HTMLInputElement>;
	secondaryRef?: Ref<HTMLInputElement>;
}) {
	const ref = useMergedRefs(forwardedRef, secondaryRef);
	return <input aria-label="Merged input" ref={ref} />;
}

// @parity-case ordinary:base-ui-utils-native-refs
it('attaches and cleans up recursive refs passed as a component prop', () => {
	const objectRef = { current: null as HTMLInputElement | null };
	const cleanup = vi.fn();
	const callback = vi.fn(() => cleanup);
	const secondaryRef = { current: null as HTMLInputElement | null };
	const { unmount } = render(
		<Input ref={[objectRef, [callback, null]]} secondaryRef={secondaryRef} />,
	);
	const input = screen.getByLabelText('Merged input');
	expect(objectRef.current).toBe(input);
	expect(secondaryRef.current).toBe(input);
	expect(callback).toHaveBeenCalledExactlyOnceWith(input);
	expect(cleanup).not.toHaveBeenCalled();
	unmount();
	expect(objectRef.current).toBe(null);
	expect(secondaryRef.current).toBe(null);
	expect(cleanup).toHaveBeenCalledOnce();
	expect(callback).toHaveBeenCalledOnce();
});

function ModernFeatures({ onCleanup }: { onCleanup: () => void }) {
	const id = useId();
	return (
		<section inert={isReactVersionAtLeast(19)} ref={() => onCleanup}>
			<label htmlFor={id}>Modern input</label>
			<input id={id} />
		</section>
	);
}

// @parity-case ordinary:base-ui-utils-capabilities
it('supports the inert, stable ID, and ref cleanup capabilities advertised to upstream code', () => {
	const onCleanup = vi.fn();
	const { rerender, unmount } = render(<ModernFeatures onCleanup={onCleanup} />);
	const input = screen.getByLabelText('Modern input');
	const id = input.id;
	expect(id).not.toBe('');
	expect(input.parentElement).toHaveAttribute('inert');
	rerender(<ModernFeatures onCleanup={onCleanup} />);
	expect(screen.getByLabelText('Modern input')).toBe(input);
	expect(input.id).toBe(id);
	onCleanup.mockClear();
	unmount();
	expect(onCleanup).toHaveBeenCalledOnce();
});

let externalLabel = 'first';
function Helpers({
	value,
	onPress,
	log,
}: {
	value: number;
	onPress: (value: number) => void;
	log: (entry: string) => void;
}) {
	const press = useStableCallback(onPress);
	const latest = useValueAsRef(value);
	const previous = usePreviousValue(value);
	const rerender = useForcedRerendering();
	useOnMount(() => {
		log('mount');
		return () => {
			log('unmount');
		};
	});
	// A stable callback can be a dependency without re-running the effect.
	useEffect(() => {
		log('press changed');
	}, [press]);
	useEffect(() => {
		log(`latest ${latest.current}`);
	}, [value]);
	return (
		<button
			onClick={() => {
				press(latest.current);
				rerender();
			}}
		>
			{`${value}:${previous}:${externalLabel}` as string}
		</button>
	);
}

// @parity-case ordinary:base-ui-utils-strong-helpers
it('keeps helper callbacks stable while they read the latest committed values', async () => {
	const log: string[] = [];
	const first = vi.fn();
	const second = vi.fn();
	const { rerender, unmount } = render(
		<Helpers value={1} onPress={first} log={(entry) => log.push(entry)} />,
	);
	const button = screen.getByRole('button');
	expect(button.textContent).toBe('1:null:first');
	rerender(<Helpers value={2} onPress={second} log={(entry) => log.push(entry)} />);
	expect(button.textContent).toBe('2:1:first');
	externalLabel = 'second';
	await act(() => button.click());
	expect(first).not.toHaveBeenCalled();
	expect(second).toHaveBeenCalledExactlyOnceWith(2);
	expect(button.textContent).toBe('2:1:second');
	unmount();
	expect(log).toEqual(['mount', 'press changed', 'latest 1', 'latest 2', 'unmount']);
});

// @parity-case ordinary:base-ui-utils-element-ref-helper
it('publishes no element ref helper', () => {
	const entries = Object.keys(packageJson.exports);
	expect(entries).toContain('./useMergedRefs');
	expect(entries).not.toContain('./getReactElementRef');
});
