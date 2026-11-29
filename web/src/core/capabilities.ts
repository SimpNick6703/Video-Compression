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
  bitrate: number;
  framerate: number;
  hardwareAcceleration: 'prefer-hardware' | 'prefer-software';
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
  const fps = rawFps > 0 && Number.isFinite(rawFps) ? rawFps : DEFAULT_PROBE_FPS;
  return { width, height, fps };
}

function getCandidateCodecStrings(
  profile: 'h264' | 'hevc-main' | 'hevc-main10',
  geometry: ProbeGeometry,
): readonly string[] {
  const highThroughput =
    geometry.width * geometry.height > 1920 * 1080 || geometry.fps > 60;
  if (profile === 'h264') {
    if (highThroughput) {
      return ['avc1.640033', 'avc1.640032', 'avc1.4d0033'];
    }
    return geometry.fps > 30
      ? ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a']
      : ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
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
  hardwareAcceleration: 'prefer-hardware' | 'prefer-software',
): Promise<boolean> {
  try {
    const result = await videoEncoder.isConfigSupported({
      codec,
      width: geometry.width,
      height: geometry.height,
      bitrate: 4_000_000,
      framerate: geometry.fps,
      hardwareAcceleration,
    });
    return result.supported === true;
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

  for (const codec of candidates) {
    const hwOk = await isVideoConfigSupported(videoEncoder, codec, geometry, 'prefer-hardware');
    const swOk = await isVideoConfigSupported(videoEncoder, codec, geometry, 'prefer-software');
    if (hwOk || swOk) {
      matchedCodec = codec;
      hardware = hwOk;
      software = swOk;
      break;
    }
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
    WebAssembly: scope.WebAssembly,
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

  const [gpuInfo, h264, hevc, hevcHdr10, nativeAacEncode] = await Promise.all([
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
  const selectedCap = codec === 'hevc' ? capabilities.hevc : capabilities.h264;
  const warnings: string[] = [];
  const requiredDownloads: RouteDownloadRequirement[] = [];

  let tier: EngineTier;

  if (preference === 'ffmpeg-wasm') {
    tier = 'ffmpeg-wasm';
  } else if (capabilities.webCodecs && selectedCap.hardware) {
    tier = 'webcodecs-hw';
  } else if (capabilities.webCodecs && selectedCap.software) {
    tier = 'webcodecs-sw';
    warnings.push(
      `${codec.toUpperCase()} hardware encoding is unavailable; using Tier 2 WebCodecs software encoder.`,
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
      version: '0.12.9',
      sizeMb: 31.2,
      cached: Boolean(options.cacheStatus?.['ffmpeg-wasm']),
      url: 'https://unpkg.com/@ffmpeg/core@0.12.9/dist/esm/ffmpeg-core.wasm',
    });
  } else if (options.reencodeAudio && !capabilities.nativeAacEncode) {
    requiredDownloads.push({
      id: 'aac-wasm',
      label: 'Mediabunny AAC Encoder (WASM)',
      version: '1.66.5',
      sizeMb: 1.1,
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

  if (!capabilities.fileSystemPicker && !capabilities.opfs) {
    warnings.push(
      'Direct disk streaming (File System Access API / OPFS) is unavailable; output will buffer in RAM.',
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
  };
}
