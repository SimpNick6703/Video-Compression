/** Target video codec family supported by the browser compressor. */
export type CodecChoice = 'hevc' | 'h264' | 'av1';

/** Active execution tier selected for compression. */
export type EngineTier = 'webcodecs-hw' | 'webcodecs-sw' | 'ffmpeg-wasm';

/** User-selectable engine routing preference. */
export type EnginePreference = 'auto' | 'ffmpeg-wasm';

/** Supported HDR transfer characteristics (PQ and HLG). */
export type HdrTransfer = 'smpte2084' | 'arib-std-b67';

/** Color metadata describing an HDR source video stream. */
export type HdrSource = {
  transfer: HdrTransfer;
  tenBit: boolean;
  hasTransfer: boolean;
  hasPrimaries: boolean;
  hasMatrix: boolean;
};

/** How HDR frames are handled during compression. */
export type HdrHandling = 'sdr' | 'keep' | 'tonemap';

/** Probed metadata for an input video file. */
export type VideoMetadata = {
  fileName: string;
  fileSizeBytes: number;
  durationS: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string;
  audioKbps: number;
  hdr: HdrSource | null;
  containerFormat: string;
  parsedBy: 'mediabunny' | 'fallback';
};

/** Computed compression target parameters for a source video. */
export type OptimalPlan = {
  targetMb: number;
  targetHeight: number;
  targetWidth: number;
  targetFps: number;
  bpp: number;
  audioKbps: number;
  reencodeAudio: boolean;
  videoBitrateKbps: number;
  hdrHandling: HdrHandling;
  alreadyWithinTarget: boolean;
};

/** Hardware and software encoding support for a specific codec profile. */
export type CodecCapability = {
  supported: boolean;
  hardware: boolean;
  software: boolean;
  codecString: string;
  reason: string;
};

/** Summary of probed browser media, GPU, and storage capabilities. */
export type BrowserCapabilities = {
  webCodecs: boolean;
  webGpu: boolean;
  gpuAdapterName: string;
  gpuIsFallback: boolean;
  h264: CodecCapability;
  hevc: CodecCapability;
  hevcHdr10: CodecCapability;
  av1: CodecCapability;
  nativeAacEncode: boolean;
  fileSystemPicker: boolean;
  opfs: boolean;
  wasm: boolean;
};

/** Optional runtime download required before executing a route. */
export type RouteDownloadRequirement = {
  id: 'aac-wasm' | 'ffmpeg-wasm';
  label: string;
  version: string;
  sizeMb: number;
  cached: boolean;
  url: string;
};

/** Resolved execution route, warnings, and optional runtime downloads. */
export type ExecutionRoute = {
  tier: EngineTier;
  codec: CodecChoice;
  label: string;
  warnings: string[];
  requiredDownloads: RouteDownloadRequirement[];
  hevcHardwareAvailable: boolean;
  h264HardwareAvailable: boolean;
  av1HardwareAvailable: boolean;
};

/** Live progress update emitted during probing, download, or encoding. */
export type CompressionProgress = {
  stage: 'probing' | 'downloading' | 'encoding' | 'finalizing';
  percent: number;
  fps: number;
  elapsedMs: number;
  etaMs: number | null;
  message: string;
};

/** Final outcome and metrics from a completed compression job. */
export type CompressionResult = {
  outputBlob: Blob | null;
  savedToDisk: boolean;
  outputFileName: string;
  outputBytes: number;
  elapsedMs: number;
  avgFps: number;
  tierUsed: EngineTier;
  codecUsed: CodecChoice;
  hdrHandlingUsed: HdrHandling;
  targetMet: boolean;
  overshootBytes: number;
  appliedSafetyFactor?: number;
  autoCalibrated?: boolean;
};
