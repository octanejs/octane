'use strong';
import { Form, Link, Outlet, useLoaderData, useSearch } from 'octane/router';

export function Shell() @{
	<div class="shell">
		<nav>
			<Link id="l-home" to="/">
				{'Home'}
			</Link>
			<Link id="l-cold" to="/org/1/project/2/task/3">
				{'Task 3'}
			</Link>
			<Link id="l-sib" to="/org/1/project/2/task/4">
				{'Task 4'}
			</Link>
			<Link id="l-tab" to="/org/1/project/2/task/4?tab=b">
				{'Task 4, tab b'}
			</Link>
			<Link id="l-pre" to="/org/5/project/6/task/7">
				{'Task 7'}
			</Link>
		</nav>
		<Outlet />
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
	const tab = String(useSearch<{ tab?: unknown }>().tab ?? 'a');
	<article class="task" data-task={task.id} data-tab={tab}>
		<h2 class="task-title" data-title={task.title}>
			{task.title as string}
		</h2>
		<Form class="rename">
			<input name="title" />
			<button type="submit">{'Save'}</button>
		</Form>
	</article>
}
