import {
	Form,
	Link,
	Outlet,
	RouterProvider,
	useActionData,
	useDeferred$,
	useFetcher,
	useLoaderData,
	useLocation,
	useNavigation,
	useSearch,
} from 'octane/router';
import 'octane/signals';

export function Root() @{
	const navigation = useNavigation();
	<div class="root" data-nav={navigation.state}>
		<nav>
			<Link id="to-list" to="/list">
				{'List'}
			</Link>
			<Link id="to-item" to="/items/1" preloadDelay={10}>
				{'Item 1'}
			</Link>
			<Link id="to-lazy" to="/lazy" preloadDelay={10}>
				{'Lazy'}
			</Link>
		</nav>
		@try {
			<Outlet />
		} @pending {
			<p class="root-pending">{'loading'}</p>
		}
	</div>
}

export function Home() @{
	<p class="home">{'Home'}</p>
}

export function List() @{
	const data = useLoaderData<{ page: number; rows: string[] }>();
	const search = useSearch<{ page: number; sort?: string }>();
	<section class="list" data-page={String(data.page)} data-search-page={String(search.page)}>
		{data.rows.join(',') as string}
	</section>
}

export function Item() @{
	const item = useLoaderData<{ id: string; title: string }>();
	const result = useActionData<{ saved: string }>();
	const location = useLocation();
	<article class="item" data-id={item.id} data-state={String(location.state ?? '')}>
		<h1>{item.title as string}</h1>
		@if (result) {
			<p class="saved">{result.saved as string}</p>
		}
		<Form id="rename">
			<input name="title" defaultValue="renamed" />
			<button id="rename-submit" type="submit">
				{'Save'}
			</button>
		</Form>
		<Like />
		@try {
			<Comments />
		} @pending {
			<p class="comments-pending">{'comments loading'}</p>
		}
	</article>
}

function Comments() @{
	const comments$ = useDeferred$<string[]>('comments');
	<ul class="comments">{comments$.get().join('|') as string}</ul>
}

function Like() @{
	const fetcher = useFetcher<{ likes: number }>({ key: 'like' });
	<div class="like" data-state={fetcher.state} data-likes={String(fetcher.data?.likes ?? 0)}>
		<Form id="like" fetcher={fetcher}>
			<button id="like-submit" type="submit">
				{'Like'}
			</button>
		</Form>
	</div>
}

export function RoutePending() @{
	<p class="route-pending">{'route loading'}</p>
}

export function RouteCatch(props: { error: unknown; reset: () => void }) @{
	<p class="route-catch">{String((props.error as Error)?.message ?? props.error) as string}</p>
}

export function RouteNotFound() @{
	<p class="route-not-found">{'no such item'}</p>
}

export function AppNotFound() @{
	<p class="app-not-found">{'404'}</p>
}

export function Secret() @{
	<p class="secret">{'secret'}</p>
}

/** A pathless layout: it wraps its children and adds no path segment. */
export function AuthLayout() @{
	<div class="auth">
		<Outlet />
	</div>
}

export function Login() @{
	<p class="login">{'login'}</p>
}

/** The component of a file route, imported on demand. */
export function LazyPage() @{
	<p class="lazy-page">{'lazy page'}</p>
}

/** A host that shows its own fallback while the router suspends on entry. */
export function Hosted(props: { router: import('octane/router').Router }) @{
	@try {
		<RouterProvider router={props.router} />
	} @pending {
		<p class="app-pending">{'starting'}</p>
	}
}
