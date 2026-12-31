import { createPortal, useState } from 'octane';

function Panel(props) @{
	@if (props.open) {
		<section class="panel">{props.children}</section>
	}
}

function PageTitle(props) @{
	<>
		<title data-late="title">{props.text as string}</title>
		<p>{props.text as string}</p>
	</>
}

export function LateTags(props) @{
	<Panel open={props.open}>
		<title data-late="title">{props.text as string}</title>
		<meta data-late="meta" name="description" content={props.text} />
		<link data-late="link" rel="canonical" href="/late" />
		<p>{props.text as string}</p>
	</Panel>
}

export function LateComponent(props) @{
	<Panel open={props.open}>
		<div>
			<PageTitle text={props.text} />
		</div>
	</Panel>
}

export function LateRows(props) @{
	<ul>
		@for (const row of props.rows; key row) {
			<li>
				<Panel open={true}>
					<PageTitle text={row} />
				</Panel>
			</li>
		}
	</ul>
}

export function LateInPortal(props) @{
	<div>{createPortal(<LateComponent open={props.open} text={props.text} />, props.target)}</div>
}

export function LateOnClick() @{
	const [open, setOpen] = useState(false);
	<main>
		<button onClick={() => setOpen(!open)}>{'toggle'}</button>
		<LateTags open={open} text="One" />
	</main>
}

export function LateInDocument(props) @{
	<html>
		<head>
			<meta charset="utf-8" />
		</head>
		<body>
			@if (props.open) {
				<main>
					<title data-late="title">{props.text as string}</title>
					<p>{props.text as string}</p>
				</main>
			}
		</body>
	</html>
}
