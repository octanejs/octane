/**
 * Break-even workloads for #3479: one function per work shape, input type and
 * result size, so the page can time each inline and as a worker call. Each is
 * written the way a handler or effect would plausibly write it.
 */

const byAuthorThenPrice = (a, b) => a.author.localeCompare(b.author) || b.price - a.price;

/** One pass over object rows, a number out. */
export function totalPublished(rows) {
	let total = 0;
	for (const row of rows) if (row.published) total += row.price;
	return total;
}

/** One pass over object rows, about two thirds of them out as new objects. */
export function labelPublished(rows) {
	return rows
		.filter((row) => row.published)
		.map((row) => ({ id: row.id, label: `${row.title} by ${row.author}`, price: row.price }));
}

/** Sort, then keep one page of 50. */
export function topByAuthor(rows) {
	return [...rows].sort(byAuthorThenPrice).slice(0, 50);
}

/** Sort, every row out. */
export function sortByAuthor(rows) {
	return [...rows].sort(byAuthorThenPrice);
}

/** The accidental quadratic: `includes` over an array inside a loop over rows. */
export function countSelected(rows, selected) {
	let count = 0;
	for (const row of rows) if (selected.includes(row.id)) count++;
	return count;
}

/** A nested pass per row, every row out. */
export function withSameAuthor(rows) {
	return rows.map((row) => ({
		id: row.id,
		sameAuthor: rows.filter((other) => other.author === row.author).length,
	}));
}

/** One pass over text, a number out. */
export function countMatches(text, query) {
	let count = 0;
	for (const line of text.split('\n')) if (line.includes(query)) count++;
	return count;
}

/** `width` × `height` RGBA pixels with a deterministic pattern. */
export function pixels(width, height) {
	const bytes = new Uint8ClampedArray(width * height * 4);
	for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 31) & 255;
	return bytes.buffer;
}

/** One pass over bytes, 1,024 counts out. */
export function histogram(buffer) {
	const bytes = new Uint8Array(buffer);
	const bins = new Uint32Array(1024);
	for (let index = 0; index < bytes.length; index++) bins[(index & 3) * 256 + bytes[index]]++;
	return bins;
}

/** A 3×3 box blur: nine reads per byte, an image of the same size out. */
export function blur(buffer, width, height) {
	const source = new Uint8ClampedArray(buffer);
	const out = new Uint8ClampedArray(source.length);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			for (let channel = 0; channel < 4; channel++) {
				let sum = 0;
				let count = 0;
				for (let dy = -1; dy <= 1; dy++) {
					const row = y + dy;
					if (row < 0 || row >= height) continue;
					for (let dx = -1; dx <= 1; dx++) {
						const column = x + dx;
						if (column < 0 || column >= width) continue;
						sum += source[(row * width + column) * 4 + channel];
						count++;
					}
				}
				out[(y * width + x) * 4 + channel] = sum / count;
			}
		}
	}
	return out.buffer;
}
