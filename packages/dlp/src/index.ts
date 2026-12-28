// @accesskit-js/dlp public entry (D2-01; 04 §3; contracts/11 §3; ADR-008, ADR-049): the Detector port,
// the DLP profile, and the scanner that combines detector results. No dependency on the
// authorization core: a host with its own authorization can use it alone (ADR-008, ADR-035).
export type { AbortSignalLike, DetectionResult, DetectorContext, DetectorPort, Finding, RegisteredDetector } from './detector.js';
export type { CompiledDlpProfile, DlpEffect, DlpProfileDetector, DlpProfileDocument, DlpProfileResult } from './profile.js';
export { compileDlpProfile, DLP_LIMITS } from './profile.js';
export type { DetectorStatus, DlpDetectorRecord, DlpEvidence, DlpMetricsPort, DlpRange, DlpReasonCode, DlpScanner, DlpScanResult } from './scan.js';
export { createScanner } from './scan.js';
