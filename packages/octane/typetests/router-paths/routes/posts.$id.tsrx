import { Route } from './posts.$id.route.ts';

export default function Post() @{
	const post = Route.useLoaderData();
	<h1>{post.title}</h1>
}
