import { Suspense, use, useId, useState, type OctaneNode } from 'octane';

export type Load = (id: string) => Promise<string>;

interface PageProps {
	load: Load;
}

interface PartProps extends PageProps {
	id: string;
}

function Late({ id, load }: PartProps) {
	const text = use(load(id));
	const inputId = useId();
	const [own] = useState(() => id);
	return (
		<p class="late">
			<label for={inputId}>{`${own}: ${text}`}</label>
			<input id={inputId} />
		</p>
	);
}

function Broken({ id, load }: PartProps): OctaneNode {
	use(load(id));
	throw new Error('no stock');
}

export function HeadTag({ load }: PageProps) {
	return (
		<>
			<title>Shop</title>
			<main>
				<Suspense fallback="Loading">
					<Late id="a" load={load} />
				</Suspense>
			</main>
		</>
	);
}

export function Directive({ load }: PageProps) {
	const open = true;
	return (
		<>
			@if (open) {
				<b>Open</b>
			}
			<Suspense fallback="Loading">
				<Late id="a" load={load} />
			</Suspense>
		</>
	);
}

export function InDirectives({ load }: PageProps) {
	const ids = ['a', 'b'];
	return (
		<>
			@for (const id of ids; key id) {
				<Suspense fallback="Loading">
					<Late id={id} load={load} />
				</Suspense>
			}
			@switch (ids.length) {
				@case 2: {
					<Suspense fallback="Loading">
						<Late id="c" load={load} />
					</Suspense>
				}
			}
			@try {
				<Late id="d" load={load} />
			} @pending {
				<i>Loading</i>
			}
		</>
	);
}

export function Nested({ load }: PageProps) {
	return (
		<>
			<title>Shop</title>
			<Suspense fallback="Loading">
				<Late id="a" load={load} />
				<Suspense fallback="Loading">
					<Late id="b" load={load} />
				</Suspense>
			</Suspense>
		</>
	);
}

function Row({ id, load }: PartProps) {
	return (
		<>
			<title>{id}</title>
			<Suspense fallback="Loading">
				<Late id={id} load={load} />
			</Suspense>
		</>
	);
}

export function Rows({ load }: PageProps) {
	return (
		<ul>
			<Row id="a" load={load} />
			<Row id="b" load={load} />
			{['c', 'd'].map((id) => (
				<Row key={id} id={id} load={load} />
			))}
		</ul>
	);
}

function Layout({ id, load, children }: PartProps & { children: OctaneNode }) {
	return (
		<>
			<title>{id}</title>
			<main>{children}</main>
			<Suspense fallback="Loading">
				<Late id={id} load={load} />
			</Suspense>
		</>
	);
}

export function Layouts({ load }: PageProps) {
	return (
		<Layout id="a" load={load}>
			<Layout id="b" load={load}>
				<Row id="c" load={load} />
			</Layout>
		</Layout>
	);
}

export function Caught({ load }: PageProps) {
	return (
		<>
			<title>Shop</title>
			@try {
				<Broken id="a" load={load} />
			} @pending {
				<i>Loading</i>
			} @catch (error) {
				<p class="caught">Sold out</p>
			}
		</>
	);
}

function Prices({ load }: PageProps) {
	return (
		<>
			<meta name="currency" content="EUR" />
			<p class="late">{'a: ' + use(load('a'))}</p>
			<p class="late">{'b: ' + use(load('b'))}</p>
		</>
	);
}

/** The reads are in the fragment itself, one after the other. */
export function ReadsInFragment({ load }: PageProps) {
	return (
		<main>
			<Suspense fallback="Loading">
				<Prices load={load} />
			</Suspense>
		</main>
	);
}

function Offer({ load, sold }: PageProps & { sold: () => boolean }) {
	if (sold()) {
		return (
			<>
				@if (true) {
					<b>Sold out</b>
				}
				<p class="late">{'b: ' + use(load('b'))}</p>
			</>
		);
	}
	return (
		<>
			<title>Offer</title>
			<p class="late">{'a: ' + use(load('a'))}</p>
		</>
	);
}

/** Another fragment is returned once the data for the first one has arrived. */
export function OtherFragment({ load, sold }: PageProps & { sold: () => boolean }) {
	return (
		<main>
			<Suspense fallback="Loading">
				<Offer load={load} sold={sold} />
			</Suspense>
		</main>
	);
}
