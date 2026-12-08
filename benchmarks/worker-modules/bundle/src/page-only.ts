/** Page code that touches the DOM when it loads, as most page modules do. */
export const pageTitle = document.title;
export function show(text: string): void {
	document.body.dataset.result = text;
}
