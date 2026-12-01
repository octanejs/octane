import { defineResource } from '../../_shared/scoped-effects/index.tsrx';
import { loadHistory, loadThread, subscribe, type RelaySubscription } from './api';
import type { ChannelId, HistoryPage, Message, ThreadReply } from './types';

/**
 * The latest page of a channel's history. Its result is delivered only while the
 * request is mounted for that channel; a stale response is ignored, not aborted.
 */
export const historyRequest = defineResource({
	timing: 'passive',
	create(props: {
		session: string;
		channel: ChannelId;
		failOnce: () => boolean;
		onLoad: (page: HistoryPage, channel: ChannelId) => void;
		onError: (channel: ChannelId) => void;
	}) {
		const { session, channel } = props;
		void loadHistory(session, channel, { failOnce: props.failOnce() })
			.then((page) => props.onLoad(page, channel))
			.catch(() => props.onError(channel));
	},
});

/** A thread's replies, delivered only while the request is mounted for that thread. */
export const threadRequest = defineResource({
	timing: 'passive',
	create(props: {
		channel: ChannelId;
		threadId: string;
		onReady: (replies: readonly ThreadReply[], channel: ChannelId, threadId: string) => void;
		onUnavailable: (channel: ChannelId, threadId: string) => void;
	}) {
		const { channel, threadId } = props;
		void loadThread(channel, threadId)
			.then((thread) => props.onReady(thread.replies, channel, threadId))
			.catch(() => props.onUnavailable(channel, threadId));
	},
});

// The last sequence each session has seen per channel, so a reconnect replays
// only the events it missed.
const replayCursors = new Map<string, number>();

/** A channel's live event stream. */
export const relayStream = defineResource({
	timing: 'passive',
	create(props: {
		session: string;
		channel: ChannelId;
		onOpen: (channel: ChannelId) => void;
		onReconnect: () => void;
		onMessage: (message: Message, channel: ChannelId) => void;
	}): RelaySubscription {
		const { session, channel } = props;
		const cursor = `${session}:${channel}`;
		return subscribe(session, channel, replayCursors.get(cursor) ?? 0, {
			onOpen: () => props.onOpen(channel),
			onReconnect: () => props.onReconnect(),
			onMessage: (message, sequence) => {
				replayCursors.set(cursor, Math.max(replayCursors.get(cursor) ?? 0, sequence));
				props.onMessage(message, channel);
			},
		});
	},
	destroy: (subscription) => subscription.close(),
});
