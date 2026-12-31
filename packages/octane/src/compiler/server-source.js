// A source map for the browser carries the text of each authored file. What the
// browser's copy of a file leaves out because only the server may run it is
// blanked in that text too.

import { parseModule } from '#octane/compiler-parser';

/** @typedef {Array<[start: number, end: number]>} SourceRanges offsets into an authored file */
/** @typedef {{ sources: Array<string | null>, sourcesContent?: Array<string | null> }} AuthoredSourceMap */

// Also true for any quoted or escaped name and a comment after `module`; the parser decides.
const MAY_HAVE_SERVER_BLOCK = /\bmodule\s+server\b|\bmodule\s*["'\\/]/;

/**
 * The contents of a file's `module server` block, and a comment before them.
 *
 * @param {string} source
 * @param {string} filename
 * @returns {SourceRanges}
 */
export function serverBlockRanges(source, filename) {
	if (!MAY_HAVE_SERVER_BLOCK.test(source)) return [];
	return parseModule(source, filename)
		.body.filter(
			(node) =>
				node.type === 'TSModuleDeclaration' &&
				node.declare !== true &&
				(node.id.name ?? node.id.value) === 'server',
		)
		.flatMap(({ id, body }) => [
			[id.end, body.start],
			[body.start + 1, body.end - 1],
		]);
}

/**
 * Blanks server code in the authored text that `map`, for the browser, carries.
 * Line ends stay, so every position outside stays where it was.
 *
 * @param {AuthoredSourceMap | null | undefined} map
 * @param {(source: string, filename: string) => SourceRanges} [rangesOf]
 * @returns {boolean} whether any text changed
 */
export function blankServerSource(map, rangesOf = serverBlockRanges) {
	if (!map?.sourcesContent) return false;
	let changed = false;
	map.sourcesContent = map.sourcesContent.map((source, index) => {
		if (typeof source !== 'string') return source;
		let ranges;
		try {
			ranges = rangesOf(source, String(map.sources[index]).replace(/[?#].*$/, ''));
		} catch {
			// The input of an earlier tool may not parse, and says nothing about its parts.
			ranges = [[0, source.length]];
		}
		const text = ranges.reduce(
			(text, [start, end]) =>
				text.slice(0, start) +
				text.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' ') +
				text.slice(end),
			source,
		);
		changed ||= text !== source;
		return text;
	});
	return changed;
}
