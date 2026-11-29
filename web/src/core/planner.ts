import type {
  CodecChoice,
  EngineTier,
  HdrHandling,
  HdrSource,
  OptimalPlan,
  VideoMetadata,
} from './types.ts';

/** Number of bytes in one MiB (1024 * 1024). */
export const MB_TO_BYTES = 1048576;

/** Number of bits in one MiB (8 * 1024 * 1024). */
export const MB_TO_BITS = 8388608;

/** Safety multiplier applied to computed video bitrates to accommodate VBR container overhead. */
export const BITRATE_SAFETY_FACTOR = 0.90;

/** Minimum acceptable bits-per-pixel floor used by the resolution/FPS optimizer. */
export const MIN_BPP = 0.04;

/** Target stereo AAC bitrate in kbps when audio is re-encoded. */
export const AUDIO_REENCODE_KBPS = 128;

/** Source audio bitrate threshold (kbps) below which lossy tracks are copied rather than re-encoded. */
export const AUDIO_REENCODE_MIN_KBPS = 160;

/** Maximum fraction of the target size budget that copied lossy audio may consume. */
export const AUDIO_MAX_TARGET_SHARE = 0.10;

/** Lossless audio codec identifiers that should always be re-encoded to AAC when possible. */
export const LOSSLESS_AUDIO_CODECS: readonly string[] = [
  'flac',
  'alac',
  'truehd',
  'mlp',
  'wavpack',
  'tta',
  'ape',
];

/** Candidate output height ladder in descending order. */
export const HEIGHT_LADDER: readonly number[] = [2160, 1440, 1080, 720];

/** Candidate output FPS ladder in descending order. */
export const FPS_LADDER: readonly number[] = [120, 90, 60];

/** Options controlling audio re-encode eligibility during planning. */
export type AudioPlanOptions = {
  canEncodeAac?: boolean;
  canDecodeSource?: boolean;
};

/** Computed audio bitrate and action. */
export type AudioPlan = {
  audioKbps: number;
  reencodeAudio: boolean;
};

/** Optimal target geometry, frame rate, and resulting bits-per-pixel density. */
export type OptimalSettings = {
  targetHeight: number;
  targetWidth: number;
  targetFps: number;
  bpp: number;
};

/** Options controlling HDR handling policy. */
export type HdrPlanOptions = {
  allowWasm10Bit?: boolean;
  hdr10HardwareSupported?: boolean;
};

/** Options passed to `planCompression`. */
export type CompressionPlanOptions = {
  codec: CodecChoice;
  tier: EngineTier;
  canEncodeAac?: boolean;
  canDecodeAudio?: boolean;
  allowWasm10Bit?: boolean;
  hdr10HardwareSupported?: boolean;
  safetyFactor?: number;
  overrideSettings?: OptimalSettings;
};

/**
 * Round a dimension down/up to an even integer >= 2 for YUV420 / NV12 / P010 encoders.
 *
 * @example
 * toEvenDimension(1279.6) // 1280
 */
export function toEvenDimension(value: number): number {
  const truncated = Math.trunc(value);
  if (truncated <= 2) {
    return 2;
  }
  return truncated % 2 === 0 ? truncated : truncated + 1;
}

/**
 * Calculate single-pass target video bitrate in kbps factoring audio budget and safety margin.
 *
 * Ports `calculate_video_bitrate` from `videocompress/core.py`.
 *
 * @example
 * calculateVideoBitrate(50, 60, 128) // 6176
 */
export function calculateVideoBitrate(
  targetMb: number,
  durationS: number,
  audioKbps: number,
  safetyFactor: number = BITRATE_SAFETY_FACTOR,
): number {
  if (durationS <= 0 || targetMb <= 0 || !Number.isFinite(durationS) || !Number.isFinite(targetMb)) {
    return 0;
  }
  const safeAudioKbps = Math.max(0, audioKbps);
  const audioMb = (safeAudioKbps * durationS * 1000) / 8 / MB_TO_BYTES;
  const videoMb = Math.max(0.5, targetMb - audioMb);
  const factor = safetyFactor > 0 ? safetyFactor : BITRATE_SAFETY_FACTOR;
  return Math.max(1, Math.floor(((videoMb * MB_TO_BITS) / durationS / 1000) * factor));
}

/**
 * Decide between copying and re-encoding the audio track.
 *
 * Ports `plan_audio` from `videocompress/core.py`.
 * Audio is copied unless it is lossless, or exceeds 160 kbps and consumes more than 10%
 * of the target budget, provided AAC encoding and source decoding are available.
 *
 * @example
 * planAudio('aac', 192, 110, 183) // { audioKbps: 192, reencodeAudio: false }
 */
export function planAudio(
  codecName: string,
  sourceKbps: number,
  targetMb: number,
  durationS: number,
  options: AudioPlanOptions = {},
): AudioPlan {
  if (!sourceKbps || sourceKbps <= 0 || !Number.isFinite(sourceKbps)) {
    return { audioKbps: 0, reencodeAudio: false };
  }

  const normalized = codecName.trim().toLowerCase();
  const isLossless =
    normalized.startsWith('pcm_') || LOSSLESS_AUDIO_CODECS.includes(normalized);
  const isOverBudget =
    sourceKbps > AUDIO_REENCODE_MIN_KBPS &&
    durationS > 0 &&
    targetMb > 0 &&
    sourceKbps * 1000 * durationS > AUDIO_MAX_TARGET_SHARE * targetMb * MB_TO_BITS;

  const canEncodeAac = options.canEncodeAac ?? true;
  const canDecodeSource = options.canDecodeSource ?? true;

  if ((isLossless || isOverBudget) && canEncodeAac && canDecodeSource) {
    return { audioKbps: AUDIO_REENCODE_KBPS, reencodeAudio: true };
  }

  return { audioKbps: Math.round(sourceKbps), reencodeAudio: false };
}

/**
 * Enumerate valid resolution and frame-rate candidates in BPP priority order.
 * First item matches `getOptimalSettings`; subsequent items step down resolution/FPS
 * while still honoring `MIN_BPP` (falling back to the smallest config if none qualify).
 *
 * @example
 * listOptimalCandidates(100, 47, 3840, 2160, 60)[0]
 */
export function listOptimalCandidates(
  targetMb: number,
  durationS: number,
  width: number,
  height: number,
  fps: number,
): OptimalSettings[] {
  if (width <= 0 || height <= 0 || durationS <= 0 || fps <= 0 || targetMb <= 0) {
    const safeH = Math.max(2, Math.trunc(height) || 720);
    const safeW = Math.max(2, Math.trunc(width) || 1280);
    const safeFps = fps > 0 ? fps : 30;
    return [{ targetHeight: safeH, targetWidth: safeW, targetFps: safeFps, bpp: 0 }];
  }

  const targetBits = targetMb * MB_TO_BITS;
  const aspectRatio = width / height;

  const validHeights = HEIGHT_LADDER.filter((h) => h <= height);
  if (!validHeights.includes(height)) {
    validHeights.unshift(height);
  }

  const validFps = FPS_LADDER.filter((f) => f <= fps);
  if (!validFps.includes(fps)) {
    validFps.unshift(fps);
  }

  type Candidate = {
    fpsPriority: number;
    pixelsPerSec: number;
    height: number;
    fps: number;
  };

  const candidates: Candidate[] = [];

  for (const h of validHeights) {
    const w = Math.trunc(h * aspectRatio);
    for (const f of validFps) {
      const pixelsPerSec = w * h * f;
      if (pixelsPerSec <= 0) {
        continue;
      }
      const bpp = targetBits / (durationS * pixelsPerSec);
      if (bpp >= MIN_BPP) {
        candidates.push({
          fpsPriority: f >= 60 ? 1 : 0,
          pixelsPerSec,
          height: h,
          fps: f,
        });
      }
    }
  }

  if (candidates.length === 0) {
    const chosenHeight = validHeights[validHeights.length - 1];
    const chosenFps = validFps[validFps.length - 1];
    const targetWidth =
      chosenHeight === height ? width : toEvenDimension(chosenHeight * aspectRatio);
    const actualPixelsPerSec = targetWidth * chosenHeight * chosenFps;
    const bpp = actualPixelsPerSec > 0 ? targetBits / (durationS * actualPixelsPerSec) : 0;
    return [{ targetHeight: chosenHeight, targetWidth, targetFps: chosenFps, bpp }];
  }

  candidates.sort((a, b) => {
    if (b.fpsPriority !== a.fpsPriority) {
      return b.fpsPriority - a.fpsPriority;
    }
    return b.pixelsPerSec - a.pixelsPerSec;
  });

  return candidates.map((c) => {
    const targetWidth =
      c.height === height ? width : toEvenDimension(c.height * aspectRatio);
    const actualPixelsPerSec = targetWidth * c.height * c.fps;
    const bpp = actualPixelsPerSec > 0 ? targetBits / (durationS * actualPixelsPerSec) : 0;
    return {
      targetHeight: c.height,
      targetWidth,
      targetFps: c.fps,
      bpp,
    };
  });
}

/**
 * Determine optimal resolution and frame rate based on the `MIN_BPP` floor.
 *
 * Ports `get_optimal_settings` from `videocompress/core.py`.
 * Never upscales resolution or frame rate, and prioritizes maintaining 60+ FPS
 * while maximizing pixel throughput above `MIN_BPP`.
 *
 * @example
 * getOptimalSettings(20, 180, 1920, 1080, 60)
 */
export function getOptimalSettings(
  targetMb: number,
  durationS: number,
  width: number,
  height: number,
  fps: number,
): OptimalSettings {
  return listOptimalCandidates(targetMb, durationS, width, height, fps)[0];
}

/**
 * Decide how an HDR source stream is handled for the resolved codec, tier, and scale.
 *
 * Preserves 10-bit HDR (`'keep'`) ONLY when unscaled (`targetHeight === srcHeight`)
 * AND `codec === 'hevc'` AND (`tier === 'webcodecs-hw'` with Main10 HW support, or
 * `tier === 'ffmpeg-wasm'` when `allowWasm10Bit` is explicitly requested).
 * Downscaled HDR (`targetHeight < srcHeight`) is always tone-mapped to SDR to save bitrate.
 *
 * @example
 * resolveHdrHandling({ transfer: 'smpte2084', tenBit: true, hasTransfer: true, hasPrimaries: true, hasMatrix: true }, 'hevc', 'webcodecs-hw', 2160, 2160) // 'keep'
 */
export function resolveHdrHandling(
  hdr: HdrSource | null,
  codec: CodecChoice,
  tier: EngineTier,
  targetHeight: number,
  srcHeight: number,
  options: HdrPlanOptions = {},
): HdrHandling {
  if (!hdr) {
    return 'sdr';
  }
  if (targetHeight < srcHeight) {
    return 'tonemap';
  }
  if (codec !== 'hevc') {
    return 'tonemap';
  }
  if (tier === 'webcodecs-hw') {
    const hwHdr10 = options.hdr10HardwareSupported ?? true;
    return !hdr.tenBit || hwHdr10 ? 'keep' : 'tonemap';
  }
  if (tier === 'ffmpeg-wasm' && options.allowWasm10Bit === true) {
    return 'keep';
  }
  return 'tonemap';
}

/**
 * Build a complete compression plan for a probed video file and target size.
 *
 * @example
 * const plan = planCompression(meta, 50, { codec: 'hevc', tier: 'webcodecs-hw' });
 */
export function planCompression(
  metadata: VideoMetadata,
  targetMb: number,
  options: CompressionPlanOptions,
): OptimalPlan {
  const safeTargetMb = targetMb > 0 && Number.isFinite(targetMb) ? targetMb : 50;
  const audio = planAudio(
    metadata.audioCodec,
    metadata.audioKbps,
    safeTargetMb,
    metadata.durationS,
    {
      canEncodeAac: options.canEncodeAac,
      canDecodeSource: options.canDecodeAudio,
    },
  );
  const optimal =
    options.overrideSettings ??
    getOptimalSettings(
      safeTargetMb,
      metadata.durationS,
      metadata.width,
      metadata.height,
      metadata.fps,
    );
  const videoBitrateKbps = calculateVideoBitrate(
    safeTargetMb,
    metadata.durationS,
    audio.audioKbps,
    options.safetyFactor,
  );
  const hdrHandling = resolveHdrHandling(
    metadata.hdr,
    options.codec,
    options.tier,
    optimal.targetHeight,
    metadata.height,
    {
      allowWasm10Bit: options.allowWasm10Bit,
      hdr10HardwareSupported: options.hdr10HardwareSupported,
    },
  );

  return {
    targetMb: safeTargetMb,
    targetHeight: optimal.targetHeight,
    targetWidth: optimal.targetWidth,
    targetFps: optimal.targetFps,
    bpp: optimal.bpp,
    audioKbps: audio.audioKbps,
    reencodeAudio: audio.reencodeAudio,
    videoBitrateKbps,
    hdrHandling,
    alreadyWithinTarget: metadata.fileSizeBytes <= safeTargetMb * MB_TO_BYTES,
  };
}

/**
 * Derive the default `.mp4` output filename matching the native CLI convention.
 *
 * @example
 * formatOutputFileName('clip.mov', 50) // 'clip_50MB.mp4'
 */
export function formatOutputFileName(inputFileName: string, targetMb: number): string {
  const dotIdx = inputFileName.lastIndexOf('.');
  const stem = dotIdx > 0 ? inputFileName.slice(0, dotIdx) : inputFileName || 'video';
  const sizeLabel = Number.isInteger(targetMb) ? `${targetMb}` : `${targetMb}`;
  return `${stem}_${sizeLabel}MB.mp4`;
}
