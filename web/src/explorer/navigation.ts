export type TopTabId = 'sec-compress' | 'sec-architecture' | 'sec-tools';

export type ArchSubTabId = 'pipeline-engine' | 'dataflow' | 'color';

export interface ResolvedRouteTarget {
  topTab: TopTabId;
  archSubTab?: ArchSubTabId;
  scrollTargetId?: string;
}

const DIRECT_SECTION_ROUTES: Record<string, ResolvedRouteTarget> = {
  'sec-compress': { topTab: 'sec-compress' },
  'sec-architecture': { topTab: 'sec-architecture', archSubTab: 'pipeline-engine' },
  'sec-tools': { topTab: 'sec-tools' },
  'sec-pipeline': { topTab: 'sec-architecture', archSubTab: 'pipeline-engine' },
  'sec-engine': {
    topTab: 'sec-architecture',
    archSubTab: 'pipeline-engine',
    scrollTargetId: 'sec-engine',
  },
  'sec-dataflow': { topTab: 'sec-architecture', archSubTab: 'dataflow' },
  'sec-color': { topTab: 'sec-architecture', archSubTab: 'color' },
  'sec-calc': { topTab: 'sec-tools', scrollTargetId: 'sec-calc' },
  'sec-hw': { topTab: 'sec-tools', scrollTargetId: 'sec-hw' },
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
 * top tab, optional Architecture sub-tab, and optional scroll target element ID.
 *
 * @example
 * resolveSectionTarget('sec-comparison-matrix');
 * // { topTab: 'sec-architecture', archSubTab: 'dataflow', scrollTargetId: 'sec-comparison-matrix' }
 */
export function resolveSectionTarget(rawId: string): ResolvedRouteTarget {
  const id = rawId.trim();
  const direct = DIRECT_SECTION_ROUTES[id];
  if (direct) return { ...direct };

  if (id.startsWith('sec-engine-')) {
    return {
      topTab: 'sec-architecture',
      archSubTab: 'pipeline-engine',
      scrollTargetId: id,
    };
  }

  if (DATAFLOW_ANCHORS.has(id) || id.startsWith('sec-df-')) {
    return {
      topTab: 'sec-architecture',
      archSubTab: 'dataflow',
      scrollTargetId: id,
    };
  }

  if (id.startsWith('sec-color-')) {
    return {
      topTab: 'sec-architecture',
      archSubTab: 'color',
      scrollTargetId: id,
    };
  }

  return {
    topTab: 'sec-architecture',
    archSubTab: 'pipeline-engine',
  };
}

function isTopTabId(id: string | undefined): id is TopTabId {
  return id === 'sec-compress' || id === 'sec-architecture' || id === 'sec-tools';
}

function isArchSubTabId(id: string | undefined): id is ArchSubTabId {
  return id === 'pipeline-engine' || id === 'dataflow' || id === 'color';
}

/**
 * Resolve a URL hash target using its enclosing section/sub-panel when present, avoiding
 * hijacking non-route targets such as skip links (`#main-content`) or nonexistent IDs.
 *
 * @example
 * resolveHashRoute('vc-dropzone', 'sec-compress'); // { topTab: 'sec-compress', scrollTargetId: 'vc-dropzone' }
 */
export function resolveHashRoute(
  rawHashId: string,
  enclosingSectionId?: string,
  enclosingArchPanel?: string,
): ResolvedRouteTarget | null {
  const id = rawHashId.trim();
  if (!id || id === 'main-content') return null;

  if (isTopTabId(enclosingSectionId)) {
    const resolved: ResolvedRouteTarget = { topTab: enclosingSectionId };
    if (enclosingSectionId === 'sec-architecture') {
      resolved.archSubTab = isArchSubTabId(enclosingArchPanel)
        ? enclosingArchPanel
        : 'pipeline-engine';
    }
    if (id !== enclosingSectionId) {
      resolved.scrollTargetId = id;
    }
    return resolved;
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
