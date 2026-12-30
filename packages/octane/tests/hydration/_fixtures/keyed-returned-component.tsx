/** @jsxImportSource octane */
import { Suspense, use, useState } from 'octane';

function Profile({ name }: { name: string }) {
	const [draft, setDraft] = useState('');
	return (
		<label>
			{name}
			<input value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
		</label>
	);
}

function Empty() {
	return null;
}

function Loaded({ data }: { data: Promise<string> }) {
	return <output>{use(data)}</output>;
}

export function OnlyChild({ user }: { user: string }) {
	return (
		<main>
			<Profile key={user} name={user} />
		</main>
	);
}

export function BetweenSiblings({ user }: { user: string }) {
	return (
		<main>
			<h1>Account</h1>
			<Profile key={user} name={user} />
			<Empty key={`${user}-empty`} />
			<p>Footer</p>
		</main>
	);
}

export function Root({ user }: { user: string }) {
	return <Profile key={user} name={user} />;
}

function Panel({ user, data }: { user: string; data: Promise<string> }) {
	return (
		<section>
			<Profile key={user} name={user} />
			<Loaded key={`${user}-data`} data={data} />
		</section>
	);
}

export function Waiting({ user, data }: { user: string; data: Promise<string> }) {
	return (
		<main>
			<Suspense fallback={<i>Loading</i>}>
				<Panel user={user} data={data} />
			</Suspense>
		</main>
	);
}
