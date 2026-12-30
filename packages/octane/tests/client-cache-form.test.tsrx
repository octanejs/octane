// Behavioral port from react/react#38698, ReactDOMForm-test.js:2146.
import { expect, it, onTestFinished } from 'vitest';
import { cache, startTransition, useFormStatus, useState } from 'octane';
import { act, mount } from './_helpers';

type Report = (value: boolean | string) => void;

function Status({ report }: { report: Report }) @{
	const { pending } = useFormStatus();
	report(pending);
	<button type="submit" disabled={pending}>
		Submit
	</button>
}

function Form({ read, report }: { read: () => string; report: Report }) @{
	<form
		onSubmit={(event) => {
			event.preventDefault();
			startTransition(() => report(read()));
		}}
	>
		<Status report={report} />
	</form>
}

it('does not mark a form pending when a transition only reads the cache', async () => {
	const log: (boolean | string)[] = [];
	const view = mount(Form, {
		read: cache(() => 'value'),
		report: (value: boolean | string) => {
			log.push(value);
		},
	});
	onTestFinished(view.unmount);
	expect(log).toEqual([false]);
	await act(() => {
		view.find('form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
	});
	expect(log).toEqual([false, 'value']);
});

function UpdatingForm({ read, report }: { read: () => string; report: Report }) @{
	const [value, setValue] = useState('');
	<form
		onSubmit={(event) => {
			event.preventDefault();
			startTransition(() => setValue(read()));
		}}
	>
		<button type="button" onClick={() => startTransition(() => setValue('first'))}>
			Queue
		</button>
		<Status report={report} />
		<output>{value}</output>
	</form>
}

it('still marks a form pending when a cached read updates an already queued state cell', async () => {
	const pending: (boolean | string)[] = [];
	const view = mount(UpdatingForm, {
		read: cache(() => 'submit'),
		report: (value) => pending.push(value),
	});
	onTestFinished(view.unmount);
	await act(() => {
		view.find('button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		view.find('form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
	});
	expect(view.find('output').textContent).toBe('submit');
	expect(pending).toContain(true);
	expect(pending.at(-1)).toBe(false);
});
