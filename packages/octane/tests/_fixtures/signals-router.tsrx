import { Link, Outlet, useLoaderData, useParams } from 'octane/router';

export function Shell() @{
	<div class="shell">
		<nav>
			<Link id="l-home" to="/">
				{'Home'}
			</Link>
			<Link id="l-3" to="/org/1/project/2/task/3">
				{'Task 3'}
			</Link>
			<Link id="l-4" to="/org/1/project/2/task/4">
				{'Task 4'}
			</Link>
			<Link id="l-5" to="/org/1/project/2/task/5">
				{'Task 5'}
			</Link>
			<Link id="l-7" to="/org/5/project/6/task/7">
				{'Task 7'}
			</Link>
		</nav>
		@try {
			<Outlet />
		} @pending {
			<p class="pending">{'loading'}</p>
		}
	</div>
}

export function Home() @{
	<p class="home">{'Home'}</p>
}

export function Org() @{
	const org = useLoaderData<{ id: string; name: string }>();
	<section class="org" data-org={org.id}>
		<h1>{org.name as string}</h1>
		<Outlet />
	</section>
}

export function Project() @{
	const project = useLoaderData<{ id: string; name: string }>();
	<section class="project" data-project={project.id}>
		<h2>{project.name as string}</h2>
		<Outlet />
	</section>
}

export function Task() @{
	const task = useLoaderData<{ id: string; title: string }>();
	const params = useParams();
	<article class="task" data-task={task.id} data-param={params['task'] as string}>
		{task.title as string}
	</article>
}
