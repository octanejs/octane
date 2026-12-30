import { Suspense, use } from 'octane';
import {
	Body,
	Head,
	HeadContent,
	Html,
	Outlet,
	ScriptOnce,
	Scripts,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	routerContext as RouterContext,
} from '@octanejs/tanstack-router';
import type { AnyRouter } from '@tanstack/router-core';

function RootDocument() @{
	<Html lang="en">
		<Head>
			<HeadContent />
		</Head>
		<Body class="document-body">
			<ScriptOnce children="globalThis.__octaneRouterSsr=true" />
			<Outlet />
			<Scripts />
		</Body>
	</Html>
}

function MultipleManagerDocument() @{
	<Html lang="en">
		<Head>
			<HeadContent />
			<HeadContent />
		</Head>
		<Body class="document-body">
			<Outlet />
			<Scripts />
			<Scripts />
		</Body>
	</Html>
}

export function ManagedHeadOwners(props: { router: AnyRouter; secondary: boolean }) @{
	<RouterContext value={props.router}>
		<HeadContent />
		@if (props.secondary) {
			<HeadContent />
		}
	</RouterContext>
}

function IndexPage() @{
	<>
		<main id="content">Rendered on the server</main>
		<style>
			#content {
				color: rgb(12, 34, 56);
			}
		</style>
	</>
}

function AsyncChunk(props: { promise: Promise<string>; id: string }) @{
	const text = use(props.promise);
	<p id={props.id}>{text as string}</p>
}

function makeStaggeredSuspensePage() {
	const p1 = new Promise<string>((r) => setTimeout(() => r('wave-one'), 10));
	const p2 = new Promise<string>((r) => setTimeout(() => r('wave-two'), 25));
	const p3 = new Promise<string>((r) => setTimeout(() => r('wave-three'), 40));
	return function StaggeredSuspensePage() @{
		<>
			<main id="content">
				<Suspense
					fallback={@{
						<em>wait-1</em>
					}}
				>
					<AsyncChunk id="c1" promise={p1} />
				</Suspense>
				<Suspense
					fallback={@{
						<em>wait-2</em>
					}}
				>
					<AsyncChunk id="c2" promise={p2} />
				</Suspense>
				<Suspense
					fallback={@{
						<em>wait-3</em>
					}}
				>
					<AsyncChunk id="c3" promise={p3} />
				</Suspense>
			</main>
			<style>
				#content {
					color: rgb(34, 56, 78);
				}
			</style>
		</>
	};
}

export function makeSsrRouter(
	options: {
		routeSsr?: boolean | 'data-only';
		scrollRestoration?: boolean;
		multipleManagers?: boolean;
		staggeredSuspense?: boolean;
	} = {},
) {
	const rootRoute = createRootRoute({
		component: options.multipleManagers ? MultipleManagerDocument : RootDocument,
		head: () => ({
			meta: [
				{ title: 'Octane Router SSR' },
				{ name: 'description', content: 'Rendered by Octane' },
			],
			styles: [{ children: ':root { --route-style: present; }' }],
		}),
		scripts: () => [{ src: '/entry.js' }],
	});
	const indexRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: '/',
		component: options.staggeredSuspense ? makeStaggeredSuspensePage() : IndexPage,
		ssr: options.routeSsr,
	});
	const router = createRouter({
		routeTree: rootRoute.addChildren([indexRoute]),
		history: createMemoryHistory({ initialEntries: ['/'] }),
		ssr: { nonce: 'octane-csp' },
		scrollRestoration: options.scrollRestoration,
	});
	router.isServer = true;
	return router;
}
