import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  QuantizerController,
  computeKeyFrameInterval,
  computeMeasuredRetryFactor,
  computeTargetVideoBytes,
  evaluateOvershootBailout,
} from '../src/core/rate-control.ts';

const MB = 1048576;

describe('computeKeyFrameInterval', () => {
  it('scales cleanly between 2s and 8s based on clip duration', () => {
    assert.equal(computeKeyFrameInterval(47), 8);
    assert.equal(computeKeyFrameInterval(24), 6);
    assert.equal(computeKeyFrameInterval(12), 3);
    assert.equal(computeKeyFrameInterval(4), 2);
  });

  it('returns fallback 5s for invalid or non-positive durations', () => {
    assert.equal(computeKeyFrameInterval(0), 5);
    assert.equal(computeKeyFrameInterval(-10), 5);
    assert.equal(computeKeyFrameInterval(Number.NaN), 5);
  });
});

describe('computeTargetVideoBytes', () => {
  it('subtracts estimated audio bytes and reserves 4% container overhead', () => {
    const targetBytes = computeTargetVideoBytes(100, 47, 98);
    const expectedAudioMb = ((98 * 1000) / 8) * 47 / MB;
    const expected = (100 - expectedAudioMb) * MB * 0.96;
    assert.ok(Math.abs(targetBytes - expected) < 1);
  });
});

describe('computeMeasuredRetryFactor', () => {
  it('computes calibrated retry factor for 148.73 MB overshoot on 100 MB target', () => {
    const audioBytes = ((98 * 1000) / 8) * 47;
    const factor = computeMeasuredRetryFactor(0.90, 100 * MB, 148.73 * MB, audioBytes);
    assert.ok(factor >= 0.56 && factor <= 0.62, `expected 0.56..0.62, got ${factor}`);
  });

  it('clamps extreme ratios to [0.25, 0.95]', () => {
    assert.equal(computeMeasuredRetryFactor(0.90, 20 * MB, 200 * MB, 0), 0.25);
    assert.equal(computeMeasuredRetryFactor(0.90, 100 * MB, 50 * MB, 0), 0.95);
  });
});

describe('evaluateOvershootBailout', () => {
  it('does not bail before 25% progress or 6 seconds', () => {
    const resEarly = evaluateOvershootBailout(4, 47, 30 * MB, 95 * MB);
    assert.equal(resEarly.shouldBail, false);

    const resBeforeQuarter = evaluateOvershootBailout(10, 47, 50 * MB, 95 * MB);
    assert.equal(resBeforeQuarter.shouldBail, false);
  });

  it('bails and computes calibrated factor past 25% when projected exceeds 1.18x', () => {
    // At 15s of 47s (~31.9%), 47.4 MB encoded -> projects ~148.5 MB vs 95 MB target
    const res = evaluateOvershootBailout(15, 47, 47.4 * MB, 95 * MB);
    assert.equal(res.shouldBail, true);
    assert.ok(res.projectedVideoBytes > 95 * MB * 1.18);
    assert.ok(res.calibratedFactor >= 0.50 && res.calibratedFactor <= 0.65);
  });

  it('allows normal encoding within 1.18x projected tolerance', () => {
    const res = evaluateOvershootBailout(15, 47, 31 * MB, 95 * MB);
    assert.equal(res.shouldBail, false);
  });
});

describe('QuantizerController', () => {
  it('raises QP when cumulative bytes exceed linear budget and respects 0.75s cooldown', () => {
    const qc = new QuantizerController('av1', 40, 40 * MB, 36);
    // At t=10s, linear budget is 10 MB; 18 MB is +80% overshoot -> step +3
    const qp1 = qc.update(10, 18 * MB);
    assert.ok(qp1 > 36, `expected QP > 36, got ${qp1}`);

    // Within 0.75s cooldown -> unchanged
    const qpCooldown = qc.update(10.5, 25 * MB);
    assert.equal(qpCooldown, qp1);

    // After 0.75s window -> steps up further
    const qp2 = qc.update(11, 25 * MB);
    assert.ok(qp2 > qp1, `expected QP > ${qp1}, got ${qp2}`);
  });

  it('lowers QP when cumulative bytes are well below linear budget and stays within codec bounds', () => {
    const qc = new QuantizerController('hevc', 40, 40 * MB, 28);
    // At t=20s, budget is 20 MB; 5 MB is -75% undershoot -> steps down
    const qp1 = qc.update(20, 5 * MB);
    assert.ok(qp1 < 28, `expected QP < 28, got ${qp1}`);

    const qcMin = new QuantizerController('hevc', 40, 40 * MB, 10);
    assert.equal(qcMin.update(20, 1 * MB), 10);

    const qcMax = new QuantizerController('av1', 40, 40 * MB, 63);
    assert.equal(qcMax.update(20, 100 * MB), 63);
  });
});
