/** @jsxImportSource octane */
'use client';
import { useLayoutEffect } from 'octane';
import type * as React from 'octane';
import { useBaseUiId } from '../internals/useBaseUiId';

export function useRegisteredLabelId(
	idProp: string | undefined,
	setLabelId: React.Dispatch<React.SetStateAction<string | undefined>>,
): string | undefined {
	const id = useBaseUiId(idProp);

	useLayoutEffect(() => {
		setLabelId(id);
		return () => {
			setLabelId((currentId) => (currentId === id ? undefined : currentId));
		};
	});

	return id;
}
