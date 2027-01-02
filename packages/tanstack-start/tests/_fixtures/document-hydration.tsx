/** @jsxImportSource octane */
import { startTransition, use, useEffect, useState } from 'octane';
import type { OctaneNode } from 'octane';
import {
	Body,
	Head,
	HeadContent,
	Html,
	Outlet,
	Scripts,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from '@octanejs/tanstack-router';
export { StartServer } from '../../src/runtime/server/StartServer.js';

function RootDocument({ children }: { children?: OctaneNode }) {
	return (
		<Html lang="en">
			<Head>
				<HeadContent />
			</Head>
			<Body>
				{children}
				<Scripts />
			</Body>
		</Html>
	);
}

function FailingDocument({ children }: { children?: OctaneNode }) {
	const [failed, setFailed] = useState(false);
	if (failed) throw new Error('document failed');
	return (
		<RootDocument>
			<button id="break" onClick={() => setFailed(true)}>
				break
			</button>
			{children}
		</RootDocument>
	);
}

function Counter() {
	const [count, setCount] = useState(0);
	return (
		<main>
			<input id="draft" aria-label="Draft" defaultValue="server" />
			<button id="counter" onClick={() => setCount((value) => value + 1)}>
				Count: {count}
			</button>
		</main>
	);
}

// What the header of `makeWaitingRouter` asks for on a click and at the start, and how
// often it was taken out.
export const waiting = {
	answer: Promise.resolve(''),
	first: null as Promise<string> | null,
	cleanups: 0,
};

function Answer({ answer }: { answer: Promise<string> | null }) {
	return <output>{answer === null ? 'nothing asked' : use(answer)}</output>;
}

function SearchLayout() {
	const [answer, setAnswer] = useState(waiting.first);
	const [count, setCount] = useState(0);
	useEffect(() => () => void waiting.cleanups++, []);
	return (
		<>
			<header>
				<button id="count" onClick={() => setCount((value) => value + 1)}>
					Count: {count}
				</button>
				<input id="text" aria-label="Text" />
				<button id="search" onClick={() => setAnswer(waiting.answer)}>
					search
				</button>
				<button id="search-later" onClick={() => startTransition(() => setAnswer(waiting.answer))}>
					search in a transition
				</button>
				<Answer answer={answer} />
			</header>
			<Outlet />
		</>
	);
}

function Loading() {
	return <p id="loading">loading</p>;
}

export function makeDocumentRouter(isServer: boolean, failing = false) {
	const root = createRootRoute({
		component: Outlet,
		shellComponent: failing ? FailingDocument : RootDocument,
	});
	const index = createRoute({
		getParentRoute: () => root,
		path: '/',
		component: Counter,
		scripts: () => [
			{ id: 'route-data', type: 'application/json', children: '{"value":"retained"}' },
		],
	});
	return createRouter({
		routeTree: root.addChildren([index]),
		history: createMemoryHistory({ initialEntries: ['/'] }),
		isServer,
		scrollRestoration: true,
		ssr: { nonce: 'fixture-nonce' },
	});
}

/** A search above every route, in the root layout of a page from the server. */
export function makeWaitingRouter(isServer: boolean, pending = false) {
	const root = createRootRoute({
		component: SearchLayout,
		shellComponent: RootDocument,
		pendingComponent: pending ? Loading : undefined,
	});
	const index = createRoute({ getParentRoute: () => root, path: '/', component: Counter });
	return createRouter({
		routeTree: root.addChildren([index]),
		history: createMemoryHistory({ initialEntries: ['/'] }),
		isServer,
	});
}
