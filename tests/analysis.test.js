import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePacket, hexToDataView } from '../app/js/protocol.js';
import { RepDetector, Session, setSummary, velocityLoss } from '../app/js/analysis.js';

const recording = JSON.parse(readFileSync(new URL('../app/demo/recording.json', import.meta.url), 'utf8'));
const samples = recording.packets.flatMap((hex) => parsePacket(hexToDataView(hex)).samples);

function detect(stream) {
  const phases = [];
  const detector = new RepDetector((phase) => phases.push(phase));
  stream.forEach((s) => detector.push(s));
  return phases;
}

// Cable retracting into the sensor instead of being pulled out.
const mirrored = samples.map(([p, v]) => [-p, -v]);

function reps(stream, direction) {
  const session = new Session({ direction });
  detect(stream).forEach((phase) => session.addPhase(phase));
  session.closeSet();
  return session.sets.flatMap((s) => s.reps);
}

test('parses battery reply', () => {
  assert.deepEqual(parsePacket(hexToDataView('21007b01')), { type: 'battery', volts: 3.79 });
});

test('parses data packet into 20 [position, velocity] samples', () => {
  const packet = parsePacket(hexToDataView(recording.packets[3]));
  assert.equal(packet.type, 'samples');
  assert.equal(packet.samples.length, 20);
  assert.deepEqual(packet.samples[0], [57, 637]);
});

test('reference recording: 100 Hz stream, 14 phases each way', () => {
  assert.equal(samples.length, 122 * 20);
  const phases = detect(samples);
  assert.equal(phases.filter((p) => p.direction === 1).length, 14);
  assert.equal(phases.filter((p) => p.direction === -1).length, 14);
  for (const phase of phases) {
    assert.ok(phase.rom > 0);
    assert.ok(phase.peakVelocity >= phase.meanVelocity);
    assert.ok(phase.timeToPeak <= phase.duration);
  }
});

test('cable pulled out: concentric reps measured from rest to top', () => {
  const out = reps(samples, 'out');
  assert.equal(out.length, 14);
  // First rep travels from rest (~0 mm) to the top (~315 mm).
  assert.ok(Math.abs(out[0].rom - 32.3) < 0.5, `rom ${out[0].rom}`);
});

test('cable retracting: mirrored recording gives identical reps', () => {
  const inward = reps(mirrored, 'in');
  assert.deepEqual(inward.map((r) => r.meanVelocity), reps(samples, 'out').map((r) => r.meanVelocity));
  assert.ok(inward.every((r) => r.direction === -1 && r.rom > 0));
});

test('auto picks the clearly faster direction, either way round', () => {
  // Fast concentric (0.8 m/s), slow controlled eccentric (0.3 m/s), starting with the eccentric like a squat.
  const phase = (direction, meanVelocity, startTime) => ({ direction, meanVelocity, peakVelocity: meanVelocity * 1.5, rom: 40, duration: 0.5, timeToPeak: 0.2, startTime });
  for (const concentric of [1, -1]) {
    const session = new Session({ direction: 'auto' });
    const accepted = [];
    for (let i = 0; i < 4; i++) {
      accepted.push(...session.addPhase(phase(-concentric, 0.3, i * 2)));
      accepted.push(...session.addPhase(phase(concentric, 0.8 - i * 0.05, i * 2 + 1)));
    }
    assert.equal(accepted.length, 4);
    assert.ok(accepted.every(({ rep }) => rep.direction === concentric));
    // The first rep is shown as soon as both directions have been seen.
    assert.equal(session.sets[0].reps.length, 4);
  }
});

test('auto waits on ambiguous reps and still settles on the faster average', () => {
  const session = new Session({ direction: 'auto' });
  detect(samples).forEach((phase) => session.addPhase(phase));
  session.closeSet();
  const all = session.sets.flatMap((s) => s.reps);
  assert.ok(all.every((r) => r.direction === 1), 'pulling out is faster on the reference recording');
});

test('ignores stillness and tiny movements', () => {
  const still = Array.from({ length: 500 }, () => [-8, 0]);
  const wobble = Array.from({ length: 500 }, (_, i) => [i % 20 < 10 ? 0 : 20, i % 20 < 10 ? 200 : -200]);
  assert.equal(detect(still).length, 0);
  assert.equal(detect(wobble).length, 0);
});

test('session splits sets on long pauses and on demand', () => {
  const session = new Session({ setGapSeconds: 30 });
  const rep = (startTime, meanVelocity) => ({ direction: 1, startTime, duration: 0.5, meanVelocity, peakVelocity: meanVelocity * 1.6 });
  session.addPhase(rep(0, 0.9));
  session.addPhase(rep(3, 0.8));
  session.addPhase(rep(40, 0.85));
  session.newSet();
  session.addPhase(rep(42, 0.7));
  session.addPhase({ ...rep(43, 0.9), direction: -1 }); // eccentric: not a rep
  assert.deepEqual(session.sets.map((s) => s.reps.length), [2, 1, 1]);
  assert.ok(Math.abs(setSummary(session.sets[0]).velocityLoss - (0.9 - 0.8) / 0.9) < 1e-9);
});

test('velocity loss is zero without a reference', () => {
  assert.equal(velocityLoss(0, 0.5), 0);
});

import { repMetrics as rm2, Session as S2 } from '../app/js/analysis.js';

test('braking: time, distance and deceleration after peak velocity', () => {
  // accelerate to 1 m/s over 0.5 s, then brake to 0 over 0.25 s (100 Hz)
  const samples = [];
  let pos = 0;
  for (let i = 0; i < 75; i++) {
    const v = i < 50 ? (i + 1) * 20 : (75 - i - 1) * 40; // mm/s
    pos += v / 100;
    samples.push([pos, v]);
  }
  const r = rm2(samples, 0);
  assert.ok(Math.abs(r.brakingTime - 0.25) < 0.011, r.brakingTime);
  assert.ok(Math.abs(r.brakingDecel - 4) < 0.2, r.brakingDecel);
  assert.ok(r.peakBrakingDecel >= 3.9 && r.peakBrakingDecel < 4.5, r.peakBrakingDecel);
  assert.ok(r.brakingDistance > 10 && r.brakingDistance < 14, r.brakingDistance);
});

test('eccentric data is attached to the rep; eccentric mode counts the lowering', () => {
  const phase = (dir, t, v) => ({ direction: dir, startTime: t, duration: 1, meanVelocity: v, peakVelocity: v + 0.2, rom: 50, brakingTime: 0.3, brakingDistance: 6, brakingDecel: 2, peakBrakingDecel: 3 });
  const con = new S2({ direction: 'out' });
  con.addPhase(phase(-1, 0, 0.3));
  const [{ rep }] = con.addPhase(phase(1, 1.2, 0.7));
  assert.equal(rep.eccentric.meanVelocity, 0.3);
  assert.equal(rep.eccentric.brakingDecel, 2);

  const ecc = new S2({ direction: 'out', eccentric: true });
  assert.equal(ecc.addPhase(phase(1, 0, 0.7)).length, 0);
  const [{ rep: e }] = ecc.addPhase(phase(-1, 1.2, 0.3));
  assert.equal(e.phase, 'ecc');
  assert.equal(e.meanVelocity, 0.3);
});

test('deceleration mode measures the fast downward phase', () => {
  const phase = (dir, t, v) => ({ direction: dir, startTime: t, duration: 0.5, meanVelocity: v, peakVelocity: v + 0.5, rom: 40 });
  const fixed = new S2({ direction: 'out', measure: 'decel' });
  assert.equal(fixed.addPhase(phase(1, 0, 0.4)).length, 0);
  assert.equal(fixed.addPhase(phase(-1, 1, 1.5))[0].rep.phase, 'ecc');
  const auto = new S2({ direction: 'auto', measure: 'decel' });
  auto.addPhase(phase(-1, 0, 1.6));
  const got = auto.addPhase(phase(1, 1, 0.4));
  assert.deepEqual(got.map((a) => a.rep.direction), [-1]);
});
