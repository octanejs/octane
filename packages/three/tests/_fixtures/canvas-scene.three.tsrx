import { useContext, useState, useTransition } from '@octanejs/three/renderer';
import { CanvasTheme } from './canvas-context.ts';

export function CanvasScene(props) @{
	<group ref={props.objectRef} name={props.name} />
}

export function TransitionCanvasScene(props) @{
	const [name, setName] = useState('before');
	const [, start] = useTransition();
	props.captureUpdate((next) => start(() => setName(next)));
	<group ref={props.objectRef} name={name} />
}

export function ContextCanvasScene(props) @{
	const theme = useContext(CanvasTheme);
	<group ref={props.objectRef} name={theme} />
}
