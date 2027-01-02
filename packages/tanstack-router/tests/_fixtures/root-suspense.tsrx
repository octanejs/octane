import { use, useState } from 'octane';
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
} from '@octanejs/tanstack-router';
import { CompiledOutlet } from '@octanejs/tanstack-router/compiled';

export { RouterProvider } from '@octanejs/tanstack-router';
export { PreconfiguredRouterProvider } from '@octanejs/tanstack-router/compiled';

// A root layout that waits for something itself, above every route.
export const waiting = { answer: Promise.resolve('') };

function Answer({ answer }: { answer: Promise<string> | null }) @{
	const text = answer === null ? 'nothing asked' : use(answer);
	<output>{text}</output>
}

function Search() @{
	const [answer, setAnswer] = useState<Promise<string> | null>(null);
	<header>
		<button class="search" onClick={() => setAnswer(waiting.answer)}>
			search
		</button>
		<Answer answer={answer} />
	</header>
}

function Layout() @{
	<>
		<Search />
		<Outlet />
	</>
}

function CompiledLayout() @{
	<>
		<Search />
		<CompiledOutlet />
	</>
}

function Shell({ children }: { children?: unknown }) @{
	<div class="shell">{children}</div>
}

function Pending() @{
	<p class="pending">loading</p>
}

function Home() @{
	<p class="home">home</p>
}

export function makeRootRouter(options: {
	compiled: boolean;
	shell?: boolean;
	loader?: () => Promise<void>;
}) {
	const root = createRootRoute({
		component: options.compiled ? CompiledLayout : Layout,
		shellComponent: options.shell ? Shell : undefined,
		pendingComponent: Pending,
		pendingMs: 0,
		pendingMinMs: 0,
		loader: options.loader,
	});
	const home = createRoute({ getParentRoute: () => root, path: '/', component: Home });
	return createRouter({
		routeTree: root.addChildren([home]),
		history: createMemoryHistory({ initialEntries: ['/'] }),
	});
}
