'use strong';
import { useState } from 'octane';

function Profile({ name }: { name: string }) @{
	const [draft, setDraft] = useState('');
	<label>
		{name}
		<input value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
	</label>
}

export function StrongReturn({ user }: { user: string }) {
	return (
		<main>
			<h1>Account</h1>
			<Profile key={user} name={user} />
		</main>
	);
}

export function StrongTemplate({ user }: { user: string }) @{
	<main>
		<h1>Account</h1>
		<Profile key={user} name={user} />
	</main>
}
