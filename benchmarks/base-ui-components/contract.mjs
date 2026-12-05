export const INSTANCE_COUNT = 24;
export const UPDATE_COUNT = 10;

export const POPUP_LANES = [
	'select',
	'menu',
	'combobox',
	'dialog',
	'drawer',
	'navigation-menu',
	'collapsible',
	'accordion',
];
export const LANES = [...POPUP_LANES, 'toast'];

export function operationsFor(lane) {
	if (!LANES.includes(lane)) throw new Error(`Unknown Base UI lane: ${lane}`);
	return POPUP_LANES.includes(lane) ? ['mount', 'rerender', 'open'] : ['mount', 'rerender'];
}
