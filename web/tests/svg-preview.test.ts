import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SVG_MAX_ZOOM,
  SVG_MIN_ZOOM,
  clampSvgPan,
  clampSvgZoom,
  computeFitBox,
  normalizeWheelDeltaY,
  zoomSvgAtPoint,
} from '../src/ui/svgPreview.ts';

describe('svg preview zoom and pan helpers', () => {
  it('clamps zoom scales safely within bounds', () => {
    assert.equal(clampSvgZoom(0.1), SVG_MIN_ZOOM);
    assert.equal(clampSvgZoom(20), SVG_MAX_ZOOM);
    assert.equal(clampSvgZoom(2.5), 2.5);
    assert.equal(clampSvgZoom(Number.NaN), 1);
  });

  it('normalizes wheel deltas across pixel, line, and page modes', () => {
    assert.equal(normalizeWheelDeltaY(-100, 0, 600), -100);
    assert.equal(normalizeWheelDeltaY(3, 1, 600), 48);
    assert.equal(normalizeWheelDeltaY(1, 2, 600), 240);
    assert.equal(normalizeWheelDeltaY(Number.NaN, 0, 600), 0);
  });

  it('fits wide and tall SVG aspect ratios inside padded stage bounds', () => {
    const wide = computeFitBox(2000, 1000, 1048, 648, 24);
    assert.equal(wide.width, 1000);
    assert.equal(wide.height, 500);

    const tall = computeFitBox(500, 2000, 1048, 648, 24);
    assert.equal(tall.height, 600);
    assert.equal(tall.width, 150);
  });

  it('keeps hovered SVG coordinate anchored under cursor when zooming', () => {
    const fitSize = { width: 800, height: 400 };
    const stageSize = { width: 1000, height: 500 };
    const initial = { scale: 1, tx: 100, ty: 50 };

    const zoomed = zoomSvgAtPoint(initial, 2, 300, 150, fitSize, stageSize);
    assert.equal(zoomed.scale, 2);
    // Point at (300, 150) corresponds to SVG coord (200, 100) at 1x -> (200*2, 100*2) = (400, 200) -> tx = 300 - 400 = -100
    assert.equal(zoomed.tx, -100);
    assert.equal(zoomed.ty, -50);
  });

  it('clamps pan offsets so the diagram cannot escape the viewport', () => {
    const clamped = clampSvgPan(-5000, 5000, 800, 400, 900, 500);
    assert.equal(clamped.tx, 96 - 800);
    assert.equal(clamped.ty, 500 - 96);
  });
});
