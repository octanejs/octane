import { describe, expect, it } from 'vitest';
import { flushSync, startTransition } from '../src/index.js';
import { act, mount } from './_helpers.js';
import {
	Around,
	Groups,
	Links,
	List,
	Openable,
	Page,
	PageWithFallback,
	type Remote,
	Removable,
	Tab,
	WithFallback,
} from './_fixtures/suspended-root-updates.tsrx';

/** Lets the effects of the last commit run, as a browser does after painting. */
const turn = () => act(() => new Promise<void>((done) => setTimeout(done)));

// A component that loads data without a @try around it makes the whole root wait.
// The other updates of the same render stay off the screen too, but must not get lost.
describe('updates that render together with a component that waits for data', () => {
	async function open(App: (props: any) => unknown, options?: { last: boolean }) {
		const waits = new Map<string, PromiseWithResolvers<string>>();
		const requests: string[] = [];
		const wait = (key: string) => {
			if (!waits.has(key)) waits.set(key, Promise.withResolvers<string>());
			return waits.get(key)!;
		};
		const answer = (key: string) => wait(key).resolve(`${key} data`);
		const remote: Remote = {
			set: {},
			load(key) {
				requests.push(key);
				return wait(key).promise;
			},
		};
		const page = mount(App as any, { title: 'one', remote, ...options });
		return {
			set: remote.set,
			remote,
			requests,
			render: (title: string) => page.root.render(App as any, { title, remote }),
			answer,
			arrive: (key: string) => act(() => answer(key)),
			text: () => page.container.textContent!.trim(),
			unmount: page.unmount,
		};
	}

	it.each([
		['next to it', Page, 'one closed closed 0', 'one slow data closed 1'],
		['inside it', Around, 'closed closed 0', 'slow data closed 1'],
	] as const)('shows an update %s when the data arrives', async (_name, App, before, after) => {
		const { set, arrive, text, unmount } = await open(App);
		await act(() => {
			set.left('slow');
			set.count(1);
		});
		expect(text()).toBe(before);
		await arrive('slow');
		expect(text()).toBe(after);
		unmount();
	});

	it('shows an update when the component no longer needs the data', async () => {
		const { set, text, unmount } = await open(Page);
		await act(() => {
			set.left('never');
			set.count(1);
		});
		await act(() => set.left(''));
		expect(text()).toBe('one closed closed 1');
		unmount();
	});

	it('shows updates when one waiting list row gets its data and the other needs none', async () => {
		const { set, answer, render, text, unmount } = await open(List);
		await act(async () => {
			set.left('slow');
			set.right('never');
			render('two');
		});
		await act(async () => {
			answer('slow');
			set.right('');
		});
		expect(text()).toBe('two slow data closed 0');
		unmount();
	});

	it('shows data and root props after one of two waiting list rows was closed', async () => {
		const { set, arrive, render, text, unmount } = await open(List);
		await act(() => {
			set.left('slow');
			set.right('never');
		});
		await act(() => render('two'));
		await act(() => set.right(''));
		await arrive('slow');
		expect(text()).toBe('two slow data closed 0');
		unmount();
	});

	it('shows newer data when a component and a list row inside it waited', async () => {
		const { set, arrive, text, unmount } = await open(Around);
		await act(() => {
			set.left('never');
			set.right('never either');
		});
		await act(() => set.left(''));
		await act(() => set.right('fast'));
		await arrive('fast');
		expect(text()).toBe('closed fast data 0');
		unmount();
	});

	it('leaves the updates of another root alone', async () => {
		const first = await open(Page);
		const second = await open(Page);
		await act(() => {
			first.set.left('never');
			second.set.left('slow');
			second.set.count(1);
		});
		await act(() => first.set.left(''));
		expect(second.text()).toBe('one closed closed 0');
		expect(second.requests).toEqual(['slow']);
		await second.arrive('slow');
		expect(second.text()).toBe('one slow data closed 1');
		first.unmount();
		second.unmount();
	});

	it.each([
		['was on the page', Removable, 'left', 'open', false],
		['was about to open', Openable, 'name', 'name', ''],
	] as const)(
		'shows an update after the waiting component is removed, which %s',
		async (_name, App, wait, remove, closed) => {
			const { set, text, unmount } = await open(App);
			await act(() => {
				set[wait]('never');
				set.count(1);
			});
			await act(() => set[remove](closed));
			expect(text()).toBe('1');
			unmount();
		},
	);

	it('shows new root props of a transition that an ordinary update in the same event took along', async () => {
		const { set, render, text, unmount } = await open(Page);
		await act(() => {
			set.note('saved ');
			set.left('never');
			startTransition(() => render('two'));
		});
		expect(text()).toBe('one closed closed 0');
		await act(() => set.left(''));
		expect(text()).toBe('two saved closed closed 0');
		unmount();
	});

	it('shows new root props when the component no longer needs the data', async () => {
		const { set, render, text, unmount } = await open(Page);
		await act(() => {
			set.left('never');
			render('two');
		});
		await act(() => set.left(''));
		expect(text()).toBe('two closed closed 0');
		unmount();
	});

	it.each([
		['before', false],
		['after', true],
	])('keeps a transition a transition (%s the component)', async (_name, last) => {
		const { set, arrive, text, unmount } = await open(WithFallback, { last });
		await act(() => {
			set.left('never');
			startTransition(() => set.right('slow'));
		});
		await act(() => set.left(''));
		expect(text()).toBe('closed closed');
		await arrive('slow');
		expect(text().split(' ').sort().join(' ')).toBe('closed data slow');
		unmount();
	});

	it.each([
		['before', false],
		['after', true],
	])('loads what an update in a waiting @try asks for (%s the @try)', async (_name, last) => {
		const { set, arrive, text, unmount } = await open(WithFallback, { last });
		await act(() => set.right('first'));
		await act(() => {
			set.left('never');
			set.right('second');
		});
		await act(() => set.left(''));
		await arrive('first');
		expect(text()).toContain('loading');
		await arrive('second');
		expect(text()).toBe(last ? 'second data closed' : 'closed second data');
		unmount();
	});

	it('shows an update around a transition that still waits', async () => {
		const { set, render, text, unmount } = await open(Groups);
		await act(() => startTransition(() => set.left('never')));
		await act(() => {
			set.right('never either');
			set['left count'](1);
		});
		await act(() => render('two'));
		await act(() => set.right(''));
		expect(text()).toBe('1 closed (two) 0 closed (two)');
		unmount();
	});

	it('shows a page that a link opened while two components waited', async () => {
		const { set, answer, render, text, unmount } = await open(Links);
		await act(async () => {
			set.right('slow');
			set.left('never');
		});
		await act(async () => {
			answer('slow');
			set.navigate(() => render('two'));
		});
		await act(() => set.right(''));
		expect(text()).toBe('two closed closed');
		unmount();
	});

	it('shows data that arrives together with two updates', async () => {
		const { set, answer, render, text, unmount } = await open(Page);
		await act(async () => {
			set.left('slow');
			startTransition(() => set.left('never'));
		});
		await act(async () => {
			flushSync(() => set.count(1));
			answer('slow');
			render('two');
		});
		expect(text()).toBe('two slow data closed 1');
		unmount();
	});

	it('keeps the updates of a transition together', async () => {
		const { set, arrive, text, unmount } = await open(Page);
		await act(() => {
			startTransition(() => set.count(1));
			flushSync(() => set.left('never'));
			startTransition(() => set.right('slow'));
		});
		await act(() => set.left(''));
		expect(text()).toBe('one closed closed 0');
		await arrive('slow');
		expect(text()).toBe('one closed slow data 1');
		unmount();
	});

	it('shows updates of two events after both components no longer need the data', async () => {
		const { set, text, unmount } = await open(Page);
		await act(() => {
			set.left('never');
			set.count(1);
		});
		await act(() => set.right('never either'));
		await act(() => set.left(''));
		await act(() => set.right(''));
		expect(text()).toBe('one closed closed 1');
		unmount();
	});

	it.each([
		['a component', Page, 'left'],
		['a component that is about to open', Openable, 'name'],
	] as const)(
		'asks once for data of %s while something else updates',
		async (_name, App, setter) => {
			const { set, requests, text, unmount } = await open(App);
			await act(() => {
				set[setter]('never');
				set.count(1);
			});
			for (const count of [2, 3]) await act(() => set.count(count));
			expect(text()).toMatch(/3$/);
			expect(requests).toEqual(['never']);
			unmount();
		},
	);

	it('shows an update after effects that change nothing', async () => {
		const { set, remote, text, unmount } = await open(Page);
		await act(() => {
			set.left('never');
			set.count(1);
		});
		remote.onShow = () => {};
		flushSync(() => set.left(''));
		await turn();
		expect(text()).toBe('one closed closed 1');
		unmount();
	});

	it('leaves the effects of other commits for after painting while it waits', async () => {
		const first = await open(Page);
		const second = await open(Page);
		await act(() => second.set.left('ready'));
		await second.arrive('ready');
		await act(() => {
			first.set.left('never');
			first.set.count(1);
		});
		const shown: string[] = [];
		second.remote.onShow = (id) => void shown.push(id);
		flushSync(() => second.set.left(''));
		for (let tick = 0; tick < 5; tick++) await null;
		expect(shown).toEqual([]);
		await turn();
		expect(shown).toEqual(['left']);
		first.unmount();
		second.unmount();
	});

	// The update of the card on the right waits next. What comes with the release must not wait with it.
	describe('when another component waits next', () => {
		async function twoWait() {
			const page = await open(Page);
			await act(() => {
				page.set.left('never');
				page.set.right('never either');
			});
			return page;
		}

		it('shows state of the page that an effect sets', async () => {
			const { set, remote, text, unmount } = await twoWait();
			remote.onShow = () => set.note('saved ');
			flushSync(() => set.left(''));
			await turn();
			expect(text()).toBe('one saved closed closed 0');
			unmount();
		});

		it.each([0, 1, 2])('shows state of the page that is set %i microtasks later', async (ticks) => {
			const { set, text, unmount } = await twoWait();
			await act(async () => {
				set.left('');
				for (let tick = 0; tick < ticks; tick++) await null;
				set.note('saved ');
			});
			expect(text()).toBe('one saved closed closed 0');
			unmount();
		});
	});

	describe('while a transition waits in another component', () => {
		it.each([
			['side by side', Page],
			['in a list', List],
		] as const)('shows data that an update loads (%s)', async (_name, App) => {
			const { set, arrive, text, unmount } = await open(App);
			await act(() => startTransition(() => set.left('slow')));
			await act(() => set.right('fast'));
			await arrive('fast');
			expect(text()).toBe('one closed fast data 0');
			unmount();
		});

		it.each([
			['side by side', Page],
			['in a list', List],
		] as const)('shows new root props (%s)', async (_name, App) => {
			const { set, render, text, unmount } = await open(App);
			await act(() => startTransition(() => set.left('slow')));
			await act(() => set.right('fast'));
			await act(() => set.right(''));
			await act(() => render('two'));
			expect(text()).toBe('two closed closed 0');
			unmount();
		});

		it('does not render again for data that it no longer waits for', async () => {
			const { set, requests, arrive, text, unmount } = await open(Page);
			await act(() => startTransition(() => set.right('first')));
			await act(() => startTransition(() => set.right('second')));
			requests.length = 0;
			await arrive('first');
			expect(requests).toEqual([]);
			await arrive('second');
			expect(text()).toBe('one closed second data 0');
			unmount();
		});

		it.each([
			['after', false],
			['before', true],
		])(
			'shows an update when its component closes (it waited %s the transition)',
			async (_when, first) => {
				const { set, text, unmount } = await open(Page);
				const go = () => act(() => startTransition(() => set.right('never either')));
				if (!first) await go();
				await act(() => {
					set.note('saved ');
					set.left('never');
					set.count(1);
				});
				if (first) await go();
				await act(() => set.left(''));
				expect(text()).toBe('one saved closed closed 1');
				unmount();
			},
		);

		it.each([
			['', (go: () => void) => go(), false],
			[' of another transition', startTransition, false],
			[' that waited before the transition', (go: () => void) => go(), true],
			[' of another transition that waited before it', startTransition, true],
		])('shows new root props that render with an update%s', async (_name, how, first) => {
			const { set, render, text, unmount } = await open(Page);
			const go = () => act(() => startTransition(() => set.right('never either')));
			if (!first) await go();
			await act(() => {
				set.note('saved ');
				set.left('never');
				how(() => render('two'));
			});
			if (first) await go();
			await act(() => set.left(''));
			expect(text()).toBe('two saved closed closed 0');
			unmount();
		});

		it.each([1, 2])(
			'leaves its new root props to it when the component closes (%i times)',
			async (times) => {
				const { set, render, arrive, text, unmount } = await open(Page);
				await act(() =>
					startTransition(() => {
						render('two');
						set.right('slow');
					}),
				);
				await act(async () => {
					for (let time = 0; time < times; time++) {
						flushSync(() => {
							set.note(`saved ${time} `);
							set.left(`never ${time}`);
						});
						flushSync(() => set.left(''));
						for (let tick = 0; tick < 3; tick++) await null;
					}
				});
				expect(text()).toBe(`one saved ${times - 1} closed closed 0`);
				await arrive('slow');
				expect(text()).toBe(`two saved ${times - 1} closed slow data 0`);
				unmount();
			},
		);

		it('leaves new root props to that transition', async () => {
			const { set, render, arrive, text, unmount } = await open(Page);
			await act(() =>
				startTransition(() => {
					render('two');
					set.right('slow');
				}),
			);
			await act(() => {
				set.note('saved ');
				set.left('never');
			});
			await act(() => set.left(''));
			expect(text()).toBe('one saved closed closed 0');
			await arrive('slow');
			expect(text()).toBe('two saved closed slow data 0');
			unmount();
		});

		it('shows new root props of a transition that a @try holds', async () => {
			const { set, render, arrive, text, unmount } = await open(PageWithFallback);
			await act(() =>
				startTransition(() => {
					render('two');
					set.right('slow');
				}),
			);
			await act(() => {
				set.note('saved ');
				set.left('never');
			});
			await act(() => set.left(''));
			await arrive('slow');
			expect(text()).toBe('two saved closed slow data');
			unmount();
		});

		it('shows it when another component waited as its data arrived, and closed', async () => {
			const { set, answer, text, unmount } = await open(Page);
			await act(() =>
				startTransition(() => {
					set.left('slow');
					set.count(1);
				}),
			);
			await act(() => {
				answer('slow');
				set.right('never');
			});
			await act(() => set.right(''));
			expect(text()).toBe('one slow data closed 1');
			unmount();
		});

		it.each([0, 1, 2, 3, 4, 5])(
			'shows it when a flushSync waited %i microtasks after its data arrived, and closed',
			async (ticks) => {
				const { set, answer, text, unmount } = await open(Page);
				await act(() =>
					startTransition(() => {
						set.left('slow');
						set.count(1);
					}),
				);
				await act(async () => {
					answer('slow');
					for (let tick = 0; tick < ticks; tick++) await null;
					flushSync(() => set.right('never'));
				});
				await act(() => set.right(''));
				expect(text()).toBe('one slow data closed 1');
				unmount();
			},
		);

		it.each([
			['before', 'left', 'right', 'one closed slow data 1'],
			['after', 'right', 'left', 'one slow data closed 1'],
		])(
			'shows its data although it closed a component that waited (%s the one that loads)',
			async (_where, closes, loads, after) => {
				const { set, arrive, text, unmount } = await open(Page);
				await act(() => set[closes]('never'));
				await act(() =>
					startTransition(() => {
						set[closes]('');
						set[loads]('slow');
						set.count(1);
					}),
				);
				await arrive('slow');
				expect(text()).toBe(after);
				unmount();
			},
		);

		it('keeps a component in it that had shown an ordinary update before', async () => {
			const { set, arrive, text, unmount } = await open(Page);
			await act(() => set.left('slow'));
			await act(() => {
				set.count(1);
				startTransition(() => set.right('later'));
			});
			await act(() => {
				set.note('saved ');
				startTransition(() => set.count(2));
			});
			await arrive('slow');
			expect(text()).toBe('one saved slow data closed 1');
			await arrive('later');
			expect(text()).toBe('one saved slow data later data 2');
			unmount();
		});
	});

	describe('in a hidden Activity', () => {
		it('shows an update that was left off the screen before the tab was closed', async () => {
			const { set, arrive, text, unmount } = await open(Tab);
			await act(() => set.open(true));
			await act(() => {
				set.right('slow');
				set.left('later');
				set.count(1);
			});
			await act(() => set.open(false));
			await arrive('slow');
			await act(() => set.open(true));
			await arrive('later');
			expect(text()).toBe('1 later data slow data');
			unmount();
		});

		it.each([
			['flushSync', flushSync],
			['a transition', startTransition],
		])('shows an update next to a tab that %s closes while it waits', async (_name, how) => {
			const { set, remote, arrive, text, unmount } = await open(Tab);
			remote.onShow = () => {};
			await act(() => set.open(true));
			await act(() => {
				flushSync(() => {
					set.left('later');
					set.right('slow');
				});
				how(() => set.open(false));
			});
			await act(() => set.count(1));
			await arrive('later');
			await arrive('slow');
			expect(text()).toMatch(/slow data$/);
			unmount();
		});

		it('shows the latest order after another one was opened in between', async () => {
			const { set, arrive, text, unmount } = await open(Tab);
			await act(() => set.order('A'));
			await act(() => set.order('B'));
			await arrive('head B');
			await act(() => set.order('A'));
			for (const key of ['head A', 'lines A', 'head B', 'lines B']) await arrive(key);
			await act(() => set.open(true));
			expect(text()).toBe('0 closed head A data lines A data closed');
			unmount();
		});

		it.each([
			['', 0],
			[' while a clock next to it ticks', 12],
		] as const)('loads a report that is not cached%s', async (_name, ticks) => {
			const { set, remote, text, unmount } = await open(Tab);
			// Each call is a request of its own, and its answer takes three ticks.
			const answers: (() => void)[] = [];
			remote.load = (key) => new Promise((resolve) => answers.push(() => resolve(key)));
			await act(() => set.left('sales'));
			for (let tick = 1; tick <= ticks; tick++) {
				await act(() => set.count(tick));
				if (answers.length > 3) await act(() => answers.shift()!());
			}
			for (let late = 0; late < 5; late++) await act(() => answers.shift()?.());
			expect(answers).toHaveLength(0);
			await act(() => set.open(true));
			expect(text()).toBe(`${ticks} sales closed`);
			unmount();
		});
	});
});
