'use strong';
// The router-data journey on octane/router itself, configured as the floor is:
// loaders read params only, so a search change selects nothing; entries stay
// fresh for 30 s; links preload on intent; and the rename action answers the
// task's revalidation itself (single flight) and skips the parents.
import { createRouter, route } from 'octane/router';
import { api, rename } from '../../shared/api.js';
import { Home, Org, Project, Shell, Task } from './App.tsrx';

const staleTime = 30_000;

const task = route('task/$task', {
	component: Task,
	staleTime,
	loader: ({ params, signal }) => api('task', { task: params.task }, signal),
	action: async ({ params, formData, set, skip }) => {
		const title = String(formData.get('title'));
		const { refreshed } = await rename(params.task, title, [['task', { task: params.task }]]);
		set(task, refreshed[0]);
		skip(org);
		skip(project);
		return null;
	},
});
const project = route('project/$project', {
	component: Project,
	staleTime,
	loader: ({ params, signal }) =>
		api('project', { org: params['org'], project: params.project }, signal),
	children: [task],
});
const org = route('org/$org', {
	component: Org,
	staleTime,
	loader: ({ params, signal }) => api('org', { org: params.org }, signal),
	children: [project],
});

export const router = createRouter({
	routes: [route('/', { component: Shell, children: [route('/', { component: Home }), org] })],
});
