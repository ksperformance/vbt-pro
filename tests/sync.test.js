import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const h = await import('../app/js/history.js');

const set = (n) => ({ number: 1, exercise: 'Przysiad', load: 60, reps: [{ meanVelocity: 0.7, peakVelocity: 1, rom: 50, duration: 0.7, timeToPeak: 0.3 }], n });
test.beforeEach(() => store.clear());

test('local changes are reported and workouts get a timestamp', () => {
  let calls = 0;
  h.onDataChange(() => calls++);
  const w = h.saveWorkout({ athleteId: null, sets: [set(1)] });
  assert.ok(w.updatedAt > 0);
  h.updateWorkout(w.id, { comment: 'x' });
  h.deleteWorkout(w.id);
  assert.ok(calls >= 3);
  assert.deepEqual(h.loadDeleted().map((d) => d.id), [w.id]);
});

test('remote items are added, and the newer version wins', () => {
  const local = h.saveWorkout({ athleteId: null, sets: [set(1)] });
  const newer = { ...local, comment: 'z telefonu', updatedAt: local.updatedAt + 1000 };
  const other = { id: 'zdalny', date: '2026-01-01T10:00:00.000Z', athleteId: 'a1', sets: [set(2)], updatedAt: 5 };
  const changed = h.mergeRemote({ athletes: [{ id: 'a1', name: 'Ola', updatedAt: 1 }], workouts: [newer, other] });
  assert.equal(changed, true);
  assert.equal(h.getWorkout(local.id).comment, 'z telefonu');
  assert.ok(h.getWorkout('zdalny'));
  assert.equal(h.athleteName('a1'), 'Ola');
  // older remote copy does not overwrite
  h.mergeRemote({ workouts: [{ ...local, comment: 'stare', updatedAt: 1 }] });
  assert.equal(h.getWorkout(local.id).comment, 'z telefonu');
});

test('deletions travel both ways and deleted items do not come back', () => {
  const w = h.saveWorkout({ athleteId: null, sets: [set(1)] });
  h.mergeRemote({ deleted: [{ kind: 'workout', id: w.id, at: Date.now() }] });
  assert.equal(h.getWorkout(w.id), null);
  h.mergeRemote({ workouts: [w] }); // stale copy from another device
  assert.equal(h.getWorkout(w.id), null);

  const a = h.addAthlete('Basia');
  h.deleteAthlete(a.id);
  h.mergeRemote({ athletes: [a] });
  assert.equal(h.athleteName(a.id), null);
});

test('merging the same data twice changes nothing', () => {
  const w = h.saveWorkout({ athleteId: null, sets: [set(1)] });
  assert.equal(h.mergeRemote({ workouts: [w] }), false);
});
