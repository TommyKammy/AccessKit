// Ownership of the latest run (E1-02; 04 §4 ライフサイクル; acceptance E04; S23; ADR-029).
//
// A host that keeps state from enforcement results (the current view of one resource, a pending
// write's status) starts a new run while an older one may still be pending, and the older one may
// finish later (parallel completions in any order, a callback that ignores the abort). An Owner
// lets only the latest run apply its result, and only once:
//
//   claim(release)   starts a run. The previous claim is detached first (S23: the ownership token
//                    is cut before anything else), then its `release` is called (typically: abort
//                    its AbortController). A release that throws is ignored; one that claims again
//                    makes that newer claim the latest, and releases this one in turn.
//   settle(c, apply) applies a result: `apply` runs only if `c` is still the latest and not yet
//                    settled, and `c` is settled before `apply` runs, so a re-entrant settle (from
//                    `apply`, or a late callback) does nothing. A settled claim is not released by
//                    the next claim (its run is over).
//   release()        detaches and releases the latest claim (shutdown, the view closes).
//
// Pure: no timer, no signal of its own; the host passes what to call on release.

/** One run's ownership. */
export interface Claim {
  /** True while this claim is the latest and not yet settled. */
  isCurrent(): boolean;
}

export interface Owner {
  claim(release?: () => void): Claim;
  settle(claim: Claim, apply: () => void): boolean;
  release(): void;
}

/** A new Owner with no claim. */
export function createOwner(): Owner {
  let current: Claim | undefined;
  let releaseCurrent: (() => void) | undefined;
  const settled = new WeakSet<Claim>();

  const callRelease = (release: (() => void) | undefined): void => {
    if (typeof release !== 'function') return;
    try {
      release();
    } catch {
      // The released run is no longer the owner; its release failing changes nothing here.
    }
  };

  const owner: Owner = {
    claim(release) {
      const claim: Claim = Object.freeze({ isCurrent: () => current === claim && !settled.has(claim) });
      const previous = releaseCurrent;
      current = claim; // detach the previous claim first ...
      releaseCurrent = release;
      callRelease(previous); // ... then release it
      return claim;
    },
    settle(claim, apply) {
      if (current !== claim || settled.has(claim)) return false;
      settled.add(claim);
      releaseCurrent = undefined;
      apply();
      return true;
    },
    release() {
      const previous = releaseCurrent;
      current = undefined;
      releaseCurrent = undefined;
      callRelease(previous);
    },
  };
  return Object.freeze(owner);
}
