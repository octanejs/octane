import { Activity, use, useState } from 'octane';

export type AnyRef = ((element: HTMLElement | null) => void | (() => void)) | { current: any };
export interface Content {
	data?: Promise<string>;
	error?: string;
	version: number;
	rows: number[];
	open?: boolean;
}
export interface PageProps {
	refs: (name: string) => AnyRef;
	sorry?: Promise<string> | undefined;
	boxFirst?: boolean;
	set: {
		content: (next: Content) => void;
		data: (next: Pick<Content, 'data' | 'error'>) => void;
		box: (next: { version: number; rows: number[] }) => void;
		more: (next: Promise<string>) => void;
		shown: (next: boolean) => void;
	};
}

function Data(props: PageProps & { content: Content }) @{
	const [own, set] = useState<Pick<Content, 'data' | 'error'> | null>(null);
	props.set.data = set;
	const { data, error } = own ?? props.content;
	if (error) throw new Error(error);
	<p>{(data ? use(data) : 'text') as string}</p>
}

function Box(props: PageProps & { version: number; rows: number[] }) @{
	const [own, set] = useState<{ version: number; rows: number[] } | null>(null);
	props.set.box = set;
	const { version, rows } = own ?? props;
	const rest = { ref: props.refs(`spread ${version}`) };
	<div>
		<b ref={props.refs(`version ${version}`)}>{'box'}</b>
		<i {...rest}>{'spread'}</i>
		@for (const row of rows; key row) {
			<u ref={props.refs(`row ${row}`)}>{'row'}</u>
		}
	</div>
}

function Parts(props: PageProps & { content: Content }) @{
	const { version, rows } = props.content;
	<>
		@if (props.boxFirst) {
			<Box {...props} version={version} rows={rows} />
		}
		<Data {...props} />
		@if (!props.boxFirst) {
			<Box {...props} version={version} rows={rows} />
		}
	</>
}

function Sorry(props: PageProps) @{
	<p ref={props.refs('sorry')}>{(props.sorry ? use(props.sorry) : 'sorry') as string}</p>
}

function More(props: PageProps) @{
	const [data, set] = useState<Promise<string> | null>(null);
	props.set.more = set;
	<p>{(data === null ? 'more' : use(data)) as string}</p>
}

/** `Data` waits or fails, and `Box` beside it has the refs. */
export function Page(props: PageProps) @{
	const [content, setContent] = useState<Content>({ version: 0, rows: [0] });
	const [shown, setShown] = useState(true);
	props.set.content = setContent;
	props.set.shown = setShown;
	<main>
		@if (shown) {
			@try {
				<>
					<section>
						@try {
							<Parts {...props} content={content} />
						} @pending {
							<p>{'loading'}</p>
						} @catch (error) {
							<Sorry {...props} />
						}
					</section>
					<More {...props} />
				</>
			} @pending {
				<p>{'loading page'}</p>
			}
		}
	</main>
}

/** A tab that isn't shown while its content waits. */
export function Tab(props: PageProps) @{
	const [content, setContent] = useState<Content>({ version: 0, rows: [0], open: true });
	props.set.content = setContent;
	<Activity mode={content.open ? 'visible' : 'hidden'}>
		@try {
			<Parts {...props} content={content} />
		} @pending {
			<p>{'loading'}</p>
		}
	</Activity>
}

/** Waits for its data, and gets its first ref later. */
export function Late(props: PageProps) @{
	const [content, setContent] = useState<Content>({ version: 0, rows: [] });
	props.set.content = setContent;
	<main>
		@if (props.boxFirst) {
			<b ref={props.refs('elsewhere')}>{'box'}</b>
		}
		@try {
			<>
				<Data {...props} content={content} />
				@if (content.open) {
					<u ref={props.refs('late')}>{'late'}</u>
				}
			</>
		} @pending {
			<p>{'loading'}</p>
		}
	</main>
}
