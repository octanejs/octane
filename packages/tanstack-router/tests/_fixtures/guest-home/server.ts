import { RouterProvider } from '@octanejs/tanstack-router';
import { renderToString } from 'octane/server';
import { loadRouter } from './page.tsrx';

export async function render() {
	return renderToString(RouterProvider, { router: await loadRouter() }).html;
}
