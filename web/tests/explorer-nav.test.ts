import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeNextTabIndex,
  resolveHashRoute,
  resolveSectionTarget,
} from '../src/explorer/navigation.ts';

describe('explorer navigation routing', () => {
  it('routes all 7 top-level tabs and defaults unknown targets to sec-architecture', () => {
    assert.deepEqual(resolveSectionTarget('sec-architecture'), { topTab: 'sec-architecture' });
    assert.deepEqual(resolveSectionTarget('sec-pipeline'), { topTab: 'sec-pipeline' });
    assert.deepEqual(resolveSectionTarget('sec-dataflow'), { topTab: 'sec-dataflow' });
    assert.deepEqual(resolveSectionTarget('sec-color'), { topTab: 'sec-color' });
    assert.deepEqual(resolveSectionTarget('sec-compress'), { topTab: 'sec-compress' });
    assert.deepEqual(resolveSectionTarget('sec-calc'), { topTab: 'sec-calc' });
    assert.deepEqual(resolveSectionTarget('sec-hw'), { topTab: 'sec-hw' });
    assert.deepEqual(resolveSectionTarget('unknown-id'), { topTab: 'sec-architecture' });
  });

  it('maps legacy aliases and nested anchors to their corresponding top-level tab', () => {
    assert.deepEqual(resolveSectionTarget('sec-engine'), {
      topTab: 'sec-pipeline',
      scrollTargetId: 'sec-engine',
    });
    assert.deepEqual(resolveSectionTarget('sec-engine-paths'), {
      topTab: 'sec-pipeline',
      scrollTargetId: 'sec-engine-paths',
    });
    assert.deepEqual(resolveSectionTarget('sec-engine-overview'), {
      topTab: 'sec-pipeline',
      scrollTargetId: 'sec-engine-overview',
    });
    assert.deepEqual(resolveSectionTarget('sec-engine-tables'), {
      topTab: 'sec-pipeline',
      scrollTargetId: 'sec-engine-tables',
    });
    assert.deepEqual(resolveSectionTarget('sec-color-overview'), {
      topTab: 'sec-color',
      scrollTargetId: 'sec-color-overview',
    });
    assert.deepEqual(resolveSectionTarget('sec-comparison-matrix'), {
      topTab: 'sec-dataflow',
      scrollTargetId: 'sec-comparison-matrix',
    });
    assert.deepEqual(resolveSectionTarget('sec-color-benchmarks'), {
      topTab: 'sec-color',
      scrollTargetId: 'sec-color-benchmarks',
    });
    assert.deepEqual(resolveSectionTarget('sec-tools'), { topTab: 'sec-calc' });
  });

  it('computes roving tab focus indices for ArrowLeft, ArrowRight, Home, and End', () => {
    assert.equal(computeNextTabIndex(0, 'ArrowRight', 7), 1);
    assert.equal(computeNextTabIndex(6, 'ArrowRight', 7), 0);
    assert.equal(computeNextTabIndex(0, 'ArrowLeft', 7), 6);
    assert.equal(computeNextTabIndex(4, 'Home', 7), 0);
    assert.equal(computeNextTabIndex(0, 'End', 7), 6);
    assert.equal(computeNextTabIndex(1, 'Enter', 7), 1);
    assert.equal(computeNextTabIndex(0, 'ArrowRight', 0), 0);
  });

  it('routes hash links inside enclosing sections without overriding non-route targets like main-content', () => {
    assert.equal(resolveHashRoute('main-content'), null);
    assert.equal(resolveHashRoute('nonexistent-id'), null);
    assert.deepEqual(resolveHashRoute('sec-color'), { topTab: 'sec-color' });
    assert.deepEqual(resolveHashRoute('vc-dropzone', 'sec-compress'), {
      topTab: 'sec-compress',
      scrollTargetId: 'vc-dropzone',
    });
    assert.deepEqual(resolveHashRoute('calc-heading', 'sec-calc'), {
      topTab: 'sec-calc',
      scrollTargetId: 'calc-heading',
    });
    assert.deepEqual(resolveHashRoute('sec-comparison-matrix', 'sec-dataflow'), {
      topTab: 'sec-dataflow',
      scrollTargetId: 'sec-comparison-matrix',
    });
  });
});
