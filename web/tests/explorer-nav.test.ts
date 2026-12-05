import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeNextTabIndex,
  resolveHashRoute,
  resolveSectionTarget,
} from '../src/explorer/navigation.ts';

describe('explorer navigation routing', () => {
  it('routes top-level tabs and defaults unknown targets to sec-architecture', () => {
    assert.deepEqual(resolveSectionTarget('sec-compress'), { topTab: 'sec-compress' });
    assert.deepEqual(resolveSectionTarget('sec-architecture'), {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
    });
    assert.deepEqual(resolveSectionTarget('sec-tools'), { topTab: 'sec-tools' });
    assert.deepEqual(resolveSectionTarget('unknown-id'), {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
    });
  });

  it('maps legacy section IDs and nested anchors to Architecture sub-tabs or BPP & Hardware', () => {
    assert.deepEqual(resolveSectionTarget('sec-pipeline'), {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
    });
    assert.deepEqual(resolveSectionTarget('sec-engine'), {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
      scrollTargetId: 'sec-engine',
    });
    assert.deepEqual(resolveSectionTarget('sec-engine-paths'), {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
      scrollTargetId: 'sec-engine-paths',
    });
    assert.deepEqual(resolveSectionTarget('sec-dataflow'), {
      topTab: 'sec-architecture',
      archSubTab: 'dataflow',
    });
    assert.deepEqual(resolveSectionTarget('sec-comparison-matrix'), {
      topTab: 'sec-architecture',
      archSubTab: 'dataflow',
      scrollTargetId: 'sec-comparison-matrix',
    });
    assert.deepEqual(resolveSectionTarget('sec-color'), {
      topTab: 'sec-architecture',
      archSubTab: 'color',
    });
    assert.deepEqual(resolveSectionTarget('sec-color-benchmarks'), {
      topTab: 'sec-architecture',
      archSubTab: 'color',
      scrollTargetId: 'sec-color-benchmarks',
    });
    assert.deepEqual(resolveSectionTarget('sec-calc'), {
      topTab: 'sec-tools',
      scrollTargetId: 'sec-calc',
    });
    assert.deepEqual(resolveSectionTarget('sec-hw'), {
      topTab: 'sec-tools',
      scrollTargetId: 'sec-hw',
    });
  });

  it('computes roving tab focus indices for ArrowLeft, ArrowRight, Home, and End', () => {
    assert.equal(computeNextTabIndex(0, 'ArrowRight', 3), 1);
    assert.equal(computeNextTabIndex(2, 'ArrowRight', 3), 0);
    assert.equal(computeNextTabIndex(0, 'ArrowLeft', 3), 2);
    assert.equal(computeNextTabIndex(2, 'Home', 3), 0);
    assert.equal(computeNextTabIndex(0, 'End', 3), 2);
    assert.equal(computeNextTabIndex(1, 'Enter', 3), 1);
    assert.equal(computeNextTabIndex(0, 'ArrowRight', 0), 0);
  });

  it('routes hash links inside enclosing sections without overriding non-route targets like main-content', () => {
    assert.equal(resolveHashRoute('main-content'), null);
    assert.equal(resolveHashRoute('nonexistent-id'), null);
    assert.deepEqual(resolveHashRoute('sec-color'), {
      topTab: 'sec-architecture',
      archSubTab: 'color',
    });
    assert.deepEqual(resolveHashRoute('vc-dropzone', 'sec-compress'), {
      topTab: 'sec-compress',
      scrollTargetId: 'vc-dropzone',
    });
    assert.deepEqual(resolveHashRoute('calc-heading', 'sec-tools'), {
      topTab: 'sec-tools',
      scrollTargetId: 'calc-heading',
    });
    assert.deepEqual(
      resolveHashRoute('sec-comparison-matrix', 'sec-architecture', 'dataflow'),
      {
        topTab: 'sec-architecture',
        archSubTab: 'dataflow',
        scrollTargetId: 'sec-comparison-matrix',
      },
    );
  });
});
