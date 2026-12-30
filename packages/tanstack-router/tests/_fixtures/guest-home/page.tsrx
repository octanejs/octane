import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
} from '@octanejs/tanstack-router';
import { useState } from 'octane';
import { signal$ } from 'octane/signals';

function Home() @{
	const [books, setBooks] = useState(['Atlas', 'Fables']);
	const [query$] = useState(() => signal$(''));
	function choose(data: FormData) {
		const title = data.get('title');
		setBooks((books) => books.toSorted((a, b) => Number(b === title) - Number(a === title)));
	}
	<main>
		<form action={choose}>
			<input name="title" onInput={(event) => query$.set(event.currentTarget.value)} />
			<button type="submit">Read {query$.get() as string}</button>
		</form>
		<ul>
			@for (const book of books; key book) {
				<li>{book as string}</li>
			}
		</ul>
	</main>
}

function About() @{
	<h1>About the library</h1>
}

export async function loadRouter() {
	const root = createRootRoute({ component: Outlet });
	const routeTree = root.addChildren([
		createRoute({ getParentRoute: () => root, path: '/', component: Home }),
		createRoute({ getParentRoute: () => root, path: '/about', component: About }),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: ['/'] }),
	});
	await router.load();
	return router;
}
