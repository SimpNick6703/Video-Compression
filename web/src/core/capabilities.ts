import type {
  BrowserCapabilities,
  CodecCapability,
  CodecChoice,
  EnginePreference,
  EngineTier,
  ExecutionRoute,
  HdrSource,
  RouteDownloadRequirement,
} from './types.ts';
import type { OptimalSettings } from './planner.ts';

/** Default probe geometry used when no video plan dimensions are supplied. */
export const DEFAULT_PROBE_WIDTH = 1920;
export const DEFAULT_PROBE_HEIGHT = 1080;
export const DEFAULT_PROBE_FPS = 30;

/** Safe browser RAM threshold (1.5 GiB) surfaced as a warning for Tier 3 FFmpeg WASM. */
export const WASM_SAFE_RAM_BYTES = 1.5 * 1024 * 1024 * 1024;

/** Optional dimensions or plan fields passed to `detectBrowserCapabilities`. */
export type CapabilityProbeHint = {
  width?: number;
  height?: number;
  fps?: number;
  targetWidth?: number;
  targetHeight?: number;
  targetFps?: number;
  bitrateBps?: number;
};

/** Structural subset of `GPUAdapterInfo` probed via WebGPU. */
export type GpuAdapterInfoLike = {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  isFallbackAdapter?: boolean;
};

/** Structural subset of `GPUAdapter` probed via WebGPU. */
export type GpuAdapterLike = {
  info?: GpuAdapterInfoLike;
  isFallbackAdapter?: boolean;
};

/** Minimal WebGPU `navigator.gpu` surface used for probing. */
export type GpuLike = {
  requestAdapter: () => Promise<GpuAdapterLike | null>;
};

/** Minimal `VideoEncoder` config surface used by `isConfigSupported`. */
export type VideoEncoderProbeConfig = {
  codec: string;
  width: number;
  height: number;
  bitrate?: number;
  bitrateMode?: 'constant' | 'variable' | 'quantizer';
  framerate?: number;
  hardwareAcceleration: 'no-preference' | 'prefer-hardware' | 'prefer-software';
  latencyMode?: 'quality' | 'realtime';
};

/** Resolved WebCodecs `VideoEncoder` configuration verified via `isConfigSupported`. */
export type NegotiatedEncoderConfig = {
  fullCodecString: string | undefined;
  hardwareAcceleration: 'no-preference' | 'prefer-hardware' | 'prefer-software';
  latencyMode: 'quality' | undefined;
  quantizerSupported: boolean;
  fellBackToSoftware: boolean;
  omitFramerate?: boolean;
};

/** Minimal `VideoEncoder` static constructor surface. */
export type VideoEncoderStaticLike = {
  isConfigSupported: (config: VideoEncoderProbeConfig) => Promise<{ supported?: boolean }>;
};

/** Minimal `AudioEncoder` config surface used by `isConfigSupported`. */
export type AudioEncoderProbeConfig = {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  bitrate: number;
};

/** Minimal `AudioEncoder` static constructor surface. */
export type AudioEncoderStaticLike = {
  isConfigSupported: (config: AudioEncoderProbeConfig) => Promise<{ supported?: boolean }>;
};

/** Injectable browser environment for deterministic capability probing and unit tests. */
export type CapabilityProbeEnv = {
  navigator?: {
    gpu?: GpuLike;
    storage?: {
      getDirectory?: () => Promise<unknown>;
    };
  };
  VideoEncoder?: VideoEncoderStaticLike;
  AudioEncoder?: AudioEncoderStaticLike;
  showSaveFilePicker?: unknown;
  isSecureContext?: boolean;
  WebAssembly?: {
    instantiate?: unknown;
  };
};

/** Options passed to `resolveExecutionRoute`. */
export type RouteResolutionOptions = {
  codec: CodecChoice;
  enginePreference?: EnginePreference;
  reencodeAudio?: boolean;
  hdr?: HdrSource | null;
  targetHeight?: number;
  srcHeight?: number;
  cacheStatus?: Partial<Record<'aac-wasm' | 'ffmpeg-wasm', boolean>>;
  fileSizeBytes?: number;
};

type ProbeGeometry = {
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
};

function normalizeProbeDimension(value: number | undefined, fallback: number): number {
  if (!value || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  return rounded % 2 === 0 ? Math.max(2, rounded) : Math.max(2, rounded + 1);
}

function resolveProbeGeometry(hint?: CapabilityProbeHint): ProbeGeometry {
  const width = normalizeProbeDimension(
    hint?.targetWidth ?? hint?.width,
    DEFAULT_PROBE_WIDTH,
  );
  const height = normalizeProbeDimension(
    hint?.targetHeight ?? hint?.height,
    DEFAULT_PROBE_HEIGHT,
  );
  const rawFps = hint?.targetFps ?? hint?.fps ?? DEFAULT_PROBE_FPS;
  const fps = rawFps > 0 && Number.isFinite(rawFps) ? Math.max(1, Math.round(rawFps)) : DEFAULT_PROBE_FPS;
  const rawBitrate = hint?.bitrateBps;
  const bitrateBps =
    rawBitrate && Number.isFinite(rawBitrate) && rawBitrate > 0
      ? Math.max(100_000, Math.round(rawBitrate))
      : 4_000_000;
  return { width, height, fps, bitrateBps };
}

/** Return ordered WebCodecs codec strings for a codec profile and geometry. */
export function getCandidateCodecStrings(
  profile: 'h264' | 'hevc-main' | 'hevc-main10' | 'av1',
  geometry: { width: number; height: number; fps: number },
): readonly string[] {
  const highThroughput =
    geometry.width * geometry.height > 1920 * 1080 || geometry.fps > 60;
  if (profile === 'h264') {
    if (highThroughput) {
      return [
        'avc1.640034',
        'avc1.640033',
        'avc1.640032',
        'avc1.4d0034',
        'avc1.4d0033',
        'avc1.420033',
      ];
    }
    return geometry.fps > 30
      ? ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a']
      : ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  }
  if (profile === 'av1') {
    if (highThroughput) {
      return [
        'av01.0.17M.08',
        'av01.0.14M.08',
        'av01.0.13M.08',
        'av01.0.12M.08',
        'av01.0.09M.08',
        'av01.0.08M.08',
      ];
    }
    return geometry.fps > 30
      ? ['av01.0.08M.08', 'av01.0.09M.08', 'av01.0.05M.08']
      : ['av01.0.05M.08', 'av01.0.08M.08', 'av01.0.04M.08'];
  }
  if (profile === 'hevc-main') {
    return highThroughput
      ? ['hvc1.1.6.L153.90', 'hvc1.1.6.L150.90', 'hvc1.1.6.L123.90']
      : ['hvc1.1.6.L123.90', 'hvc1.1.6.L120.90', 'hvc1.1.6.L150.90'];
  }
  return highThroughput
    ? ['hvc1.2.4.L153.90', 'hvc1.2.4.L150.90', 'hvc1.2.4.L123.90']
    : ['hvc1.2.4.L123.90', 'hvc1.2.4.L150.90', 'hvc1.2.4.L153.90'];
}

async function isVideoConfigSupported(
  videoEncoder: VideoEncoderStaticLike,
  codec: string,
  geometry: ProbeGeometry,
  hardwareAcceleration: 'no-preference' | 'prefer-hardware' | 'prefer-software',
): Promise<boolean> {
  const probeBitrate = Math.min(geometry.bitrateBps, 40_000_000);
  try {
    const result = await videoEncoder.isConfigSupported({
      codec,
      width: geometry.width,
      height: geometry.height,
      bitrate: probeBitrate,
      framerate: geometry.fps,
      hardwareAcceleration,
    });
    if (result.supported === true) {
      return true;
    }
    // Windows MediaFoundation can reject >1080p60 when framerate is pinned in static
    // probe yet still hardware-encode when framerate is omitted.
    if (hardwareAcceleration === 'prefer-hardware' && geometry.fps > 30) {
      const noFps = await videoEncoder.isConfigSupported({
        codec,
        width: geometry.width,
        height: geometry.height,
        bitrate: probeBitrate,
        hardwareAcceleration,
      });
      return noFps.supported === true;
    }
    return false;
  } catch {
    return false;
  }
}

async function probeCodecCapability(
  videoEncoder: VideoEncoderStaticLike | undefined,
  label: string,
  candidates: readonly string[],
  geometry: ProbeGeometry,
): Promise<CodecCapability> {
  const defaultCodec = candidates[0] ?? '';
  if (!videoEncoder || typeof videoEncoder.isConfigSupported !== 'function') {
    return {
      supported: false,
      hardware: false,
      software: false,
      codecString: defaultCodec,
      reason: 'WebCodecs VideoEncoder API is unavailable.',
    };
  }

  let hardware = false;
  let software = false;
  let matchedCodec = defaultCodec;
  let swFallbackCodec: string | null = null;

  for (const codec of candidates) {
    const hwOk = await isVideoConfigSupported(videoEncoder, codec, geometry, 'prefer-hardware');
    const swOk = await isVideoConfigSupported(videoEncoder, codec, geometry, 'prefer-software');
    if (hwOk) {
      matchedCodec = codec;
      hardware = true;
      software = swOk;
      break;
    }
    if (swOk && swFallbackCodec === null) {
      swFallbackCodec = codec;
      software = true;
    }
  }

  if (!hardware && swFallbackCodec !== null) {
    matchedCodec = swFallbackCodec;
  }

  const supported = hardware || software;
  let reason = `${label} encoding is unavailable in WebCodecs.`;
  if (hardware && software) {
    reason = `${label} supported in hardware and software.`;
  } else if (hardware) {
    reason = `${label} hardware encoding supported.`;
  } else if (software) {
    reason = `${label} software encoding only.`;
  }

  return {
    supported,
    hardware,
    software,
    codecString: matchedCodec,
    reason,
  };
}

function formatGpuAdapterName(adapter: GpuAdapterLike): string {
  const info = adapter.info;
  if (!info) {
    return 'WebGPU Adapter';
  }
  if (info.description && info.description.trim().length > 0) {
    return info.description.trim();
  }
  const parts = [info.vendor, info.architecture, info.device]
    .map((part) => (part ? part.trim() : ''))
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(' ') : 'WebGPU Adapter';
}

async function probeWebGpu(
  gpu: GpuLike | undefined,
): Promise<{ webGpu: boolean; gpuAdapterName: string; gpuIsFallback: boolean }> {
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return { webGpu: false, gpuAdapterName: '', gpuIsFallback: false };
  }
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      return { webGpu: false, gpuAdapterName: '', gpuIsFallback: false };
    }
    const isFallback = Boolean(
      adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter,
    );
    return {
      webGpu: true,
      gpuAdapterName: formatGpuAdapterName(adapter),
      gpuIsFallback: isFallback,
    };
  } catch {
    return { webGpu: false, gpuAdapterName: '', gpuIsFallback: false };
  }
}

async function probeNativeAacEncode(
  audioEncoder: AudioEncoderStaticLike | undefined,
): Promise<boolean> {
  if (!audioEncoder || typeof audioEncoder.isConfigSupported !== 'function') {
    return false;
  }
  try {
    const result = await audioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate: 48_000,
      numberOfChannels: 2,
      bitrate: 128_000,
    });
    return result.supported === true;
  } catch {
    return false;
  }
}

function getDefaultProbeEnv(): CapabilityProbeEnv {
  const scope = globalThis as unknown as CapabilityProbeEnv;
  return {
    navigator: scope.navigator,
    VideoEncoder: scope.VideoEncoder,
    AudioEncoder: scope.AudioEncoder,
    showSaveFilePicker: scope.showSaveFilePicker,
    isSecureContext: scope.isSecureContext,
    WebAssembly: scope.WebAssembly,
  };
}

/**
 * Find the highest-priority BPP candidate that supports WebCodecs hardware encoding
 * for the selected codec (useful when browsers cap >1080p HW encode at 30 fps).
 *
 * @example
 * const hwCandidate = await findHardwareSupportedCandidate(candidates, 'h264');
 */
export async function findHardwareSupportedCandidate(
  candidates: readonly OptimalSettings[],
  codec: CodecChoice,
  env: CapabilityProbeEnv = getDefaultProbeEnv(),
  bitrateBps = 4_000_000,
): Promise<OptimalSettings | null> {
  const videoEncoder = env.VideoEncoder;
  if (!videoEncoder || typeof videoEncoder.isConfigSupported !== 'function') {
    return null;
  }
  const profile = codec === 'hevc' ? 'hevc-main' : codec === 'av1' ? 'av1' : 'h264';
  for (const candidate of candidates) {
    const geometry: ProbeGeometry = {
      width: normalizeProbeDimension(candidate.targetWidth, DEFAULT_PROBE_WIDTH),
      height: normalizeProbeDimension(candidate.targetHeight, DEFAULT_PROBE_HEIGHT),
      fps: candidate.targetFps > 0 ? Math.max(1, Math.round(candidate.targetFps)) : DEFAULT_PROBE_FPS,
      bitrateBps: Math.max(100_000, Math.round(bitrateBps)),
    };
    const strings = getCandidateCodecStrings(profile, geometry);
    for (const codecStr of strings) {
      if (await isVideoConfigSupported(videoEncoder, codecStr, geometry, 'prefer-hardware')) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Negotiate a supported WebCodecs `VideoEncoder` configuration across codec level
 * strings, latency modes, quantizer support, and hardware/software acceleration tiers.
 *
 * @example
 * const cfg = await negotiateEncoderConfig({ codec: 'av1', width: 3840, height: 2160, fps: 60, bitrateBps: 20_000_000, hardwareAcceleration: 'prefer-hardware', bitrateMode: 'variable', allowQuantizer: true });
 */
export async function negotiateEncoderConfig(
  options: {
    codec: CodecChoice;
    width: number;
    height: number;
    fps: number;
    bitrateBps: number;
    hardwareAcceleration: 'prefer-hardware' | 'prefer-software';
    bitrateMode: 'constant' | 'variable';
    allowQuantizer: boolean;
    allowGpuAuto?: boolean;
  },
  env: CapabilityProbeEnv = getDefaultProbeEnv(),
): Promise<NegotiatedEncoderConfig> {
  const videoEncoder = env.VideoEncoder;
  if (!videoEncoder || typeof videoEncoder.isConfigSupported !== 'function') {
    return {
      fullCodecString: undefined,
      hardwareAcceleration: options.hardwareAcceleration,
      latencyMode: 'quality',
      quantizerSupported: false,
      fellBackToSoftware: false,
    };
  }

  const profile = options.codec === 'hevc' ? 'hevc-main' : options.codec === 'av1' ? 'av1' : 'h264';
  const codecStrings = getCandidateCodecStrings(profile, {
    width: options.width,
    height: options.height,
    fps: options.fps,
  });
  const accelOrder: readonly ('prefer-hardware' | 'no-preference' | 'prefer-software')[] =
    options.hardwareAcceleration === 'prefer-hardware' || options.allowGpuAuto
      ? ['prefer-hardware', 'no-preference', 'prefer-software']
      : ['prefer-software', 'no-preference'];
  const latencyOrder: readonly ('quality' | undefined)[] = ['quality', undefined];
  const fpsOrder: readonly (number | undefined)[] = [options.fps, undefined];

  const check = async (cfg: VideoEncoderProbeConfig): Promise<boolean> => {
    try {
      const res = await videoEncoder.isConfigSupported(cfg);
      return res.supported === true;
    } catch {
      return false;
    }
  };

  for (const hwAccel of accelOrder) {
    for (const latencyMode of latencyOrder) {
      for (const fpsCandidate of fpsOrder) {
        for (const codecStr of codecStrings) {
          const supported = await check({
            codec: codecStr,
            width: options.width,
            height: options.height,
            bitrate: options.bitrateBps,
            bitrateMode: options.bitrateMode,
            ...(fpsCandidate !== undefined ? { framerate: fpsCandidate } : {}),
            hardwareAcceleration: hwAccel,
            ...(latencyMode ? { latencyMode } : {}),
          });
          if (!supported) {
            continue;
          }
          const quantizerSupported = options.allowQuantizer
            ? await check({
                codec: codecStr,
                width: options.width,
                height: options.height,
                bitrateMode: 'quantizer',
                ...(fpsCandidate !== undefined ? { framerate: fpsCandidate } : {}),
                hardwareAcceleration: hwAccel,
                ...(latencyMode ? { latencyMode } : {}),
              })
            : false;
          return {
            fullCodecString: codecStr,
            hardwareAcceleration: hwAccel,
            latencyMode,
            quantizerSupported,
            fellBackToSoftware:
              options.hardwareAcceleration === 'prefer-hardware' && hwAccel !== 'prefer-hardware',
            omitFramerate: fpsCandidate === undefined,
          };
        }
      }
    }
  }

  return {
    fullCodecString: codecStrings[0],
    hardwareAcceleration: options.hardwareAcceleration,
    latencyMode: undefined,
    quantizerSupported: false,
    fellBackToSoftware: false,
  };
}

/**
 * Probe browser WebGPU, WebCodecs (H.264, HEVC Main, HEVC Main10, AAC),
 * File System Access API, OPFS, and WebAssembly support.
 *
 * @example
 * const caps = await detectBrowserCapabilities({ targetWidth: 1920, targetHeight: 1080, targetFps: 60 });
 */
export async function detectBrowserCapabilities(
  probeHint?: CapabilityProbeHint,
  env: CapabilityProbeEnv = getDefaultProbeEnv(),
): Promise<BrowserCapabilities> {
  const geometry = resolveProbeGeometry(probeHint);
  const webCodecs =
    typeof env.VideoEncoder !== 'undefined' &&
    typeof env.VideoEncoder.isConfigSupported === 'function';

  const [gpuInfo, h264, hevc, hevcHdr10, av1, nativeAacEncode] = await Promise.all([
    probeWebGpu(env.navigator?.gpu),
    probeCodecCapability(
      env.VideoEncoder,
      'H.264',
      getCandidateCodecStrings('h264', geometry),
      geometry,
    ),
    probeCodecCapability(
      env.VideoEncoder,
      'HEVC Main',
      getCandidateCodecStrings('hevc-main', geometry),
      geometry,
    ),
    probeCodecCapability(
      env.VideoEncoder,
      'HEVC Main10',
      getCandidateCodecStrings('hevc-main10', geometry),
      geometry,
    ),
    probeCodecCapability(
      env.VideoEncoder,
      'AV1 Main',
      getCandidateCodecStrings('av1', geometry),
      geometry,
    ),
    probeNativeAacEncode(env.AudioEncoder),
  ]);

  const fileSystemPicker = typeof env.showSaveFilePicker === 'function';
  const opfs = typeof env.navigator?.storage?.getDirectory === 'function';
  const wasm =
    typeof env.WebAssembly === 'object' &&
    env.WebAssembly !== null &&
    typeof env.WebAssembly.instantiate === 'function';

  return {
    webCodecs,
    webGpu: gpuInfo.webGpu,
    gpuAdapterName: gpuInfo.gpuAdapterName,
    gpuIsFallback: gpuInfo.gpuIsFallback,
    h264,
    hevc,
    hevcHdr10,
    av1,
    nativeAacEncode,
    fileSystemPicker,
    opfs,
    wasm,
  };
}

function tierDisplayLabel(tier: EngineTier): string {
  switch (tier) {
    case 'webcodecs-hw':
      return 'Tier 1: WebCodecs HW';
    case 'webcodecs-sw':
      return 'Tier 2: WebCodecs SW';
    case 'ffmpeg-wasm':
      return 'Tier 3: FFmpeg WASM';
  }
}

/**
 * Resolve the 3-tier execution route, user-facing warnings, and optional WASM downloads
 * for a set of probed browser capabilities and user encoding choices.
 *
 * @example
 * const route = resolveExecutionRoute(caps, { codec: 'hevc', enginePreference: 'auto', reencodeAudio: true });
 */
export function resolveExecutionRoute(
  capabilities: BrowserCapabilities,
  options: RouteResolutionOptions,
): ExecutionRoute {
  const codec = options.codec;
  const preference = options.enginePreference ?? 'auto';
  const selectedCap =
    codec === 'hevc'
      ? capabilities.hevc
      : codec === 'av1'
        ? capabilities.av1
        : capabilities.h264;
  const warnings: string[] = [];
  const requiredDownloads: RouteDownloadRequirement[] = [];

  if (typeof globalThis.isSecureContext === 'boolean' && !globalThis.isSecureContext) {
    warnings.push(
      'Insecure HTTP origin detected: browsers block WebCodecs, WebGPU, Cache Storage, and OPFS outside HTTPS or localhost.',
    );
  }

  let tier: EngineTier;

  if (preference === 'ffmpeg-wasm') {
    tier = 'ffmpeg-wasm';
  } else if (capabilities.webCodecs && selectedCap.hardware) {
    tier = 'webcodecs-hw';
  } else if (capabilities.webCodecs && selectedCap.software) {
    tier = 'webcodecs-sw';
    warnings.push(
      `${codec.toUpperCase()} hardware encoding is unavailable at this geometry; using Tier 2 WebCodecs software encoder.`,
    );
  } else {
    tier = 'ffmpeg-wasm';
    if (!capabilities.webCodecs) {
      warnings.push('WebCodecs is unavailable in this browser; falling back to Tier 3 FFmpeg WASM.');
    } else {
      warnings.push(
        `${codec.toUpperCase()} hardware and software WebCodecs encoders are unavailable; falling back to Tier 3 FFmpeg WASM.`,
      );
    }
  }

  if (tier === 'ffmpeg-wasm') {
    if (codec === 'av1') {
      warnings.push('FFmpeg WASM minimal core does not include SVT-AV1; encoding will use libx265/HEVC instead.');
    }
    if (!capabilities.wasm) {
      warnings.push('WebAssembly is unavailable in this browser; FFmpeg WASM cannot execute.');
    }
    warnings.push(
      'Tier 3 FFmpeg WASM runs on CPU only and has a ~1.5 GB safe browser RAM limit.',
    );
    if (options.fileSizeBytes && options.fileSizeBytes > WASM_SAFE_RAM_BYTES) {
      warnings.push(
        'Input file exceeds ~1.5 GB safe WASM memory guidance; WebCodecs or the native CLI is recommended.',
      );
    }
    requiredDownloads.push({
      id: 'ffmpeg-wasm',
      label: 'FFmpeg WASM Core (Single-Thread)',
      version: '0.12.10',
      sizeMb: 30.85,
      cached: Boolean(options.cacheStatus?.['ffmpeg-wasm']),
      url: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm',
    });
  } else if (options.reencodeAudio && !capabilities.nativeAacEncode) {
    requiredDownloads.push({
      id: 'aac-wasm',
      label: 'Mediabunny AAC Encoder (WASM)',
      version: '1.66.5',
      sizeMb: 1.08,
      cached: Boolean(options.cacheStatus?.['aac-wasm']),
      url: '@mediabunny/aac-encoder',
    });
  }

  if (codec === 'hevc' && !capabilities.hevc.hardware && tier !== 'ffmpeg-wasm') {
    warnings.push('HEVC hardware encode is unavailable in this browser.');
  }

  const unscaled =
    options.targetHeight === undefined ||
    options.srcHeight === undefined ||
    options.targetHeight === options.srcHeight;

  if (
    options.hdr &&
    options.hdr.tenBit &&
    codec === 'hevc' &&
    tier === 'webcodecs-hw' &&
    unscaled &&
    !capabilities.hevcHdr10.hardware
  ) {
    warnings.push(
      'HEVC Main10 (10-bit) hardware profile is unsupported; HDR will be tone-mapped to SDR.',
    );
  }

  if (!capabilities.webGpu) {
    warnings.push('WebGPU is unavailable; frame scaling/tone-mapping will use 2D canvas fallback.');
  } else if (capabilities.gpuIsFallback) {
    warnings.push(
      'WebGPU resolved to a fallback/software adapter; GPU frame processing may be slower.',
    );
  }

  if (!capabilities.opfs) {
    warnings.push(
      'OPFS temporary disk streaming is unavailable; compressed output will buffer in RAM.',
    );
  }

  return {
    tier,
    codec,
    label: tierDisplayLabel(tier),
    warnings,
    requiredDownloads,
    hevcHardwareAvailable: capabilities.hevc.hardware,
    h264HardwareAvailable: capabilities.h264.hardware,
    av1HardwareAvailable: capabilities.av1.hardware,
  };
}
