import { MB_TO_BYTES } from '../core/planner.ts';
import type { CompressionResult, OptimalPlan, VideoMetadata } from '../core/types.ts';

export interface ComparePayload {
  origUrl: string;
  compUrl: string;
  metadata: VideoMetadata;
  result: CompressionResult;
  plan: OptimalPlan;
}

export interface CompareDialogController {
  open: (payload: ComparePayload) => void;
  close: () => void;
}

type AudioMonitorMode = 'muted' | 'compressed' | 'original';

/** Clamp split percentage to `[0, 100]`. */
export function clampSplitPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(100, Math.max(0, value));
}

/**
 * Compute CSS `aspect-ratio` and numeric ratio clamped safely for stage sizing.
 *
 * @example
 * computeCompareAspect(1920, 1080); // { aspectCss: '1920 / 1080', ratio: 1.7778 }
 */
export function computeCompareAspect(
  width: number,
  height: number,
): { aspectCss: string; ratio: number } {
  const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 16;
  const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 9;
  const ratio = Math.min(4, Math.max(0.25, safeW / safeH));
  return {
    aspectCss: `${safeW} / ${safeH}`,
    ratio: Number(ratio.toFixed(4)),
  };
}

/** Determine whether pointer coordinates fall outside a dialog bounding box. */
export function isOutsideDialogRect(
  clientX: number,
  clientY: number,
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

/** Format split readout for accessibility (`aria-valuetext`). */
export function formatSplitLabel(pct: number): string {
  const clamped = Math.round(clampSplitPercent(pct));
  return `${clamped}% Original / ${100 - clamped}% Compressed`;
}

/** Format seconds into `M:SS.d` for timeline scrubbing readouts. */
export function formatClockTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  const whole = Math.floor(secs);
  const tenth = Math.floor((secs - whole) * 10);
  return `${mins}:${String(whole).padStart(2, '0')}.${tenth}`;
}

function formatMbShort(bytes: number): string {
  return `${(bytes / MB_TO_BYTES).toFixed(1)} MB`;
}

function appendStatChip(container: HTMLElement, label: string, value: string, highlight = false): void {
  const item = document.createElement('span');
  const labelEl = document.createElement('span');
  labelEl.className = 'text-slate-400';
  labelEl.textContent = `${label}: `;
  const valEl = document.createElement('span');
  valEl.className = highlight ? 'text-cyan-400 font-bold' : 'text-slate-200 font-semibold';
  valEl.textContent = value;
  item.append(labelEl, valEl);
  container.appendChild(item);
}

/**
 * Initialize the native modal dialog controller for real-time split comparison.
 * Follows modern `<dialog closedby="any">` and styled `<input type="range">` best practices.
 *
 * @example
 * const compare = initCompareModal();
 * compare.open({ origUrl, compUrl, metadata, result, plan });
 */
export function initCompareModal(): CompareDialogController {
  const dialog = document.getElementById('vc-compare-dialog') as HTMLDialogElement | null;
  const closeBtn = document.getElementById('vc-compare-close') as HTMLButtonElement | null;
  const titleEl = document.getElementById('vc-compare-title');
  const stageEl = document.getElementById('vc-compare-stage');
  const origVideo = document.getElementById('vc-compare-orig') as HTMLVideoElement | null;
  const compVideo = document.getElementById('vc-compare-comp') as HTMLVideoElement | null;
  const labelOrig = document.getElementById('vc-compare-label-orig');
  const labelComp = document.getElementById('vc-compare-label-comp');
  const splitInput = document.getElementById('vc-compare-split') as HTMLInputElement | null;
  const playBtn = document.getElementById('vc-compare-play') as HTMLButtonElement | null;
  const seekInput = document.getElementById('vc-compare-seek') as HTMLInputElement | null;
  const timeEl = document.getElementById('vc-compare-time');
  const audioBtn = document.getElementById('vc-compare-audio') as HTMLButtonElement | null;
  const statsEl = document.getElementById('vc-compare-stats');

  if (!dialog || !stageEl || !origVideo || !compVideo || !splitInput) {
    return { open: () => {}, close: () => {} };
  }

  let audioMode: AudioMonitorMode = 'muted';
  let rafId: number | null = null;
  let currentDuration = 1;
  let splitStatValueEl: HTMLSpanElement | null = null;

  const syncSeekCssVars = (): void => {
    if (!seekInput) return;
    seekInput.style.setProperty('--attr-min', seekInput.min || '0');
    seekInput.style.setProperty('--attr-max', seekInput.max || '1');
    seekInput.style.setProperty('--control-value', seekInput.value || '0');
  };

  const applyAudioMode = (mode: AudioMonitorMode): void => {
    audioMode = mode;
    origVideo.muted = mode !== 'original';
    compVideo.muted = mode !== 'compressed';
    if (audioBtn) {
      audioBtn.textContent =
        mode === 'muted'
          ? 'Audio: Muted'
          : mode === 'compressed'
            ? 'Audio: Compressed'
            : 'Audio: Original';
    }
  };

  const updateSplit = (rawPct: number): void => {
    const pct = clampSplitPercent(rawPct);
    stageEl.style.setProperty('--split', `${pct}%`);
    splitInput.setAttribute('aria-valuetext', formatSplitLabel(pct));
    if (splitStatValueEl) {
      splitStatValueEl.textContent = `${Math.round(pct)}%`;
    }
  };

  const updatePlayButton = (playing: boolean): void => {
    if (playBtn) {
      playBtn.textContent = playing ? 'Pause' : 'Play';
    }
  };

  const updateTimeReadout = (currentTimeS: number): void => {
    const dur = Number.isFinite(origVideo.duration) && origVideo.duration > 0
      ? origVideo.duration
      : currentDuration;
    if (seekInput) {
      seekInput.max = String(Math.max(0.1, dur));
      seekInput.value = String(Math.min(dur, Math.max(0, currentTimeS)));
      syncSeekCssVars();
    }
    if (timeEl) {
      timeEl.textContent = `${formatClockTime(currentTimeS)} / ${formatClockTime(dur)}`;
    }
  };

  const stopSyncLoop = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const pauseBoth = (): void => {
    origVideo.pause();
    compVideo.pause();
    stopSyncLoop();
    updatePlayButton(false);
  };

  const syncFrame = (): void => {
    if (!dialog.open || origVideo.paused) {
      rafId = null;
      return;
    }
    const masterTime = origVideo.currentTime;
    if (Math.abs(compVideo.currentTime - masterTime) > 0.05) {
      compVideo.currentTime = masterTime;
    }
    updateTimeReadout(masterTime);
    rafId = requestAnimationFrame(syncFrame);
  };

  const playBoth = async (): Promise<void> => {
    if (origVideo.ended || compVideo.ended) {
      origVideo.currentTime = 0;
      compVideo.currentTime = 0;
    } else if (Math.abs(compVideo.currentTime - origVideo.currentTime) > 0.04) {
      compVideo.currentTime = origVideo.currentTime;
    }
    try {
      await Promise.all([origVideo.play(), compVideo.play()]);
      updatePlayButton(true);
      stopSyncLoop();
      rafId = requestAnimationFrame(syncFrame);
    } catch {
      pauseBoth();
    }
  };

  const seekBoth = (targetSeconds: number): void => {
    const clamped = Math.max(0, Math.min(currentDuration, targetSeconds));
    origVideo.currentTime = clamped;
    compVideo.currentTime = clamped;
    updateTimeReadout(clamped);
  };

  // Progressive enhancement fallback for browsers lacking <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e: PointerEvent) => {
      pressedOutside = isOutsideDialogRect(e.clientX, e.clientY, dialog.getBoundingClientRect());
    });
    dialog.addEventListener('pointerup', (e: PointerEvent) => {
      if (pressedOutside && isOutsideDialogRect(e.clientX, e.clientY, dialog.getBoundingClientRect())) {
        dialog.close();
      }
    });
  }

  closeBtn?.addEventListener('click', () => {
    dialog.close('close-button');
  });

  dialog.addEventListener('close', () => {
    pauseBoth();
    dialog.returnValue = '';
  });

  splitInput.addEventListener('input', () => {
    updateSplit(parseFloat(splitInput.value));
  });

  playBtn?.addEventListener('click', () => {
    if (origVideo.paused) {
      void playBoth();
    } else {
      pauseBoth();
    }
  });

  seekInput?.addEventListener('input', () => {
    const targetTime = parseFloat(seekInput.value);
    if (Number.isFinite(targetTime)) {
      seekBoth(targetTime);
    }
  });

  audioBtn?.addEventListener('click', () => {
    const next: AudioMonitorMode =
      audioMode === 'muted'
        ? 'compressed'
        : audioMode === 'compressed'
          ? 'original'
          : 'muted';
    applyAudioMode(next);
  });

  origVideo.addEventListener('ended', () => {
    pauseBoth();
    updateTimeReadout(origVideo.duration || currentDuration);
  });

  origVideo.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(origVideo.duration) && origVideo.duration > 0) {
      currentDuration = origVideo.duration;
      updateTimeReadout(origVideo.currentTime);
    }
  });

  return {
    open: ({ origUrl, compUrl, metadata, result, plan }: ComparePayload): void => {
      pauseBoth();
      currentDuration = Math.max(0.1, metadata.durationS);
      const { aspectCss, ratio } = computeCompareAspect(
        plan.targetWidth || metadata.width,
        plan.targetHeight || metadata.height,
      );
      stageEl.style.setProperty('--compare-aspect', aspectCss);
      stageEl.style.setProperty('--compare-ratio', String(ratio));

      if (titleEl) {
        titleEl.textContent = result.outputFileName;
      }
      if (labelOrig) {
        labelOrig.textContent = `ORIGINAL · ${formatMbShort(metadata.fileSizeBytes)} · ${metadata.height}p`;
      }
      if (labelComp) {
        labelComp.textContent = `COMPRESSED · ${formatMbShort(result.outputBytes)} · ${result.codecUsed.toUpperCase()} ${plan.targetHeight}p`;
      }

      if (statsEl) {
        statsEl.replaceChildren();
        const savedPct =
          metadata.fileSizeBytes > 0
            ? ((metadata.fileSizeBytes - result.outputBytes) / metadata.fileSizeBytes) * 100
            : 0;
        appendStatChip(
          statsEl,
          'Size',
          `${formatMbShort(metadata.fileSizeBytes)} -> ${formatMbShort(result.outputBytes)}`,
          true,
        );
        appendStatChip(statsEl, 'Saved', `${savedPct.toFixed(1)}%`);
        appendStatChip(
          statsEl,
          'Resolution',
          `${metadata.width}x${metadata.height} -> ${plan.targetWidth}x${plan.targetHeight}`,
        );
        const splitWrap = document.createElement('span');
        const splitLbl = document.createElement('span');
        splitLbl.className = 'text-slate-400';
        splitLbl.textContent = 'Split: ';
        const splitVal = document.createElement('span');
        splitVal.className = 'text-cyan-400 font-bold';
        splitVal.textContent = '50%';
        splitStatValueEl = splitVal;
        splitWrap.append(splitLbl, splitVal);
        statsEl.appendChild(splitWrap);
      }

      splitInput.value = '50';
      updateSplit(50);
      applyAudioMode('muted');

      origVideo.src = origUrl;
      compVideo.src = compUrl;
      origVideo.currentTime = 0;
      compVideo.currentTime = 0;
      updateTimeReadout(0);

      if (!dialog.open) {
        dialog.showModal();
      }
    },
    close: (): void => {
      if (dialog.open) {
        dialog.close();
      }
    },
  };
}
