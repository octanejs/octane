import { Hydrate, useState, type HydrateProps, type OctaneNode } from 'octane';
import { load } from 'octane/hydration';

type CaseProps = {
	user: string;
	open?: boolean;
	hide?: boolean;
};

type HydrateCaseProps = CaseProps & {
	when: NonNullable<HydrateProps['when']>;
};

function Profile({ name }: { name: string }) @{
	const [count, setCount] = useState(0);
	<label>
		{name as string}
		<input defaultValue="" />
		<button type="button" onClick={() => setCount(count + 1)}>
			{name + ':' + count}
		</button>
	</label>
}

function Card(props: { children?: OctaneNode }) @{
	<section class="keyed-card">{props.children}</section>
}

export function BlockOnly({ user }: CaseProps) {
	return (
		<main>@{
			<Profile key={user} name={user} />
		}</main>
	);
}

export function FragmentIf({ user, open = true }: CaseProps) {
	return (
		<>
			<Profile key={user} name={user} />
			@if (open) {
				<p>Details</p>
			}
		</>
	);
}

export function FragmentKeyedCard({ user, open = true }: CaseProps) {
	return (
		<>
			<Card key={user}>
				<Profile key={user + ':inner'} name={user} />
			</Card>
			@if (open) {
				<p>Details</p>
			}
		</>
	);
}

export function KeyedCard({ user, open = true }: CaseProps) {
	return (
		<main>
			<Card key={user}>
				@if (open) {
					<p>Details</p>
				}
				<Profile name={user} />
			</Card>
		</main>
	);
}

export function SplitDefault({
	user,
	open = true,
	when,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	return (
		<main>
			<Hydrate when={when} onHydrated={onHydrated}>
				<Profile key={user} name={user} />
				@if (open) {
					<p>Details</p>
				}
			</Hydrate>
		</main>
	);
}

export function SplitDisabled({ user, open = true, when }: HydrateCaseProps) {
	return (
		<main>
			<Hydrate split={false} when={when}>
				<Profile key={user} name={user} />
				@if (open) {
					<p>Details</p>
				}
			</Hydrate>
		</main>
	);
}

export function SplitDirect({
	user,
	open = true,
	when,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	return (
		<Hydrate when={when} onHydrated={onHydrated}>
			<Profile key={user} name={user} />
			@if (open) {
				<p>Details</p>
			}
		</Hydrate>
	);
}

export function SplitFallbackDirect({
	user,
	open = true,
	when,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	return (
		<Hydrate when={when} fallback={<p>Loading</p>} onHydrated={onHydrated}>
			<Profile key={user} name={user} />
			@if (open) {
				<p>Details</p>
			}
		</Hydrate>
	);
}

export function SplitSpreadDirect({
	user,
	open = true,
	when,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	const options = { when, onHydrated };
	return (
		<Hydrate {...options}>
			<Profile key={user} name={user} />
			@if (open) {
				<p>Details</p>
			}
		</Hydrate>
	);
}

export function KeyedHydrateBlockOnly({
	user,
	when,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	return (
		<main>@{
			<Hydrate key={user} when={when} onHydrated={onHydrated}>
				<Profile name={user} />
			</Hydrate>
		}</main>
	);
}

export function PlainMainHydrate({
	user,
	onHydrated,
}: HydrateCaseProps & { onHydrated: () => void }) {
	const [count, setCount] = useState(0);
	return (
		<main>
			<Hydrate when={load()} onHydrated={onHydrated}>
				<p>Hi</p>
				<label>
					{user as string}
					<input defaultValue="" />
					<button type="button" onClick={() => setCount(count + 1)}>
						{user + ':' + count}
					</button>
				</label>
			</Hydrate>
		</main>
	);
}

export function TemplateEarlyReturn({ user, hide = false }: CaseProps) @{
	if (hide) return null;
	<main>
		<Profile key={user} name={user} />
	</main>
}
