// A value-position host descriptor (`{cond ? <span ref={r}/> : null}`) — routed through the
// runtime de-opt renderer, whose object/callback ref must be detached when the node is removed.
export function RefHost(props) @{
	<div id="wrap">{props.show ? <span id="d" class="tracked" ref={props.r} /> : null}</div>
}

// In a fragment inside a condition, such an element belongs to a part without a Block of its own.
export function RefInFragment(props) @{
	<label id="wrap">
		{props.show ? <>{props.long ? <textarea id="d" ref={props.r} /> : <input id="i" />}</> : null}
	</label>
}

export function RefOrNothing(props) @{
	<div id="wrap">{props.show ? <>{props.long ? <b id="d" ref={props.r} /> : null}</> : null}</div>
}

export function RefBetweenElements(props) @{
	<div id="wrap">
		{props.show ? (
			<>
				<h1>t</h1>
				{props.long ? (
					<b id="d" ref={props.r}>
						<i>deep</i>
					</b>
				) : (
					<s />
				)}
				<p>p</p>
			</>
		) : null}
	</div>
}

function Hookless(props) @{
	<>{props.long ? <b id="d" ref={props.r} /> : <i id="i" />}</>
}
export function RefInHooklessComponent(props) @{
	<div id="wrap">
		@if (props.show) {
			<Hookless long={props.long} r={props.r} />
		}
	</div>
}

// Without hooks, the same form in returned JSX has no Block of its own either.
function HooklessReturn(props) {
	return <p>{props.long ? <>{props.long ? <b id="d" ref={props.r} /> : <i id="i" />}</> : null}</p>;
}
export function RefInReturnedJsx(props) @{
	<div id="wrap">
		@if (props.show) {
			<HooklessReturn long={props.long} r={props.r} />
		}
	</div>
}
