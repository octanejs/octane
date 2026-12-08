import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { ImageResponse, type ImageResponseOptions } from '@vercel/og';
import type { Plugin } from 'vite';
import { docsMeta, type DocMeta } from './src/content/docs-meta.ts';
import { SOCIAL_IMAGE_SIZE } from './src/lib/social-image.ts';
import { FLAME_CREAM, FLAME_CREAM_D } from './src/pages/home/sections/flame.ts';

const accents = { 'Start here': '#ff8962', 'Learn Octane': '#ff5972', Explore: '#a9a2ff' };

// Stack outlines of the Octane flame and fade them into the background
// before they reach the text. The wordmark and paths come from the site.
function backdrop(logo: string, accent: string, edge: number) {
	const base = '#1d2027';
	const layers = Array.from(
		{ length: 26 },
		(_, i) =>
			`<use xlink:href="#flame" transform="translate(${1013 - i * 13} ${5 - i * 20}) scale(6.1)" />`,
	);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630">
		<defs>
			<path id="flame" d="${FLAME_CREAM_D}" fill="${base}" fill-opacity=".68" stroke="${accent}" stroke-width=".68" />
			<radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="1200" cy="0" r="660">
				<stop stop-color="${accent}" stop-opacity=".46" />
				<stop offset="1" stop-color="${accent}" stop-opacity="0" />
			</radialGradient>
			<linearGradient id="fade" gradientUnits="userSpaceOnUse" x1="${edge}" y1="0" x2="${edge + 200}" y2="-200">
				<stop stop-color="${base}" />
				<stop offset="1" stop-color="${base}" stop-opacity="0" />
			</linearGradient>
		</defs>
		<rect width="100%" height="100%" fill="${base}" />
		${layers.join('')}
		<rect width="100%" height="100%" fill="url(#glow)" />
		<rect width="100%" height="100%" fill="url(#fade)" />
		<g transform="translate(76 58) scale(.765)">${logo}</g>
	</svg>`;
	return `url(data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')})`;
}

function text(children: string, style: Record<string, string | number>) {
	return { type: 'div', props: { style, children } };
}

// ImageResponse accepts plain elements, so the build needs no React runtime.
function card(doc: DocMeta, logo: string) {
	const accent = accents[doc.group];
	const longSummary = doc.description.length > 130;
	const wide = doc.title.length > 13 || longSummary;
	return {
		type: 'div',
		key: null,
		props: {
			style: {
				...SOCIAL_IMAGE_SIZE,
				display: 'flex',
				flexDirection: 'column',
				justifyContent: 'center',
				gap: 24,
				padding: '160px 76px 92px',
				backgroundImage: backdrop(logo, accent, wide ? 800 : 660),
				fontFamily: 'Inter',
			},
			children: [
				text('/  Docs', {
					position: 'absolute',
					top: 75,
					left: 445,
					fontSize: 43,
					color: accent,
					whiteSpace: 'pre',
				}),
				text(doc.title, {
					fontSize: Math.min(108, Math.floor(1840 / doc.title.length)),
					fontWeight: 800,
					letterSpacing: '-0.025em',
					lineHeight: 1.08,
					color: FLAME_CREAM,
				}),
				text(doc.description, {
					fontSize: longSummary ? 42 : 48,
					letterSpacing: '-0.015em',
					lineHeight: 1.27,
					color: '#d5d9e0',
					textWrap: 'balance',
					lineClamp: 4,
				}),
			],
		},
	};
}

// Render before Vite imports and fingerprints the PNGs. Neither the fonts
// nor the image renderer need to ship to the browser or the Worker.
export const docPreviews: Plugin = {
	name: 'octane-doc-previews',
	async config(_, { isPreview }) {
		if (isPreview) return;
		const fontDir = new URL('../benchmarks/tanstack-com/octane/public/fonts/', import.meta.url);
		const options: ImageResponseOptions = {
			...SOCIAL_IMAGE_SIZE,
			fonts: [
				{ name: 'Inter', weight: 400, data: readFileSync(new URL('Inter-Regular.ttf', fontDir)) },
				{ name: 'Inter', weight: 800, data: readFileSync(new URL('Inter-ExtraBold.ttf', fontDir)) },
			],
		};
		const logo = readFileSync(
			new URL('./src/assets/octane-logo.svg', import.meta.url),
			'utf8',
		).replaceAll('currentColor', FLAME_CREAM);
		const images = await Promise.all(
			docsMeta.map(async (doc) => {
				const image = new ImageResponse(card(doc, logo), options);
				return { slug: doc.slug, png: Buffer.from(await image.arrayBuffer()) };
			}),
		);
		const output = new URL('./.doc-previews/', import.meta.url);
		rmSync(output, { recursive: true, force: true });
		mkdirSync(output, { recursive: true });
		for (const { slug, png } of images) {
			writeFileSync(new URL(`${slug}.png`, output), png);
		}
	},
};
