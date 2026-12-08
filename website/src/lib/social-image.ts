export const SOCIAL_IMAGE_SIZE = { width: 1200, height: 630 } as const;

// Open Graph attaches structured properties to the preceding image URL.
// A child route that replaces the image must also repeat its dimensions.
export function socialImageMeta(path: string, alt: string) {
	return [
		{ property: 'og:image', content: `https://octanejs.dev${path}` },
		{ property: 'og:image:width', content: String(SOCIAL_IMAGE_SIZE.width) },
		{ property: 'og:image:height', content: String(SOCIAL_IMAGE_SIZE.height) },
		{ property: 'og:image:alt', content: alt },
	];
}
