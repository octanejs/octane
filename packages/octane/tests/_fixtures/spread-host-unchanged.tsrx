export function SvgRow(props) @{
	<svg>
		<path id="svg-row" class={props.row.cls} d={props.row.d} {...props.row.attrs}></path>
	</svg>
}

export function DivRow(props) @{
	<div id="div-row" class={props.row.cls} {...props.row.attrs}></div>
}

export function SpreadInput(props) @{
	<input id="spread-input" {...props.row.attrs} />
}

export function SpreadHtml(props) @{
	<div id="spread-html" {...props.row.attrs}></div>
}
