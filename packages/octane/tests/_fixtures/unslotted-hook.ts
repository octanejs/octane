// octane-no-slot
// A custom-hook module that Octane does not compile, like a plain `.ts` outside
// the app root whose package.json does not declare `octane`. Its base hooks
// carry no slots, so each takes the custom hook's call site as its slot.
import { useRef, useState } from 'octane';

export function useUnslottedCounter(start: number) {
	const [n, setN] = useState(start);
	return { n, inc: () => setN(n + 1) };
}

export function useUnslottedLabelledCounter(start: number, label: string) {
	const [n, setN] = useState(start);
	const initialLabel = useRef(label);
	return { text: initialLabel.current + ':' + n, inc: () => setN(n + 1) };
}
