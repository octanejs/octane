import { Activity, use, useState, useTransition } from 'octane';

function Cue(props) @{
	const [isPending, start] = useTransition();
	props.page.start = start;
	<p>{(isPending ? 'updating. ' : 'idle. ') as string}</p>
}

function Price(props) @{
	const [price, setPrice] = useState('10');
	props.page.setPrice = setPrice;
	if (price === 'unknown') throw new Error('no price');
	<p>{('price ' + price + '. ') as string}</p>
}

// An update of both renders the price inside the title's render, or in a step after it.
function Product(props) @{
	const [title, setTitle] = useState('old');
	props.page.setTitle = setTitle;
	<>
		<p>{('title ' + title + '. ') as string}</p>
		<Price page={props.page} />
	</>
}

/** Shows its text, waits for it, or fails. */
function Fallback(props) @{
	const { text, error } = props;
	if (text instanceof Error) throw text;
	<p>{((typeof text === 'string' ? text : use(text)) + ' ' + error.message + '. ') as string}</p>
}

function Near(props) @{
	const { page } = props;
	@if (page.pending) {
		@try {
			<Product page={page} />
		} @pending {
			<p>{'loading. '}</p>
		} @catch (error) {
			<Fallback text={page.near} error={error} />
		}
	} @else {
		@try {
			<Product page={page} />
		} @catch (error) {
			<Fallback text={page.near} error={error} />
		}
	}
}

// Its own update renders the @try inside it.
function Shelf(props) @{
	const [name, setName] = useState('old');
	props.page.setShelf = setName;
	<Near page={props.page} name={name} />
}

function Panel(props) @{
	const { page } = props;
	@if (page.far) {
		@try {
			<Shelf page={page} />
		} @catch (error) {
			<Fallback text={page.far} error={error} />
		}
	} @else {
		<Near page={page} />
	}
}

function Tab(props) @{
	const [mode, setMode] = useState<'visible' | 'hidden'>('hidden');
	props.page.setMode = setMode;
	<Activity mode={mode}>
		<Panel page={props.page} />
	</Activity>
}

export function Page(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		@if (page.hidden) {
			<Tab page={page} />
		} @else {
			<Panel page={page} />
		}
	</>
}
