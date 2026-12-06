// The Detector port (contracts/11 §3; 04 §3; ADR-008, ADR-049). A detector proposes classifications
// of a text; it never decides what is disclosed. Positions are UTF-16 half-open offsets into the very
// text it was given. The scanner checks every result against that text and the detector's registered
// ID and version before using it; a result that is not exactly this shape is a failure of the
// detector (status `invalid`), never findings.

/**
 * The part of an AbortSignal the package uses. A DOM or Node AbortSignal is one; the package stays
 * free of DOM and Node types.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** One proposed classification of a range of the text. No text, fragment or raw diagnostic. */
export interface Finding {
  readonly detectorId: string;
  readonly detectorVersion: string;
  readonly classification: string;
  /** UTF-16 half-open offsets into the scanned text: 0 <= start < end <= text.length, never inside a surrogate pair. */
  readonly start: number;
  readonly end: number;
  /** A finite score, if the detector has one. Never used to allow anything. */
  readonly score?: number;
}

/** A detector's answer. `ok` with no findings (nothing found) is not a failure; the others are. */
export type DetectionResult =
  | { readonly status: 'ok'; readonly findings: readonly Finding[] }
  | { readonly status: 'error' | 'timeout' | 'unsupported'; readonly code: string };

/** What a detector is told about the scan (no tenant, principal or resource). */
export interface DetectorContext {
  readonly direction: 'input' | 'output';
  readonly profileId: string;
}

/** contracts/11 §3. The signal carries the host's deadline; a detector should stop when it aborts. */
export interface DetectorPort {
  detect(text: string, context: DetectorContext, signal: AbortSignalLike): Promise<DetectionResult>;
}

/** A detector as the host registers it with a scanner: the ID and version its findings must carry. */
export interface RegisteredDetector {
  readonly id: string;
  readonly version: string;
  readonly port: DetectorPort;
}
