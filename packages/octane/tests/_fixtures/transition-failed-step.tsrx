import { Activity, use, useDeferredValue, useState, useTransition } from 'octane';
import { bindRendererRegionOwner } from 'octane/internal/client';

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
			<>
				<Fallback text={page.far} error={error} />
				@if (page.inner) {
					@try {
						<Fallback text={page.near} />
					} @catch (error) {
						<Fallback text={page.inner} error={error} />
					}
				}
			</>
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

function Visit(props) @{
	const { page } = props;
	const [left, setLeft] = useState(false);
	page.leave = () => setLeft(true);
	@if (left) {
		<p>{'next page. '}</p>
	} @else {
		<Near page={page} />
	}
}

/** The @try goes when the visitor leaves. Another one with a @pending is around the page. */
export function LeavePage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		@try {
			<Visit page={page} />
		} @pending {
			<p>{'loading page. '}</p>
		}
	</>
}

function Basket(props) @{
	const [basket, setBasket] = useState('empty');
	props.page.setBasket = setBasket;
	<p>{('basket ' + basket + '. ') as string}</p>
}

function Note(props) @{
	const [note, setNote] = useState('');
	props.page.setNote = setNote;
	<p>{((typeof note === 'string' ? note : use(note)) + '. ') as string}</p>
}

/** The note can wait with the product, in a @try without a @catch. */
export function NotePage(props) @{
	const { page } = props;
	const [visits, setVisits] = useState(0);
	page.setVisits = setVisits;
	<>
		<Cue page={page} />
		<p>{('visits ' + visits + '. ') as string}</p>
		@try {
			@try {
				<>
					<Product page={page} />
					<Note page={page} />
				</>
			} @pending {
				<p>{'loading note. '}</p>
			}
		} @pending {
			<p>{'loading. '}</p>
		} @catch (error) {
			<Fallback text={page.near} error={error} />
		}
	</>
}

/** The note loads beside the product, in a @try of its own or for the whole page. */
export function NewsPage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		@if (page.around) {
			@try {
				<Note page={page} />
			} @pending {
				<p>{'loading note. '}</p>
			}
		} @else {
			<Note page={page} />
		}
		<Near page={page} />
	</>
}

function DraftText(props) @{
	const { text } = props;
	<p>{((typeof text === 'string' ? text : use(text)) + '. ') as string}</p>
}

/** The page shows its old note until the new one has loaded, and a part beside it can fail. */
export function DraftPage(props) @{
	const { page } = props;
	const [note, setNote] = useState('old note');
	const [isPending, start] = useTransition();
	const text = useDeferredValue(note);
	Object.assign(page, { setNote, start });
	<>
		<p>{(isPending ? 'updating. ' : 'idle. ') as string}</p>
		@try {
			<DraftText text={text} />
		} @pending {
			<p>{'loading note. '}</p>
		}
		<Near page={page} />
	</>
}

/** A visible part, and a hidden tab with a @pending around the @try. */
export function BasketPage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		<Basket page={page} />
		<Activity mode="hidden">
			@try {
				<Near page={page} />
			} @pending {
				<p>{'loading tab. '}</p>
			}
		</Activity>
	</>
}

function Part(props) @{
	const { name, page } = props;
	const [failed, setFailed] = useState('');
	page.parts[name] = setFailed;
	page.work();
	if (failed) throw new Error(name + ' ' + failed);
	<p>{(name + '. ') as string}</p>
}

function Text(props) @{
	const { page } = props;
	page.work();
	if (page.near instanceof Error) throw page.near;
	<p>{use(page.near) as string}</p>
}

function SlowFallback(props) @{
	const { page, error } = props;
	page.work();
	<>
		<p>{('no ' + error.message + '. ') as string}</p>
		<Text page={page} />
	</>
}

/** The @try has another one in it, with a @pending around that. */
export function PartsPage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		<Basket page={page} />
		@try {
			<>
				@try {
					<>
						<Part name="picture" page={page} />
						@try {
							<Part name="rating" page={page} />
						} @catch (error) {
							<p>{('no ' + (error as Error).message + '. ') as string}</p>
						}
					</>
				} @pending {
					<p>{'loading picture. '}</p>
				}
				<Part name="stock" page={page} />
			</>
		} @pending {
			<p>{'loading. '}</p>
		} @catch (error) {
			<SlowFallback page={page} error={error} />
		}
	</>
}

function Details(props) @{
	const [details, setDetails] = useState<string | Promise<string>>('details. ');
	props.page.setDetails = setDetails;
	props.page.work();
	<p>{(typeof details === 'string' ? details : use(details)) as string}</p>
}

function Stock(props) @{
	const { page } = props;
	@try {
		<>
			@if (page.inside) {
				@try {
					<Part name="stock" page={page} />
				} @pending {
					<p>{'loading stock. '}</p>
				}
			} @else {
				<Part name="stock" page={page} />
			}
			<Details page={page} />
			<Part name="rating" page={page} />
		</>
	} @pending {
		<p>{'loading. '}</p>
	} @catch (error) {
		<SlowFallback page={page} error={error} />
	}
}

/** All parts of it are slow, and the ones of the fallback too. */
export function StockPage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		<Basket page={page} />
		@if (page.far) {
			@try {
				<Stock page={page} />
			} @catch (error) {
				<Fallback text={page.far} error={error} />
			}
		} @else if (page.around) {
			@try {
				<Stock page={page} />
			} @pending {
				<p>{'loading page. '}</p>
			}
		} @else {
			<Stock page={page} />
		}
	</>
}

/** Without a text it fails. */
function Line(props) @{
	const { page, text } = props;
	page.work();
	if (text === null) throw new Error('no price');
	<p>{(typeof text === 'string' ? text : use(text)) as string}</p>
}

/** An update renders all its lines, and the @try around two of them. */
function Order(props) @{
	const { page } = props;
	const [lines, setLines] = useState(['title. ', 'price. ', 'total. ']);
	page.setLines = setLines;
	@try {
		<>
			@try {
				<>
					<Line page={page} text={lines[0]} />
					<Line page={page} text={lines[1]} />
				</>
			} @catch (error) {
				<Fallback text={page.near} error={error} />
			}
			<Line page={page} text={lines[2]} />
		</>
	} @pending {
		<p>{'loading order. '}</p>
	}
}

export function OrderPage(props) @{
	const { page } = props;
	<>
		<Cue page={page} />
		<Order page={page} />
	</>
}

/** A page inside another renderer's page. That one takes the errors no @catch is left for. */
export function HostedPage(props) @{
	bindRendererRegionOwner(props);

	<Page page={props.page} />
}
