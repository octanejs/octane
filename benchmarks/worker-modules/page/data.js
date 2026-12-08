/** Deterministic inputs shared by the page and the worker. */

const AUTHORS = [
	'Ada Lovelace',
	'Grace Hopper',
	'Alan Turing',
	'Edsger Dijkstra',
	'Barbara Liskov',
];

/** `count` book-shaped rows: the size of a typical list a page renders. */
export function rows(count) {
	const out = new Array(count);
	for (let index = 0; index < count; index++) {
		out[index] = {
			id: index,
			title: `Book number ${index} of the series`,
			author: AUTHORS[index % AUTHORS.length],
			price: (index % 97) + 0.99,
			tags: ['fiction', index % 2 ? 'paperback' : 'hardback'],
			published: index % 3 !== 0,
		};
	}
	return out;
}

/** The same rows as CSV text, for the parse-in-a-worker workload. */
export function csv(count) {
	let text = 'id,title,author,price,published\n';
	for (const row of rows(count)) {
		text += `${row.id},${row.title},${row.author},${row.price},${row.published}\n`;
	}
	return text;
}

export function parseCsv(text) {
	const lines = text.split('\n');
	const out = [];
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index];
		if (line === '') continue;
		const [id, title, author, price, published] = line.split(',');
		out.push({
			id: Number(id),
			title,
			author,
			price: Number(price),
			published: published === 'true',
		});
	}
	return out;
}

/** Parse, then reduce to a small summary: a worker call with a big input and a tiny result. */
export function summarize(text) {
	const totals = new Map();
	let count = 0;
	for (const row of parseCsv(text)) {
		count++;
		totals.set(row.author, (totals.get(row.author) ?? 0) + row.price);
	}
	return { count, totals: Object.fromEntries(totals) };
}

/** Parse and sort: a worker call whose result is as big as its input. */
export function sortRows(text) {
	return parseCsv(text).sort((a, b) => a.author.localeCompare(b.author) || b.price - a.price);
}
