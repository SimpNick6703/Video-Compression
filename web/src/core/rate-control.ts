import type { CodecChoice } from './types.ts';

const MB_TO_BYTES = 1048576;

/** Result returned by {@link evaluateOvershootBailout}. */
export type OvershootEvaluation = {
  shouldBail: boolean;
  projectedVideoBytes: number;
  calibratedFactor: number;
};

type QuantizerBounds = {
  min: number;
  max: number;
  initial: number;
};

const QUANTIZER_BOUNDS: Record<CodecChoice, QuantizerBounds> = {
  av1: { min: 1, max: 63, initial: 36 },
  hevc: { min: 10, max: 51, initial: 28 },
  h264: { min: 10, max: 51, initial: 26 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute an optimal IDR keyframe interval in seconds for the video duration,
 * avoiding overly frequent keyframes (e.g. 2s default) on longer clips.
 *
 * @example
 * computeKeyFrameInterval(47); // 8
 * computeKeyFrameInterval(12); // 3
 */
export function computeKeyFrameInterval(durationS: number): number {
  if (!Number.isFinite(durationS) || durationS <= 0) {
    return 5;
  }
  return clamp(Math.round(durationS / 4), 2, 8);
}

/**
 * Compute the safe video byte budget from the container target size, clip
 * duration, and audio bitrate, reserving a 4% container/moov overhead margin.
 *
 * @example
 * computeTargetVideoBytes(100, 47, 98);
 */
export function computeTargetVideoBytes(
  targetMb: number,
  durationS: number,
  audioKbps: number,
): number {
  const safeDurationS = Number.isFinite(durationS) && durationS > 0 ? durationS : 0;
  const safeAudioKbps = Number.isFinite(audioKbps) && audioKbps > 0 ? audioKbps : 0;
  const audioMb = ((safeAudioKbps * 1000) / 8) * safeDurationS / MB_TO_BYTES;
  const usableMb = Math.max(0.5, targetMb - audioMb);
  return usableMb * MB_TO_BYTES * 0.96;
}

/**
 * Compute the calibrated bitrate safety factor for a retry pass using the
 * measured overshoot ratio from the completed or bailed pass.
 *
 * @example
 * computeMeasuredRetryFactor(0.90, 100 * 1048576, 148.73 * 1048576, 575750);
 */
export function computeMeasuredRetryFactor(
  previousFactor: number,
  targetBytes: number,
  actualBytes: number,
  audioBytesEstimate: number,
): number {
  const safePrev = Number.isFinite(previousFactor) && previousFactor > 0 ? previousFactor : 0.90;
  const safeAudio = Math.max(0, Number.isFinite(audioBytesEstimate) ? audioBytesEstimate : 0);
  const targetVideoBytes = Math.max(1024, targetBytes * 0.96 - safeAudio);
  const actualVideoBytes = Math.max(1024, actualBytes - safeAudio);
  const ratio = targetVideoBytes / actualVideoBytes;
  return clamp(safePrev * ratio, 0.25, 0.95);
}

/**
 * Check mid-encode packet byte output after >= 25% progress (and at least 6s)
 * to trigger an early bailout when projected video bytes exceed 1.18x target.
 *
 * @example
 * evaluateOvershootBailout(15, 47, 45_000_000, 95_000_000);
 */
export function evaluateOvershootBailout(
  videoTimestampS: number,
  totalDurationS: number,
  encodedVideoBytes: number,
  targetVideoBytes: number,
): OvershootEvaluation {
  if (
    !Number.isFinite(videoTimestampS) ||
    !Number.isFinite(totalDurationS) ||
    !Number.isFinite(encodedVideoBytes) ||
    !Number.isFinite(targetVideoBytes) ||
    totalDurationS <= 0 ||
    targetVideoBytes <= 0 ||
    videoTimestampS < Math.max(6, totalDurationS * 0.25)
  ) {
    return { shouldBail: false, projectedVideoBytes: 0, calibratedFactor: 1 };
  }

  const progress = clamp(videoTimestampS / totalDurationS, 0.01, 1);
  const projectedVideoBytes = encodedVideoBytes / progress;
  const shouldBail = projectedVideoBytes > targetVideoBytes * 1.18;
  const calibratedFactor = shouldBail
    ? clamp((targetVideoBytes / projectedVideoBytes) * 0.90, 0.25, 0.88)
    : 1;

  return {
    shouldBail,
    projectedVideoBytes,
    calibratedFactor,
  };
}

/**
 * Closed-loop proportional-integral quantizer (QP) controller for WebCodecs
 * `bitrateMode: 'quantizer'` encoders.
 *
 * @example
 * const qc = new QuantizerController('av1', 47, 95_000_000);
 * const qp = qc.update(5.0, 12_000_000);
 */
export class QuantizerController {
  readonly #bounds: QuantizerBounds;
  readonly #durationS: number;
  readonly #targetVideoBytes: number;
  #qp: number;
  #lastAdjustTimestampS = -1;
  #integralError = 0;

  constructor(codec: CodecChoice, durationS: number, targetVideoBytes: number, initialQp?: number) {
    this.#bounds = QUANTIZER_BOUNDS[codec];
    this.#durationS = Math.max(0.1, durationS);
    this.#targetVideoBytes = Math.max(1024, targetVideoBytes);
    this.#qp = clamp(
      Math.round(initialQp ?? this.#bounds.initial),
      this.#bounds.min,
      this.#bounds.max,
    );
  }

  /** Current encoder quantizer value. */
  currentQp(): number {
    return this.#qp;
  }

  /**
   * Update QP using cumulative encoded video bytes at `timestampS`.
   * Rate-limits adjustments to at most once per 0.75s window.
   */
  update(timestampS: number, cumulativeBytes: number): number {
    if (!Number.isFinite(timestampS) || !Number.isFinite(cumulativeBytes) || timestampS <= 0) {
      return this.#qp;
    }
    if (this.#lastAdjustTimestampS >= 0 && timestampS - this.#lastAdjustTimestampS < 0.75) {
      return this.#qp;
    }

    const progress = clamp(timestampS / this.#durationS, 0.01, 1);
    const expectedBytes = Math.max(this.#targetVideoBytes * 0.03, progress * this.#targetVideoBytes);
    const relError = (cumulativeBytes - expectedBytes) / expectedBytes;

    this.#integralError = clamp(this.#integralError * 0.7 + relError, -1.5, 1.5);
    const controlSignal = relError + 0.35 * this.#integralError;

    let step = 0;
    if (controlSignal > 0.25) {
      step = 3;
    } else if (controlSignal > 0.12) {
      step = 2;
    } else if (controlSignal > 0.04) {
      step = 1;
    } else if (controlSignal < -0.25) {
      step = -3;
    } else if (controlSignal < -0.12) {
      step = -2;
    } else if (controlSignal < -0.04) {
      step = -1;
    }

    this.#qp = clamp(this.#qp + step, this.#bounds.min, this.#bounds.max);
    this.#lastAdjustTimestampS = timestampS;
    return this.#qp;
  }
}
