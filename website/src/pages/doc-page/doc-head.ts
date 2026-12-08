import type { DocMeta } from '../../content/docs-meta.ts';
import { socialImageMeta } from '../../lib/social-image.ts';

export function docTitle(doc: DocMeta | undefined) {
	return `Octane — ${doc?.title ?? 'Docs'}`;
}

export async function docHead(slug?: string) {
	// Route definitions load on every page. Keep the docs registry out of the home bundle.
	const { findDoc } = await import('../../content/docs.ts');
	const doc = findDoc(slug);
	const title = docTitle(doc);
	const description = doc?.description ?? 'Document not found.';
	return {
		meta: [
			{ title },
			{ name: 'description', content: description },
			{ property: 'og:title', content: title },
			{ property: 'og:description', content: description },
			...(doc?.image ? socialImageMeta(doc.image, `${title}. ${description}`) : []),
		],
	};
}
