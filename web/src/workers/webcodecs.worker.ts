import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  canEncodeAudio,
  type ConversionAudioOptions,
  type ConversionVideoOptions,
  type StreamTargetChunk,
  type Target,
} from 'mediabunny';
import type {
  CodecChoice,
  CompressionProgress,
  CompressionResult,
  EngineTier,
  OptimalPlan,
  VideoMetadata,
} from '../core/types.ts';
import { createFrameProcessor, type FrameProcessor } from '../gpu/webgpu-processor.ts';

export type WorkerFileHandleLike = {
  createWritable: () => Promise<WritableStream<StreamTargetChunk>>;
};

export type WorkerStartRequest = {
  type: 'start';
  jobId: string;
  file: File;
  metadata: VideoMetadata;
  plan: OptimalPlan;
  codec: CodecChoice;
  tier: EngineTier;
  bitrateMode?: 'variable' | 'constant';
  saveFileHandle?: WorkerFileHandleLike;
  saveWritable?: WritableStream<StreamTargetChunk>;
  ffmpegCoreUrls?: { coreURL: string; wasmURL: string };
  nativeAacEncode?: boolean;
};

export type WorkerCancelRequest = {
  type: 'cancel';
  jobId?: string;
};

export type WorkerRequest = WorkerStartRequest | WorkerCancelRequest;

export type WorkerResponse =
  | { type: 'progress'; jobId: string; progress: CompressionProgress }
  | { type: 'warning'; jobId: string; message: string }
  | { type: 'done'; jobId: string; result: CompressionResult }
  | { type: 'cancelled'; jobId: string }
  | { type: 'error'; jobId: string; message: string };

type WorkerScopeLike = {
  postMessage: (message: WorkerResponse) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void) => void;
};

const workerScope = globalThis as unknown as WorkerScopeLike;

const MP4_COPYABLE_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'flac', 'ac3', 'eac3']);
const OPFS_TEMP_PREFIX = 'vc-temp-';
const PROGRESS_THROTTLE_MS = 100;

let activeJobId: string | null = null;
let activeConversion: Conversion | null = null;
let cancelRequested = false;

function post(msg: WorkerResponse): void {
  workerScope.postMessage(msg);
}

function buildOutputFileName(inputName: string, targetMb: number): string {
  const dotIdx = inputName.lastIndexOf('.');
  const base = dotIdx > 0 ? inputName.slice(0, dotIdx) : inputName;
  const tag = Number.isInteger(targetMb) ? String(targetMb) : targetMb.toFixed(1);
  return `${base}_${tag}MB.mp4`;
}

async function cleanupOldOpfsTempFiles(): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      return;
    }
    const root = await navigator.storage.getDirectory();
    const iter = (root as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries;
    if (typeof iter !== 'function') {
      return;
    }
    for await (const [name] of iter.call(root)) {
      if (name.startsWith(OPFS_TEMP_PREFIX) && name.endsWith('.mp4')) {
        await root.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // OPFS cleanup is best-effort
  }
}

async function createOpfsStreamTarget(jobId: string): Promise<{
  target: StreamTarget;
  getBlob: () => Promise<Blob>;
} | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      return null;
    }
    await cleanupOldOpfsTempFiles();
    const root = await navigator.storage.getDirectory();
    const tempName = `${OPFS_TEMP_PREFIX}${jobId}.mp4`;
    const fileHandle = await root.getFileHandle(tempName, { create: true });
    const writable = await fileHandle.createWritable();
    const target = new StreamTarget(writable as unknown as WritableStream<StreamTargetChunk>, {
      chunked: true,
    });
    return {
      target,
      getBlob: async () => fileHandle.getFile(),
    };
  } catch {
    return null;
  }
}

async function ensureAacEncoderIfNeeded(
  plan: OptimalPlan,
  metadata: VideoMetadata,
  nativeAacHint: boolean | undefined,
): Promise<void> {
  if (plan.audioKbps <= 0) {
    return;
  }
  const sourceAudio = metadata.audioCodec.toLowerCase();
  const mightTranscodeAudio = plan.reencodeAudio || (sourceAudio !== '' && !MP4_COPYABLE_AUDIO_CODECS.has(sourceAudio));
  if (!mightTranscodeAudio) {
    return;
  }

  let hasNativeAac = nativeAacHint;
  if (hasNativeAac === undefined) {
    hasNativeAac = await canEncodeAudio('aac', {
      numberOfChannels: 2,
      sampleRate: 48_000,
      quality: new Quality({ bitrate: 128_000 }),
    });
  }
  if (!hasNativeAac) {
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
  }
}

async function runWebCodecsJob(req: WorkerStartRequest): Promise<void> {
  const { jobId, file, metadata, plan, codec, tier } = req;
  const startTime = performance.now();
  let lastProgressAt = 0;

  activeJobId = jobId;
  cancelRequested = false;

  post({
    type: 'progress',
    jobId,
    progress: {
      stage: 'probing',
      percent: 0,
      fps: 0,
      elapsedMs: 0,
      etaMs: null,
      message: 'Preparing WebCodecs pipeline...',
    },
  });

  await ensureAacEncoderIfNeeded(plan, metadata, req.nativeAacEncode);

  if (cancelRequested) {
    post({ type: 'cancelled', jobId });
    return;
  }

  const fastStart: false | 'in-memory' = plan.targetMb <= 150 ? 'in-memory' : false;
  const outputFormat = new Mp4OutputFormat({ fastStart });

  let target: Target;
  let savedToDisk = false;
  let getOutputBlob: (() => Promise<Blob | null>) | null = null;
  let maxBytesWritten = 0;

  let directWritable = req.saveWritable;
  if (!directWritable && req.saveFileHandle) {
    try {
      directWritable = await req.saveFileHandle.createWritable();
    } catch {
      directWritable = undefined;
    }
  }

  if (directWritable) {
    target = new StreamTarget(directWritable, { chunked: true });
    savedToDisk = true;
    getOutputBlob = async () => null;
  } else if (plan.targetMb <= 150) {
    const bufferTarget = new BufferTarget();
    target = bufferTarget;
    getOutputBlob = async () =>
      bufferTarget.buffer ? new Blob([bufferTarget.buffer], { type: 'video/mp4' }) : null;
  } else {
    const opfs = await createOpfsStreamTarget(jobId);
    if (opfs) {
      target = opfs.target;
      getOutputBlob = opfs.getBlob;
    } else {
      const bufferTarget = new BufferTarget();
      target = bufferTarget;
      getOutputBlob = async () =>
        bufferTarget.buffer ? new Blob([bufferTarget.buffer], { type: 'video/mp4' }) : null;
    }
  }

  target.on('write', ({ end }) => {
    if (end > maxBytesWritten) {
      maxBytesWritten = end;
    }
  });

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  const output = new Output({
    format: outputFormat,
    target,
  });

  let processor: FrameProcessor | null = null;

  try {
    const needsScale = metadata.height > 0 ? plan.targetHeight < metadata.height : true;
    const needsTonemap = plan.hdrHandling === 'tonemap';
    const bypassProcess = !needsScale && !needsTonemap;
    const needsFps = metadata.fps > 0 && plan.targetFps < metadata.fps - 0.5;

    if (!bypassProcess) {
      processor = await createFrameProcessor({
        targetWidth: plan.targetWidth,
        targetHeight: plan.targetHeight,
        hdrHandling: plan.hdrHandling,
        hdrTransfer: metadata.hdr?.transfer ?? null,
      });
      if (plan.hdrHandling === 'tonemap' && processor.backend === 'canvas2d') {
        post({
          type: 'warning',
          jobId,
          message: 'WebGPU unavailable; HDR tone-mapping fell back to 2D Canvas.',
        });
      }
    }

    const videoOptions: ConversionVideoOptions = {
      codec: codec === 'hevc' ? 'hevc' : codec === 'av1' ? 'av1' : 'avc',
      quality: new Quality({
        bitrate: Math.max(100, plan.videoBitrateKbps) * 1000,
        bitrateMode: req.bitrateMode ?? 'variable',
      }),
      hardwareAcceleration: tier === 'webcodecs-hw' ? 'prefer-hardware' : 'prefer-software',
      forceTranscode: true,
      ...(needsFps ? { frameRate: plan.targetFps } : {}),
      ...(processor
        ? {
            process: (sample) => processor!.process(sample),
            processedWidth: plan.targetWidth,
            processedHeight: plan.targetHeight,
          }
        : {}),
    };

    let audioOptions: ConversionAudioOptions;
    if (plan.audioKbps <= 0) {
      audioOptions = { discard: true };
    } else if (plan.reencodeAudio) {
      audioOptions = {
        forceTranscode: true,
        codec: 'aac',
        numberOfChannels: 2,
        quality: new Quality({ bitrate: plan.audioKbps * 1000 }),
      };
    } else {
      audioOptions = {};
    }

    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      video: videoOptions,
      audio: audioOptions,
      showWarnings: false,
    });

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks
        .map((d) => `${d.track.type}: ${d.reason}`)
        .join('; ');
      throw new Error(`WebCodecs conversion configuration invalid (${reasons || 'no usable tracks'}).`);
    }

    activeConversion = conversion;

    let latestFps = 0;
    conversion.onProgress = (progress, processedTimeS) => {
      const now = performance.now();
      const elapsedMs = now - startTime;
      if (processedTimeS > 0 && elapsedMs > 0) {
        latestFps = (processedTimeS * plan.targetFps) / (elapsedMs / 1000);
      }
      if (now - lastProgressAt < PROGRESS_THROTTLE_MS && progress < 1) {
        return;
      }
      lastProgressAt = now;

      const clamped = Math.max(0, Math.min(1, progress));
      const etaMs = clamped > 0.02 && clamped < 1 ? (elapsedMs / clamped) * (1 - clamped) : null;
      post({
        type: 'progress',
        jobId,
        progress: {
          stage: clamped >= 0.99 ? 'finalizing' : 'encoding',
          percent: Math.round(clamped * 1000) / 10,
          fps: Math.round(latestFps * 10) / 10,
          elapsedMs,
          etaMs,
          message: clamped >= 0.99 ? 'Finalizing MP4 container...' : 'Encoding video frames...',
        },
      });
    };

    if (cancelRequested) {
      await conversion.cancel();
      post({ type: 'cancelled', jobId });
      return;
    }

    await conversion.execute();

    const elapsedMs = performance.now() - startTime;
    const outputBlob = getOutputBlob ? await getOutputBlob() : null;
    const outputBytes = outputBlob ? outputBlob.size : maxBytesWritten;
    const targetBytes = Math.floor(plan.targetMb * 1024 * 1024);
    const targetMet = outputBytes <= targetBytes;
    const overshootBytes = Math.max(0, outputBytes - targetBytes);
    const totalFrames = metadata.durationS > 0 ? metadata.durationS * plan.targetFps : 0;
    const avgFps = elapsedMs > 0 && totalFrames > 0 ? totalFrames / (elapsedMs / 1000) : latestFps;

    const result: CompressionResult = {
      outputBlob,
      savedToDisk,
      outputFileName: buildOutputFileName(file.name, plan.targetMb),
      outputBytes,
      elapsedMs,
      avgFps: Math.round(avgFps * 10) / 10,
      tierUsed: tier,
      codecUsed: codec,
      hdrHandlingUsed: plan.hdrHandling,
      targetMet,
      overshootBytes,
    };

    post({ type: 'done', jobId, result });
  } catch (err: unknown) {
    if (cancelRequested || err instanceof ConversionCanceledError) {
      post({ type: 'cancelled', jobId });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    post({ type: 'error', jobId, message });
  } finally {
    activeConversion = null;
    activeJobId = null;
    processor?.dispose();
    input.dispose();
  }
}

workerScope.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const data = event.data;
  if (data.type === 'cancel') {
    if (!data.jobId || data.jobId === activeJobId) {
      cancelRequested = true;
      void activeConversion?.cancel();
    }
    return;
  }
  if (data.type === 'start') {
    void runWebCodecsJob(data);
  }
});
