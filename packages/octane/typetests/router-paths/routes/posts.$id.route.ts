import { route } from 'octane/router';

export const Route = route('/posts/$id', {
	loader: ({ params }) => ({ title: `Post ${params.id}` }),
});
