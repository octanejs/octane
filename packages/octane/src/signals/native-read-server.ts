import {
	attachNativeReadWitnesses,
	createNativeReadCollector,
	type NativeReadWitness,
} from './native-read-collector.js';
import { setSignalDeclarationInvocation, supplyNativeReadSerializer } from './read-protocol.js';
import {
	mergeNativeSeedReads,
	rewindNativeSeedReads,
	serializeNativeSeedReads,
	type NativeSeedReads,
} from './native-read-seeds.js';
import { serializeScopeRead } from './seed-serialization.js';

export interface ServerFrame {
	collectorToken: number;
	reads: NativeSeedReads | null;
	/** The declaration invocation this scope interrupted, restored when it ends. */
	outerInvocation: number;
}

interface PassFrame {
	base: number;
	collectorToken: number;
}

/** Failed server branches cannot contribute seeds for markup they did not emit. */
export function createNativeServerReadDriver(
	record: (reads: NativeReadWitness) => void,
	recordFailure: () => void,
) {
	// This driver's serialize is the only consumer of source serialization.
	supplyNativeReadSerializer(serializeScopeRead);
	const frames: ServerFrame[] = [];
	const passes: PassFrame[] = [];
	let depth = 0;
	let passDepth = 0;
	let base = 0;
	let invocations = 0;
	const collector = createNativeReadCollector((_owner, source, version) => {
		const frame = frames[depth - 1];
		if (frame === undefined) return;
		const reads = (frame.reads ??= { reads: new Map(), mixed: false });
		const previous = reads.reads.get(source);
		if (previous === undefined) reads.reads.set(source, version);
		else if (previous !== version) reads.mixed = true;
	});
	const witnesses = attachNativeReadWitnesses(collector);
	function append(reads: NativeReadWitness): void {
		if (depth === base) record(reads);
		else frames[depth - 1].reads = mergeNativeSeedReads(frames[depth - 1].reads, reads);
	}
	return {
		merge: mergeNativeSeedReads,
		rewindReads: rewindNativeSeedReads,
		serialize: serializeNativeSeedReads,
		isDetached: collector.isDetached,
		pauseLifecycle: () => collector.suspend(true),
		resumeLifecycle: (token: number) => collector.resume(token, true),
		checkpoint() {
			if (depth === base) return null;
			const frame = frames[depth - 1];
			const reads = frame.reads;
			return { frame, reads, size: reads?.reads.size ?? 0, mixed: reads?.mixed ?? false };
		},
		rewind(checkpoint: {
			frame: ServerFrame;
			reads: NativeSeedReads | null;
			size: number;
			mixed: boolean;
		}): void {
			checkpoint.frame.reads = checkpoint.reads;
			rewindNativeSeedReads(checkpoint.reads, checkpoint.size, checkpoint.mixed);
		},
		beginPass(): number {
			const token = passDepth++;
			const pass = (passes[token] ??= { base: 0, collectorToken: -1 });
			pass.base = base;
			pass.collectorToken = collector.beginRender();
			base = depth;
			return token;
		},
		endPass(token: number): void {
			const pass = passes[token];
			base = pass.base;
			passDepth = token;
			collector.endRender(pass.collectorToken);
		},
		beginScope(owner: object): number {
			const token = depth++;
			const frame = (frames[token] ??= { collectorToken: -1, reads: null, outerInvocation: 0 });
			frame.reads = null;
			frame.collectorToken = collector.beginScope(owner);
			// Each body invocation is one render for redeclared signal facades.
			frame.outerInvocation = setSignalDeclarationInvocation(++invocations);
			return token;
		},
		endScope(token: number, completed: boolean): void {
			const frame = frames[token];
			const reads = frame.reads;
			frame.reads = null;
			depth = token;
			setSignalDeclarationInvocation(frame.outerInvocation);
			try {
				if (completed && reads !== null) append(reads);
				else if (!completed && reads !== null) recordFailure();
			} finally {
				collector.endScope(frame.collectorToken);
			}
		},
		/** A renderer boundary may emit its successful body in a later segment. */
		beginCapture(): number {
			const token = depth++;
			const frame = (frames[token] ??= { collectorToken: -1, reads: null, outerInvocation: 0 });
			frame.collectorToken = -1;
			frame.reads = null;
			return token;
		},
		finishCapture(token: number, merge: boolean): NativeSeedReads | null {
			const frame = frames[token];
			const reads = frame.reads;
			frame.reads = null;
			depth = token;
			if (merge && reads !== null) append(reads);
			return reads;
		},
		append,
		beginWitness: witnesses.beginWitness,
		finishWitness: witnesses.finishWitness,
		replay: witnesses.replay,
	};
}
