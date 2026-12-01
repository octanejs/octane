/** Permit explicit undefined only on audited internal forwarding keys. */
export type AllowUndefined<Props, Keys extends keyof Props> = {
	[Key in keyof Props]: Key extends Keys ? Props[Key] | undefined : Props[Key];
};

/**
 * Permit explicit undefined on every optional key, for a user component that the
 * flow renders field by field from an element whose optional fields may be unset.
 */
export type AllowUndefinedOptional<Props> = {
	[Key in keyof Props]: {} extends Pick<Props, Key> ? Props[Key] | undefined : Props[Key];
};
