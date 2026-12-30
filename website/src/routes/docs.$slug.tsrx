import { createFileRoute } from '@octanejs/tanstack-router/compiled';
import { DocPage } from '../pages/doc-page/DocPage.tsrx';
import { docHead } from '../pages/doc-page/doc-head.ts';

export const Route = createFileRoute('/docs/$slug')({
	head: ({ params }) => docHead(params.slug),
	component: DocPage,
});
