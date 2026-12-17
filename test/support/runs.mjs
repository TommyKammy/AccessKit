// The seed and the number of runs of every property test (CI-02): AK_SEED and AK_RUNS, as CI sets
// them (PR: 2,000 runs; Nightly: 20,000). Not product code.
//
// Each property keeps the runs it was calibrated with, at the default AK_RUNS: `params(300)` is 300
// runs at AK_RUNS=2000 and 3,000 runs at AK_RUNS=20000. The seed is the same for every property, so a
// run (and a fault-injection stage) gives the same result each time; fast-check prints the seed and
// the path of a failure, and AK_SEED reproduces it.

export const DEFAULT_SEED = 20261203;
export const DEFAULT_RUNS = 2000;

/** An integer from the environment, or the default; anything else stops the tests rather than running them unseeded. */
function intOf(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?[0-9]{1,10}$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return Number(raw);
}

export const SEED = intOf('AK_SEED', DEFAULT_SEED, -2147483648, 2147483647);
export const RUNS = intOf('AK_RUNS', DEFAULT_RUNS, 1, 1000000);

/** `base` runs at the default AK_RUNS, scaled by AK_RUNS / 2000; at least 1. */
export function runsOf(base) {
  if (!Number.isInteger(base) || base < 1) throw new TypeError('base must be a positive integer');
  return Math.max(1, Math.round((base * RUNS) / DEFAULT_RUNS));
}

/** The fast-check parameters of a property calibrated at `base` runs. */
export function params(base) {
  return { seed: SEED, numRuns: runsOf(base) };
}
