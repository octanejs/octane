export interface StyleTextProps {
	source: string;
}

export interface SplitStyleTextProps {
	first: string;
	second: unknown;
	third: string;
}

export function ServerRenderedStyle(props: StyleTextProps) @{
	<section>
		<style data-kind="server-rendered">{props.source as string}</style>
		<div id="styled-target">{'styled target'}</div>
	</section>
}

export function ChildrenPropStyle(props: StyleTextProps) @{
	<section>
		<style data-kind="children-prop" children={props.source} />
		<div>{'styled target'}</div>
	</section>
}

export function StaticNestingStyle() @{
	<section>
		<style data-kind="static-nesting">{'.card{&:hover{color:red}}'}</style>
		<div>{'styled target'}</div>
	</section>
}

export function StaticBoundaryStyle() @{
	<section>
		<style data-kind="static-boundary">{'.card{content:"<b>&"}'}</style>
		<div>{'styled target'}</div>
	</section>
}

export function SplitStyle(props: SplitStyleTextProps) @{
	<section>
		<style data-kind="split">
			{props.first as string}
			{props.second}
			{props.third as string}
		</style>
		<div>{'styled target'}</div>
	</section>
}

export function ScopedRangeStyle() @{
	<>
		<style>
			@media (400px<width) {
				.scoped-range {
					color: red;
				}
			}
		</style>
		<div class="scoped-range">{'scoped range'}</div>
	</>
}

function StyleValue(props: StyleTextProps) @{
	<style data-kind="nested-component">{props.source as string}</style>
}

export function SvgStyleComponent(props: StyleTextProps) @{
	<svg>
		<StyleValue source={props.source} />
	</svg>
}

export function NoscriptStyleComponent(props: StyleTextProps) @{
	<section>
		<noscript>
			<StyleValue source={props.source} />
		</noscript>
	</section>
}

export function HeadStyleComponent(props: StyleTextProps) @{
	<html>
		<head>
			<StyleValue source={props.source} />
			<title>{'kept outside the stylesheet'}</title>
		</head>
		<body>
			<div>{'document body'}</div>
		</body>
	</html>
}
