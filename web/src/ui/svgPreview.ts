import { isOutsideDialogRect } from './compare.ts';

export const SVG_MIN_ZOOM = 0.5;
export const SVG_MAX_ZOOM = 8;

const SVG_STAGE_PADDING = 24;
const ZOOM_STEP_FACTOR = 1.25;
const WHEEL_ZOOM_SENSITIVITY = 0.0018;
const PINCH_ZOOM_SENSITIVITY = 0.005;
const KEYBOARD_PAN_STEP = 48;

export interface SvgViewportSize {
  width: number;
  height: number;
}

export interface SvgPanState {
  scale: number;
  tx: number;
  ty: number;
}

export interface SvgPreviewController {
  open: (src: string, title: string) => void;
  close: () => void;
}

/**
 * Clamp diagram zoom multiplier within safe interactive bounds (`[0.5, 8]`).
 *
 * @example
 * clampSvgZoom(12); // 8
 */
export function clampSvgZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(SVG_MAX_ZOOM, Math.max(SVG_MIN_ZOOM, scale));
}

/**
 * Normalize mouse-wheel or trackpad `deltaY` across pixel/line/page delta modes.
 *
 * @example
 * normalizeWheelDeltaY(-3, 1, 600); // -48
 */
export function normalizeWheelDeltaY(
  deltaY: number,
  deltaMode: number,
  pageHeight: number,
): number {
  if (!Number.isFinite(deltaY)) return 0;
  let pixels = deltaY;
  if (deltaMode === 1) {
    pixels *= 16;
  } else if (deltaMode === 2) {
    pixels *= Math.max(100, pageHeight);
  }
  return Math.min(240, Math.max(-240, pixels));
}

/**
 * Compute fitted display dimensions preserving SVG aspect ratio inside padded stage bounds.
 *
 * @example
 * computeFitBox(2000, 1000, 1048, 648, 24); // { width: 1000, height: 500 }
 */
export function computeFitBox(
  naturalWidth: number,
  naturalHeight: number,
  stageWidth: number,
  stageHeight: number,
  padding = SVG_STAGE_PADDING,
): SvgViewportSize {
  const safeNatW = Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : 16;
  const safeNatH = Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : 9;
  const availW = Math.max(1, (Number.isFinite(stageWidth) ? stageWidth : 1) - padding * 2);
  const availH = Math.max(1, (Number.isFinite(stageHeight) ? stageHeight : 1) - padding * 2);
  const aspect = safeNatW / safeNatH;

  let width = availW;
  let height = width / aspect;
  if (height > availH) {
    height = availH;
    width = height * aspect;
  }
  return { width, height };
}

/**
 * Clamp pan translation so at least a usable portion of the SVG remains inside the stage.
 *
 * @example
 * clampSvgPan(-5000, 5000, 800, 400, 900, 500);
 */
export function clampSvgPan(
  tx: number,
  ty: number,
  renderedWidth: number,
  renderedHeight: number,
  stageWidth: number,
  stageHeight: number,
): { tx: number; ty: number } {
  const centeredX = (stageWidth - renderedWidth) / 2;
  const centeredY = (stageHeight - renderedHeight) / 2;
  const minVisibleX = Math.min(96, renderedWidth * 0.5);
  const minVisibleY = Math.min(96, renderedHeight * 0.5);

  const minTx = Math.min(centeredX, minVisibleX - renderedWidth);
  const maxTx = Math.max(centeredX, stageWidth - minVisibleX);
  const minTy = Math.min(centeredY, minVisibleY - renderedHeight);
  const maxTy = Math.max(centeredY, stageHeight - minVisibleY);

  const safeTx = Number.isFinite(tx) ? tx : centeredX;
  const safeTy = Number.isFinite(ty) ? ty : centeredY;

  return {
    tx: Math.min(maxTx, Math.max(minTx, safeTx)),
    ty: Math.min(maxTy, Math.max(minTy, safeTy)),
  };
}

/**
 * Compute updated zoom and pan offsets keeping the point under `(anchorX, anchorY)` stationary.
 *
 * @example
 * zoomSvgAtPoint({ scale: 1, tx: 100, ty: 50 }, 2, 300, 150, { width: 800, height: 400 }, { width: 1000, height: 500 });
 */
export function zoomSvgAtPoint(
  state: SvgPanState,
  nextScale: number,
  anchorX: number,
  anchorY: number,
  fitSize: SvgViewportSize,
  stageSize: SvgViewportSize,
): SvgPanState {
  const currentScale = state.scale > 0 && Number.isFinite(state.scale) ? state.scale : 1;
  const clampedScale = clampSvgZoom(nextScale);
  const factor = clampedScale / currentScale;

  const rawTx = anchorX - (anchorX - state.tx) * factor;
  const rawTy = anchorY - (anchorY - state.ty) * factor;
  const clamped = clampSvgPan(
    rawTx,
    rawTy,
    fitSize.width * clampedScale,
    fitSize.height * clampedScale,
    stageSize.width,
    stageSize.height,
  );

  return {
    scale: clampedScale,
    tx: clamped.tx,
    ty: clamped.ty,
  };
}

/**
 * Initialize the native modal dialog controller for pan/zoom inspection of rendered SVG diagrams.
 * Uses native `<dialog closedby="any">` with pointer-capture LMB drag and wheel-to-zoom.
 *
 * @example
 * const svgPreview = initSvgPreview();
 * svgPreview.open('assets/path3.svg', 'Path 3 Zero-Copy Flowchart');
 */
export function initSvgPreview(): SvgPreviewController {
  const dialog = document.getElementById('vc-svg-dialog') as HTMLDialogElement | null;
  const titleEl = document.getElementById('vc-svg-title');
  const stageEl = document.getElementById('vc-svg-stage');
  const imgEl = document.getElementById('vc-svg-img') as HTMLImageElement | null;
  const zoomReadoutEl = document.getElementById('vc-svg-zoom-readout');
  const zoomInBtn = document.getElementById('vc-svg-zoom-in') as HTMLButtonElement | null;
  const zoomOutBtn = document.getElementById('vc-svg-zoom-out') as HTMLButtonElement | null;
  const resetBtn = document.getElementById('vc-svg-reset') as HTMLButtonElement | null;
  const closeBtn = document.getElementById('vc-svg-close') as HTMLButtonElement | null;

  if (!dialog || !stageEl || !imgEl) {
    return { open: () => {}, close: () => {} };
  }

  let fitSize: SvgViewportSize = { width: 1, height: 1 };
  let state: SvgPanState = { scale: 1, tx: 0, ty: 0 };
  let activePointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartTx = 0;
  let dragStartTy = 0;
  let pendingFit = false;

  const getStageSize = (): SvgViewportSize => ({
    width: stageEl.clientWidth,
    height: stageEl.clientHeight,
  });

  const renderTransform = (): void => {
    const renderedW = fitSize.width * state.scale;
    const renderedH = fitSize.height * state.scale;
    imgEl.style.width = `${renderedW}px`;
    imgEl.style.height = `${renderedH}px`;
    imgEl.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0)`;
    if (zoomReadoutEl) {
      zoomReadoutEl.textContent = `${Math.round(state.scale * 100)}%`;
    }
    if (zoomInBtn) {
      zoomInBtn.disabled = state.scale >= SVG_MAX_ZOOM - 0.001;
    }
    if (zoomOutBtn) {
      zoomOutBtn.disabled = state.scale <= SVG_MIN_ZOOM + 0.001;
    }
  };

  const fitAndCenter = (): void => {
    const stageSize = getStageSize();
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    fitSize = computeFitBox(
      imgEl.naturalWidth,
      imgEl.naturalHeight,
      stageSize.width,
      stageSize.height,
    );
    state = {
      scale: 1,
      tx: (stageSize.width - fitSize.width) / 2,
      ty: (stageSize.height - fitSize.height) / 2,
    };
    pendingFit = false;
    imgEl.style.opacity = '1';
    renderTransform();
  };

  const applyZoomAt = (nextScale: number, anchorX: number, anchorY: number): void => {
    const stageSize = getStageSize();
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    state = zoomSvgAtPoint(state, nextScale, anchorX, anchorY, fitSize, stageSize);
    renderTransform();
  };

  const panBy = (dx: number, dy: number): void => {
    const stageSize = getStageSize();
    const clamped = clampSvgPan(
      state.tx + dx,
      state.ty + dy,
      fitSize.width * state.scale,
      fitSize.height * state.scale,
      stageSize.width,
      stageSize.height,
    );
    state = { scale: state.scale, tx: clamped.tx, ty: clamped.ty };
    renderTransform();
  };

  const endDrag = (pointerId: number): void => {
    if (pointerId !== activePointerId) return;
    activePointerId = null;
    stageEl.classList.remove('is-dragging');
    if (stageEl.hasPointerCapture(pointerId)) {
      stageEl.releasePointerCapture(pointerId);
    }
  };

  imgEl.addEventListener('load', () => {
    if (dialog.open && pendingFit) {
      fitAndCenter();
    }
  });

  imgEl.addEventListener('error', () => {
    pendingFit = false;
    imgEl.style.opacity = '1';
  });

  stageEl.addEventListener(
    'wheel',
    (evt: WheelEvent) => {
      evt.preventDefault();
      const rect = stageEl.getBoundingClientRect();
      const normalized = normalizeWheelDeltaY(evt.deltaY, evt.deltaMode, rect.height);
      if (normalized === 0) return;
      const sensitivity = evt.ctrlKey ? PINCH_ZOOM_SENSITIVITY : WHEEL_ZOOM_SENSITIVITY;
      const multiplier = Math.exp(-normalized * sensitivity);
      applyZoomAt(state.scale * multiplier, evt.clientX - rect.left, evt.clientY - rect.top);
    },
    { passive: false },
  );

  stageEl.addEventListener('pointerdown', (evt: PointerEvent) => {
    if (evt.button !== 0) return;
    evt.preventDefault();
    activePointerId = evt.pointerId;
    dragStartX = evt.clientX;
    dragStartY = evt.clientY;
    dragStartTx = state.tx;
    dragStartTy = state.ty;
    stageEl.classList.add('is-dragging');
    stageEl.setPointerCapture(evt.pointerId);
  });

  stageEl.addEventListener('pointermove', (evt: PointerEvent) => {
    if (evt.pointerId !== activePointerId) return;
    const stageSize = getStageSize();
    const clamped = clampSvgPan(
      dragStartTx + (evt.clientX - dragStartX),
      dragStartTy + (evt.clientY - dragStartY),
      fitSize.width * state.scale,
      fitSize.height * state.scale,
      stageSize.width,
      stageSize.height,
    );
    state = { scale: state.scale, tx: clamped.tx, ty: clamped.ty };
    renderTransform();
  });

  stageEl.addEventListener('pointerup', (evt: PointerEvent) => endDrag(evt.pointerId));
  stageEl.addEventListener('pointercancel', (evt: PointerEvent) => endDrag(evt.pointerId));
  stageEl.addEventListener('lostpointercapture', (evt: PointerEvent) => endDrag(evt.pointerId));

  stageEl.addEventListener('dblclick', (evt: MouseEvent) => {
    if (Math.abs(state.scale - 1) > 0.05) {
      fitAndCenter();
      return;
    }
    const rect = stageEl.getBoundingClientRect();
    applyZoomAt(2, evt.clientX - rect.left, evt.clientY - rect.top);
  });

  stageEl.addEventListener('keydown', (evt: KeyboardEvent) => {
    const stepX = stageEl.clientWidth / 2;
    const stepY = stageEl.clientHeight / 2;
    switch (evt.key) {
      case '+':
      case '=':
        evt.preventDefault();
        applyZoomAt(state.scale * ZOOM_STEP_FACTOR, stepX, stepY);
        break;
      case '-':
      case '_':
        evt.preventDefault();
        applyZoomAt(state.scale / ZOOM_STEP_FACTOR, stepX, stepY);
        break;
      case '0':
        evt.preventDefault();
        fitAndCenter();
        break;
      case 'ArrowLeft':
        evt.preventDefault();
        panBy(KEYBOARD_PAN_STEP, 0);
        break;
      case 'ArrowRight':
        evt.preventDefault();
        panBy(-KEYBOARD_PAN_STEP, 0);
        break;
      case 'ArrowUp':
        evt.preventDefault();
        panBy(0, KEYBOARD_PAN_STEP);
        break;
      case 'ArrowDown':
        evt.preventDefault();
        panBy(0, -KEYBOARD_PAN_STEP);
        break;
    }
  });

  zoomInBtn?.addEventListener('click', () => {
    applyZoomAt(state.scale * ZOOM_STEP_FACTOR, stageEl.clientWidth / 2, stageEl.clientHeight / 2);
  });
  zoomOutBtn?.addEventListener('click', () => {
    applyZoomAt(state.scale / ZOOM_STEP_FACTOR, stageEl.clientWidth / 2, stageEl.clientHeight / 2);
  });
  resetBtn?.addEventListener('click', () => fitAndCenter());

  // Fallback light dismiss when native <dialog closedby="any"> is absent
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (evt: PointerEvent) => {
      pressedOutside = isOutsideDialogRect(evt.clientX, evt.clientY, dialog.getBoundingClientRect());
    });
    dialog.addEventListener('pointerup', (evt: PointerEvent) => {
      if (pressedOutside && isOutsideDialogRect(evt.clientX, evt.clientY, dialog.getBoundingClientRect())) {
        dialog.close();
      }
    });
  }

  closeBtn?.addEventListener('click', () => dialog.close('close-button'));

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    if (activePointerId !== null) {
      endDrag(activePointerId);
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(() => {
      if (!dialog.open || pendingFit) return;
      const stageSize = getStageSize();
      if (stageSize.width <= 0 || stageSize.height <= 0) return;
      fitSize = computeFitBox(
        imgEl.naturalWidth,
        imgEl.naturalHeight,
        stageSize.width,
        stageSize.height,
      );
      const clamped = clampSvgPan(
        state.tx,
        state.ty,
        fitSize.width * state.scale,
        fitSize.height * state.scale,
        stageSize.width,
        stageSize.height,
      );
      state = { scale: state.scale, tx: clamped.tx, ty: clamped.ty };
      renderTransform();
    });
    resizeObserver.observe(stageEl);
  }

  return {
    open: (src: string, title: string): void => {
      if (!src) return;
      const heading = title.trim() || 'Diagram preview';
      if (titleEl) titleEl.textContent = heading;
      imgEl.alt = heading;
      pendingFit = true;

      if (imgEl.getAttribute('src') !== src) {
        imgEl.style.opacity = '0';
        imgEl.src = src;
      }

      if (!dialog.open) {
        dialog.showModal();
      }

      requestAnimationFrame(() => {
        if (dialog.open && imgEl.complete && imgEl.naturalWidth > 0) {
          fitAndCenter();
        }
      });
    },
    close: (): void => {
      if (dialog.open) {
        dialog.close();
      }
    },
  };
}
