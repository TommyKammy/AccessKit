// E1-02: createOwner (acceptance E04; S23). Only the latest run applies its result, once; the
// previous run is detached before it is released; re-entrant claims and settles keep that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOwner } from '@accesskit-js/enforcement';

test('E04: a new claim detaches the previous one first, then releases it', () => {
  const owner = createOwner();
  assert.ok(Object.isFrozen(owner));
  const log = [];
  const first = owner.claim(() => {
    // By the time the first run is released, it is no longer the owner: it cannot apply anything,
    // even from inside its own release (an abort listener, say).
    log.push(['release first', first.isCurrent(), owner.settle(first, () => assert.fail('applied while released'))]);
  });
  assert.ok(Object.isFrozen(first));
  assert.equal(first.isCurrent(), true);
  const second = owner.claim(() => log.push(['release second']));
  assert.deepEqual(log, [['release first', false, false]]);
  assert.equal(second.isCurrent(), true);
  // The released run's late result is not applied; the latest one's is, once.
  let state = 'empty';
  assert.equal(owner.settle(first, () => { state = 'first'; }), false);
  assert.equal(owner.settle(second, () => { state = 'second'; }), true);
  assert.equal(owner.settle(second, () => { state = 'again'; }), false);
  assert.equal(state, 'second');
  assert.equal(second.isCurrent(), false);
  // A settled run is over: the next claim does not release it.
  owner.claim();
  assert.deepEqual(log, [['release first', false, false]]);
});

test('E04: re-entrance: a settle from inside apply, and a claim from inside a release', () => {
  const owner = createOwner();
  const c = owner.claim();
  let inner;
  assert.equal(owner.settle(c, () => { inner = owner.settle(c, () => assert.fail('applied twice')); }), true);
  assert.equal(inner, false);

  // The release of the first claim starts a third run: the third is the owner, and the second,
  // detached by it, is released in turn.
  const log = [];
  let third;
  const first = owner.claim(() => { log.push('release first'); third = owner.claim(() => log.push('release third')); });
  const second = owner.claim(() => log.push('release second'));
  assert.deepEqual(log, ['release first', 'release second']);
  assert.equal(first.isCurrent(), false);
  assert.equal(second.isCurrent(), false);
  assert.equal(third.isCurrent(), true);
  assert.equal(owner.settle(second, () => assert.fail('a superseded run applied')), false);
  assert.equal(owner.settle(third, () => {}), true);
});

test('E04: release() detaches and releases the latest run; a release that throws or is no function changes nothing', () => {
  const owner = createOwner();
  let released = 0;
  const c = owner.claim(() => { released++; throw new Error('listener failed'); });
  owner.release();
  assert.equal(released, 1);
  assert.equal(c.isCurrent(), false);
  assert.equal(owner.settle(c, () => assert.fail('applied after release')), false);
  owner.release(); // nothing to release
  assert.equal(released, 1);
  for (const notAFunction of [1, 'x', {}, null]) {
    const d = owner.claim(notAFunction);
    owner.claim();
    assert.equal(d.isCurrent(), false);
  }
  // apply's own error is the host's: it propagates, and the claim stays settled.
  const e = owner.claim();
  assert.throws(() => owner.settle(e, () => { throw new Error('apply'); }), /apply/);
  assert.equal(owner.settle(e, () => {}), false);
  // A claim from another owner is never current here.
  assert.equal(createOwner().settle(owner.claim(), () => {}), false);
});
