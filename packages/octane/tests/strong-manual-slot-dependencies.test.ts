import { describe, expect, it } from 'vitest';
import { flushEffects, mount } from './_helpers';
import { loadPlainHookFixtureSource } from './_server-fixture';

// A hand-slotted hook as a manual-slot package writes it: every base hook takes
// a sub-slot of the hook's own slot, except one that resolves to that slot.
const probeBody = `
import { createSubSlot, useEffect, useLayoutEffect, useMemo } from 'octane';
const child = createSubSlot({ global: false });
export function useProbe(value: string, log: (entry: string) => void, slot?: symbol) {
  useLayoutEffect(() => {
    log('layout:' + value);
  }, undefined, child(slot, 'layout'));
  useEffect(() => {
    log('listed:' + value);
  }, [value, log], child(slot, 'listed'));
  useEffect(() => {
    log('omitted:' + value);
  });
  const text = useMemo(() => value.toUpperCase(), [value], child(slot, 'text'));
  return useMemo(() => ({ text }), undefined, child(slot, 'label'));
}
`;

// The consumer is an ordinary module, so the compiler passes useProbe its slot.
const appSource = `
import { createElement } from 'octane';
import { useProbe } from './probe';
export function App(props) {
  const label = useProbe(props.value, props.log);
  props.labels.push(label);
  return createElement('p', null, label.text + ':' + props.tick);
}
`;

const modes = [
	['surgical', { inlineHookMemo: false, hmr: false }],
	['inline memo', { inlineHookMemo: true, hmr: false }],
	['development', { inlineHookMemo: false, hmr: true }],
] as const;

function render(probeSource: string, options: (typeof modes)[number][1]) {
	const probe = loadPlainHookFixtureSource(probeSource, {
		id: '/pkg/src/probe.ts',
		manualSlots: true,
		...options,
	});
	const { App } = loadPlainHookFixtureSource(appSource, {
		id: '/app/src/App.ts',
		runtimeModules: { './probe': probe },
		...options,
	});
	const log: string[] = [];
	const labels: { text: string }[] = [];
	const props = { value: 'a', tick: 0, log: (entry: string) => log.push(entry), labels };
	const root = mount(App, props);
	flushEffects();
	return {
		labels,
		take: () => log.splice(0),
		update(next: Partial<typeof props>) {
			Object.assign(props, next);
			root.update(App, { ...props });
			flushEffects();
		},
		text: () => root.find('p').textContent,
		unmount: () => root.unmount(),
	};
}

describe('Strong dependency inference in hand-slotted modules', () => {
	it.each(modes)(
		'tracks omitted and undefined dependency arguments in a %s build',
		(_label, options) => {
			const view = render(`"use strong";${probeBody}`, options);
			try {
				expect(view.take()).toEqual(['layout:a', 'listed:a', 'omitted:a']);
				view.update({ tick: 1 });
				expect(view.text()).toBe('A:1');
				expect(view.take()).toEqual([]);
				expect(view.labels.at(-1)).toBe(view.labels[0]);
				view.update({ value: 'b' });
				expect(view.text()).toBe('B:1');
				expect(view.take()).toEqual(['layout:b', 'listed:b', 'omitted:b']);
				expect(view.labels.at(-1)).not.toBe(view.labels[0]);
			} finally {
				view.unmount();
			}
		},
	);

	it.each(modes)(
		'keeps omitted dependency arguments running every render without Strong in a %s build',
		(_label, options) => {
			const view = render(probeBody, options);
			try {
				expect(view.take()).toEqual(['layout:a', 'listed:a', 'omitted:a']);
				view.update({ tick: 1 });
				expect(view.text()).toBe('A:1');
				expect(view.take()).toEqual(['layout:a', 'omitted:a']);
				expect(view.labels.at(-1)).not.toBe(view.labels[0]);
			} finally {
				view.unmount();
			}
		},
	);
});
