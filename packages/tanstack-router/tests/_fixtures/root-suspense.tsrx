import { use, useState } from 'octane';
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	getRouteApi,
	Outlet,
} from '@octanejs/tanstack-router';
import {
	CompiledOutlet,
	getRouteApi as getCompiledRouteApi,
} from '@octanejs/tanstack-router/compiled';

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

type RootApi = { useLoaderData(): any; useRouteContext(): any };
const rootApi = getRouteApi('__root__') as RootApi;
const compiledRootApi = getCompiledRouteApi('__root__') as RootApi;

// It needs what the root loader or the root's `beforeLoad` gives, as a page title does.
function Title({ root }: { root: RootApi }) @{
	const loaded = root.useLoaderData();
	// Data that the loader didn't wait for.
	if (loaded?.later) use(loaded.later);
	const context = root.useRouteContext();
	const [count, setCount] = useState(0);
	<button class="title" onClick={() => setCount(count + 1)}>
		{`${(loaded ?? context).title.trim()}, ${count}`}
	</button>
}

function TitleLayout() @{
	<>
		<Title root={rootApi} />
		<Outlet />
	</>
}

function CompiledTitleLayout() @{
	<>
		<Title root={compiledRootApi} />
		<CompiledOutlet />
	</>
}

function Failed({ error }: { error: Error }) @{
	<p class="failed">{error.message}</p>
}

/** A root route whose loader or `beforeLoad` depends on the `page` in the address. */
export function makePagedRouter(options: {
	compiled: boolean;
	shell: boolean;
	work: 'loader' | 'beforeLoad';
	load: (page: number) => unknown;
}) {
	const root = createRootRoute({
		component: options.compiled ? CompiledTitleLayout : TitleLayout,
		shellComponent: options.shell ? Shell : undefined,
		pendingComponent: Pending,
		pendingMs: 0,
		pendingMinMs: 0,
		errorComponent: Failed,
		staleTime: Infinity,
		validateSearch: (search: Record<string, unknown>) => ({ page: Number(search.page ?? 1) }),
		...(options.work === 'loader'
			? {
					loaderDeps: ({ search }: any) => ({ page: search.page }),
					loader: ({ deps }: any) => options.load(deps.page),
				}
			: { beforeLoad: ({ search }: any) => options.load(search.page) }),
	});
	const home = createRoute({ getParentRoute: () => root, path: '/', component: Home });
	return createRouter({
		routeTree: root.addChildren([home]),
		history: createMemoryHistory({ initialEntries: ['/?page=1'] }),
	});
}
