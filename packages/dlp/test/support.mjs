// Test helpers for @accesskit-js/dlp: profiles, fake detectors and a recording metrics port.
import { compileDlpProfile } from '@accesskit-js/dlp';

/** A profile document with `detectors` ([id, required] pairs, version '1') and the default classifications. */
export function profileDoc({ detectors = [['d1', true]], classifications, mask = '[REDACTED]', direction = 'output' } = {}) {
  return {
    profileId: 'test-profile',
    revision: 1,
    direction,
    detectors: detectors.map(([id, required]) => ({ id, version: '1', required })),
    classifications: classifications ?? { 'secret.key': 'block', 'contact.phone': 'redact', 'contact.email': 'redact', 'public.code': 'allow' },
    mask,
  };
}

export function profile(o) {
  const r = compileDlpProfile(profileDoc(o));
  if (r.status !== 'ok') throw new Error(`profile: ${r.path}`);
  return r.profile;
}

/** A registered detector whose detect is `fn` (version '1' unless given). */
export const detector = (id, fn, version = '1') => ({ id, version, port: { detect: fn } });
/** A detect function answering ok with findings built by `make(text)` ([classification, start, end] triples). */
export const finds = (id, make = () => []) => async (text) => ({
  status: 'ok',
  findings: make(text).map(([classification, start, end]) => ({ detectorId: id, detectorVersion: '1', classification, start, end })),
});
export const answers = (result) => async () => result;
export const never = () => new Promise(() => {});

export function recorder({ throws = false, rejects = false } = {}) {
  const events = [];
  return {
    events,
    port: {
      increment(name, labels) {
        events.push([name, { ...labels }]);
        if (throws) throw new Error('metrics down');
        if (rejects) return Promise.reject(new Error('metrics down'));
        return undefined;
      },
    },
  };
}

export const live = () => new AbortController().signal;
