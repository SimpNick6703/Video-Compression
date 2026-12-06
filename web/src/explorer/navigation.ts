export type TopTabId =
  | 'sec-architecture'
  | 'sec-pipeline'
  | 'sec-dataflow'
  | 'sec-color'
  | 'sec-compress'
  | 'sec-calc'
  | 'sec-hw';

export interface ResolvedRouteTarget {
  topTab: TopTabId;
  scrollTargetId?: string;
}

const TOP_TAB_IDS = new Set<TopTabId>([
  'sec-architecture',
  'sec-pipeline',
  'sec-dataflow',
  'sec-color',
  'sec-compress',
  'sec-calc',
  'sec-hw',
]);

const DIRECT_SECTION_ROUTES: Record<string, ResolvedRouteTarget> = {
  'sec-architecture': { topTab: 'sec-architecture' },
  'sec-pipeline': { topTab: 'sec-pipeline' },
  'sec-dataflow': { topTab: 'sec-dataflow' },
  'sec-color': { topTab: 'sec-color' },
  'sec-compress': { topTab: 'sec-compress' },
  'sec-calc': { topTab: 'sec-calc' },
  'sec-hw': { topTab: 'sec-hw' },
  'sec-tools': { topTab: 'sec-calc' },
  'sec-engine': { topTab: 'sec-pipeline', scrollTargetId: 'sec-engine' },
};

const DATAFLOW_ANCHORS = new Set<string>([
  'sec-assumptions',
  'sec-topology-rack',
  'sec-physical-schematics',
  'sec-comparison-matrix',
  'sec-smart-split',
  'sec-df-references',
]);

/**
 * Resolve a top-level tab ID, legacy section ID, or nested anchor ID into the target
 * top tab and optional scroll target element ID.
 *
 * @example
 * resolveSectionTarget('sec-comparison-matrix');
 * // { topTab: 'sec-dataflow', scrollTargetId: 'sec-comparison-matrix' }
 */
export function resolveSectionTarget(rawId: string): ResolvedRouteTarget {
  const id = rawId.trim();
  const direct = DIRECT_SECTION_ROUTES[id];
  if (direct) return { ...direct };

  if (id.startsWith('sec-engine-')) {
    return {
      topTab: 'sec-pipeline',
      scrollTargetId: id,
    };
  }

  if (DATAFLOW_ANCHORS.has(id) || id.startsWith('sec-df-')) {
    return {
      topTab: 'sec-dataflow',
      scrollTargetId: id,
    };
  }

  if (id.startsWith('sec-color-')) {
    return {
      topTab: 'sec-color',
      scrollTargetId: id,
    };
  }

  return { topTab: 'sec-architecture' };
}

function isTopTabId(id: string | undefined): id is TopTabId {
  return id !== undefined && TOP_TAB_IDS.has(id as TopTabId);
}

/**
 * Resolve a URL hash target using its enclosing section when present, avoiding
 * hijacking non-route targets such as skip links (`#main-content`) or nonexistent IDs.
 *
 * @example
 * resolveHashRoute('vc-dropzone', 'sec-compress'); // { topTab: 'sec-compress', scrollTargetId: 'vc-dropzone' }
 */
export function resolveHashRoute(
  rawHashId: string,
  enclosingSectionId?: string,
): ResolvedRouteTarget | null {
  const id = rawHashId.trim();
  if (!id || id === 'main-content') return null;

  if (isTopTabId(enclosingSectionId)) {
    return id === enclosingSectionId
      ? { topTab: enclosingSectionId }
      : { topTab: enclosingSectionId, scrollTargetId: id };
  }

  const isKnownVirtual =
    Boolean(DIRECT_SECTION_ROUTES[id]) ||
    DATAFLOW_ANCHORS.has(id) ||
    id.startsWith('sec-engine-') ||
    id.startsWith('sec-df-') ||
    id.startsWith('sec-color-');
  return isKnownVirtual ? resolveSectionTarget(id) : null;
}

/**
 * Compute the next roving focus index within a horizontal tablist for arrow, Home, and End keys.
 *
 * @example
 * computeNextTabIndex(0, 'ArrowLeft', 3); // 2
 */
export function computeNextTabIndex(currentIndex: number, key: string, count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const safeCurrent = Math.max(0, Math.min(count - 1, Math.trunc(currentIndex)));
  switch (key) {
    case 'ArrowRight':
      return (safeCurrent + 1) % count;
    case 'ArrowLeft':
      return (safeCurrent - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return safeCurrent;
  }
}
