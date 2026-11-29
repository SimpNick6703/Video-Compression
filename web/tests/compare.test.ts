import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampSplitPercent,
  computeCompareAspect,
  formatClockTime,
  formatSplitLabel,
  isOutsideDialogRect,
} from '../src/ui/compare.ts';

describe('compare modal helpers', () => {
  it('clamps split percentages cleanly within [0, 100]', () => {
    assert.equal(clampSplitPercent(-10), 0);
    assert.equal(clampSplitPercent(120), 100);
    assert.equal(clampSplitPercent(37.5), 37.5);
    assert.equal(clampSplitPercent(Number.NaN), 50);
  });

  it('computes safe aspect-ratio CSS and numeric bounds for landscape and portrait videos', () => {
    const landscape = computeCompareAspect(3840, 2160);
    assert.equal(landscape.aspectCss, '3840 / 2160');
    assert.ok(Math.abs(landscape.ratio - 1.7778) < 0.001);

    const portrait = computeCompareAspect(1080, 1920);
    assert.equal(portrait.aspectCss, '1080 / 1920');
    assert.ok(Math.abs(portrait.ratio - 0.5625) < 0.001);

    const invalid = computeCompareAspect(0, 0);
    assert.equal(invalid.aspectCss, '16 / 9');
  });

  it('detects pointer coordinates outside dialog bounds for light-dismiss fallback', () => {
    const rect = { left: 100, right: 500, top: 80, bottom: 420 };
    assert.equal(isOutsideDialogRect(300, 200, rect), false);
    assert.equal(isOutsideDialogRect(99, 200, rect), true);
    assert.equal(isOutsideDialogRect(501, 200, rect), true);
    assert.equal(isOutsideDialogRect(300, 79, rect), true);
    assert.equal(isOutsideDialogRect(300, 421, rect), true);
  });

  it('formats accessible split labels and clock timestamps', () => {
    assert.equal(formatSplitLabel(64.6), '65% Original / 35% Compressed');
    assert.equal(formatClockTime(0), '0:00.0');
    assert.equal(formatClockTime(47.34), '0:47.3');
    assert.equal(formatClockTime(125.9), '2:05.9');
  });
});
