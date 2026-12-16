// Checks shared by the root entry and ./cursor (I3-04a). Internal: not exported by the package.

/** A plain lower-case identifier (PostgreSQL's limit is 63 bytes); quoted wherever it is used. */
export const COLUMN: RegExp = /^[a-z_][a-z0-9_]{0,62}$/;

/** A custom setting name: `<prefix>.<name>`, plain lower-case parts (PostgreSQL custom options have a dot). */
export const SETTING: RegExp = /^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$/;

/**
 * A string PostgreSQL receives unchanged as a text parameter: well-formed Unicode without NUL.
 * node-postgres encodes a parameter as UTF-8, which replaces a lone surrogate with U+FFFD, so the
 * database would compare a different string from the one authorize compares with ===. (A paired
 * surrogate is one code point under the u flag and does not match.) PostgreSQL rejects NUL in text,
 * so the query would fail instead of answering.
 */
export const roundTrips = (s: string): boolean => !/[\p{Cs}\u0000]/u.test(s);
