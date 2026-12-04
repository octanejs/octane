/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { NOOP } from '../../internals/noop';
import type { ImageLoadingStatus } from '../root/AvatarRoot.tsrx';

interface UseImageLoadingStatusOptions {
	referrerPolicy?: React.HTMLAttributeReferrerPolicy | undefined;
	crossOrigin?: React.ImgHTMLAttributes<HTMLImageElement>['crossOrigin'] | undefined;
	sizes?: React.ImgHTMLAttributes<HTMLImageElement>['sizes'] | undefined;
	srcSet?: React.ImgHTMLAttributes<HTMLImageElement>['srcSet'] | undefined;
}

export function useImageLoadingStatus(
	src: string | undefined,
	{ referrerPolicy, crossOrigin, sizes, srcSet }: UseImageLoadingStatusOptions,
	enabled: boolean,
): [ImageLoadingStatus, React.Dispatch<React.SetStateAction<ImageLoadingStatus>>] {
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-form-controls]: the image is an
	// external system, so a per-instance loader owns it and the component subscribes to its status.
	// Upstream sets state synchronously in the loading effect, including the cached-image fast path,
	// which the loader keeps: a complete image reports its status before paint.
	const loader = React.useInitialValue(createImageLoader);
	const status = React.useSyncExternalStore(loader.subscribe, loader.getStatus, getIdleStatus);

	React.useLayoutEffect(() => {
		if (!enabled) {
			return NOOP;
		}
		return loader.load(src, srcSet, sizes, crossOrigin, referrerPolicy);
	});

	return [status, loader.setStatus];
}

function getIdleStatus(): ImageLoadingStatus {
	return 'idle';
}

function createImageLoader() {
	let status: ImageLoadingStatus = 'idle';
	const listeners = new Set<() => void>();

	const setStatus = (next: React.SetStateAction<ImageLoadingStatus>) => {
		const resolved = typeof next === 'function' ? next(status) : next;
		if (resolved !== status) {
			status = resolved;
			listeners.forEach((listener) => listener());
		}
	};

	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getStatus: () => status,
		setStatus,
		load(
			src: string | undefined,
			srcSet: UseImageLoadingStatusOptions['srcSet'],
			sizes: UseImageLoadingStatusOptions['sizes'],
			crossOrigin: UseImageLoadingStatusOptions['crossOrigin'],
			referrerPolicy: UseImageLoadingStatusOptions['referrerPolicy'],
		): () => void {
			if (!src && !srcSet) {
				setStatus('error');
				return NOOP;
			}

			let isMounted = true;
			const image = new window.Image();

			const updateStatus = (next: ImageLoadingStatus) => () => {
				if (!isMounted) {
					return;
				}

				setStatus(next);
			};

			setStatus('loading');
			image.onload = updateStatus('loaded');
			image.onerror = updateStatus('error');
			if (referrerPolicy) {
				image.referrerPolicy = referrerPolicy;
			}
			image.crossOrigin = crossOrigin ?? null;
			if (sizes) {
				image.sizes = sizes;
			}
			if (srcSet) {
				image.srcset = srcSet;
			}
			if (src) {
				image.src = src;
			}

			// Fast path for cached/decoded images
			if (image.complete) {
				setStatus(image.naturalWidth > 0 ? 'loaded' : 'error');
			}

			return () => {
				isMounted = false;
			};
		},
	};
}
