import {
  ALL_FORMATS,
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeAudio,
  type StreamTargetChunk,
  type Target,
  type VideoCodec,
  type VideoEncodingConfig,
} from 'mediabunny';
import { negotiateEncoderConfig } from '../core/capabilities.ts';
import { BITRATE_SAFETY_FACTOR } from '../core/planner.ts';
import {
  QuantizerController,
  computeKeyFrameInterval,
  computeTargetVideoBytes,
  evaluateOvershootBailout,
} from '../core/rate-control.ts';
import type {
  CodecChoice,
  CompressionProgress,
  CompressionResult,
  EnginePreference,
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
  enginePreference?: EnginePreference;
  bitrateMode?: 'variable' | 'constant';
  safetyFactor?: number;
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

type PassOptions = {
  passIndex: 1 | 2;
  bitrateMultiplier: number;
  bitrateMode: 'variable' | 'constant';
  allowQuantizer: boolean;
  enableBailout: boolean;
};

type PassOutcome =
  | { status: 'done'; result: CompressionResult }
  | { status: 'cancelled' }
  | { status: 'bailout'; calibratedFactor: number; projectedVideoBytes: number };

const workerScope = globalThis as unknown as WorkerScopeLike;

const MP4_COPYABLE_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'flac', 'ac3', 'eac3']);
const OPFS_TEMP_PREFIX = 'vc-temp-';
const PROGRESS_THROTTLE_MS = 100;

let activeJobId: string | null = null;
let activeOutput: Output | null = null;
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

function toMediabunnyVideoCodec(codec: CodecChoice): VideoCodec {
  if (codec === 'hevc') return 'hevc';
  if (codec === 'av1') return 'av1';
  return 'avc';
}

function buildQuantizerEncodeOptions(
  codec: CodecChoice,
  quantizer: number,
): VideoEncoderEncodeOptions {
  if (codec === 'hevc') return { hevc: { quantizer } };
  if (codec === 'av1') return { av1: { quantizer } };
  return { avc: { quantizer } };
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

async function createOpfsStreamTarget(tempTag: string): Promise<{
  target: StreamTarget;
  getBlob: () => Promise<Blob>;
  cleanup: () => Promise<void>;
} | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      return null;
    }
    await cleanupOldOpfsTempFiles();
    const root = await navigator.storage.getDirectory();
    const tempName = `${OPFS_TEMP_PREFIX}${tempTag}.mp4`;
    const fileHandle = await root.getFileHandle(tempName, { create: true });
    const writable = await fileHandle.createWritable();
    const target = new StreamTarget(writable as unknown as WritableStream<StreamTargetChunk>, {
      chunked: true,
    });
    return {
      target,
      getBlob: async () => fileHandle.getFile(),
      cleanup: async () => {
        await (writable as unknown as WritableStream<StreamTargetChunk>).abort().catch(() => {});
        await root.removeEntry(tempName).catch(() => {});
      },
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
  const mightTranscodeAudio =
    plan.reencodeAudio || (sourceAudio !== '' && !MP4_COPYABLE_AUDIO_CODECS.has(sourceAudio));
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

async function runWebCodecsPass(req: WorkerStartRequest, pass: PassOptions): Promise<PassOutcome> {
  const { jobId, file, metadata, plan, codec, tier } = req;
  const passStartTime = performance.now();
  let lastProgressAt = 0;

  const fastStart: false | 'in-memory' = plan.targetMb <= 150 ? 'in-memory' : false;
  const outputFormat = new Mp4OutputFormat({ fastStart });

  let target: Target;
  let savedToDisk = false;
  let getOutputBlob: (() => Promise<Blob | null>) | null = null;
  let cleanupTarget: (() => Promise<void>) | null = null;
  let maxBytesWritten = 0;

  let directWritable = pass.passIndex === 1 ? req.saveWritable : undefined;
  if (!directWritable && req.saveFileHandle) {
    try {
      directWritable = await req.saveFileHandle.createWritable();
    } catch {
      directWritable = undefined;
    }
  }

  if (directWritable) {
    const writableRef = directWritable;
    target = new StreamTarget(writableRef, { chunked: true });
    savedToDisk = true;
    getOutputBlob = async () => null;
    cleanupTarget = async () => {
      await writableRef.abort().catch(() => {});
    };
  } else if (plan.targetMb <= 150) {
    const bufferTarget = new BufferTarget();
    target = bufferTarget;
    getOutputBlob = async () =>
      bufferTarget.buffer ? new Blob([bufferTarget.buffer], { type: 'video/mp4' }) : null;
  } else {
    const opfs = await createOpfsStreamTarget(`${jobId}-p${pass.passIndex}`);
    if (opfs) {
      target = opfs.target;
      getOutputBlob = opfs.getBlob;
      cleanupTarget = opfs.cleanup;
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
  activeOutput = output;

  let processor: FrameProcessor | null = null;
  let bailedOut = false;
  let calibratedFactor = 1;
  let projectedVideoBytes = 0;

  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error('No primary video track found in input file.');
    }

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
      if (pass.passIndex === 1 && plan.hdrHandling === 'tonemap' && processor.backend === 'canvas2d') {
        post({
          type: 'warning',
          jobId,
          message: 'WebGPU unavailable; HDR tone-mapping fell back to 2D Canvas.',
        });
      }
    }

    const mediabunnyCodec = toMediabunnyVideoCodec(codec);
    const passBitrateBps = Math.max(100, Math.round(plan.videoBitrateKbps * pass.bitrateMultiplier)) * 1000;
    const targetVideoBytes = computeTargetVideoBytes(plan.targetMb, metadata.durationS, plan.audioKbps);
    const quantizerController = new QuantizerController(codec, metadata.durationS, targetVideoBytes);
    const keyFrameInterval = computeKeyFrameInterval(metadata.durationS);
    const targetFpsRounded = Math.max(1, Math.round(plan.targetFps));

    const negotiated = await negotiateEncoderConfig({
      codec,
      width: plan.targetWidth,
      height: plan.targetHeight,
      fps: targetFpsRounded,
      bitrateBps: passBitrateBps,
      hardwareAcceleration: tier === 'webcodecs-hw' ? 'prefer-hardware' : 'prefer-software',
      bitrateMode: pass.bitrateMode,
      allowQuantizer: pass.allowQuantizer,
      allowGpuAuto: req.enginePreference !== 'ffmpeg-wasm',
    });

    if (pass.passIndex === 1 && negotiated.hardwareAcceleration === 'prefer-software' && tier === 'webcodecs-hw') {
      post({
        type: 'warning',
        jobId,
        message: `Hardware encoder rejected ${plan.targetWidth}x${plan.targetHeight} (${codec.toUpperCase()}); switched to WebCodecs software fallback.`,
      });
    }

    const useQuantizer = pass.allowQuantizer && negotiated.quantizerSupported;
    let activeBitrateMode: VideoEncoderConfig['bitrateMode'] | undefined;
    let encodedVideoBytes = 0;

    const quality = useQuantizer
      ? new Quality({
          quantizer: quantizerController.currentQp(),
          bitrate: passBitrateBps,
          bitrateMode: pass.bitrateMode,
        })
      : new Quality({
          bitrate: passBitrateBps,
          bitrateMode: pass.bitrateMode,
        });

    const hasTransform = Boolean(processor || needsFps);
    const encodingConfig: VideoEncodingConfig = {
      codec: mediabunnyCodec,
      quality,
      keyFrameInterval,
      ...(negotiated.fullCodecString ? { fullCodecString: negotiated.fullCodecString } : {}),
      ...(negotiated.latencyMode ? { latencyMode: negotiated.latencyMode } : {}),
      hardwareAcceleration: negotiated.hardwareAcceleration,
      ...(hasTransform
        ? {
            transform: {
              ...(needsFps ? { frameRate: plan.targetFps } : {}),
              ...(processor
                ? {
                    width: plan.targetWidth,
                    height: plan.targetHeight,
                    fit: 'fill',
                    process: (sample) => processor!.process(sample),
                  }
                : {}),
            },
          }
        : {}),
      onEncoderConfig: (config) => {
        if (!negotiated.omitFramerate) {
          config.framerate = targetFpsRounded;
        }
        activeBitrateMode = config.bitrateMode;
      },
      onEncodedPacket: (packet) => {
        encodedVideoBytes += packet.byteLength;
        if (activeBitrateMode === 'quantizer') {
          quantizerController.update(packet.timestamp, encodedVideoBytes);
        }
        if (pass.enableBailout && !bailedOut) {
          const evalRes = evaluateOvershootBailout(
            packet.timestamp,
            metadata.durationS,
            encodedVideoBytes,
            targetVideoBytes,
          );
          if (evalRes.shouldBail) {
            bailedOut = true;
            calibratedFactor = evalRes.calibratedFactor;
            projectedVideoBytes = evalRes.projectedVideoBytes;
          }
        }
      },
    };

    const videoSource = new VideoSampleSource(encodingConfig);
    const sourceRotation = hasTransform ? 0 : await videoTrack.getRotation();
    output.addVideoTrack(videoSource, { rotation: sourceRotation });

    const audioTrack = plan.audioKbps > 0 ? await input.getPrimaryAudioTrack() : null;
    const sourceAudioCodec = audioTrack ? ((await audioTrack.getCodec())?.toLowerCase() ?? '') : '';
    const canCopyAudio =
      Boolean(audioTrack) &&
      !plan.reencodeAudio &&
      sourceAudioCodec !== '' &&
      MP4_COPYABLE_AUDIO_CODECS.has(sourceAudioCodec);

    let copyAudioSource: EncodedAudioPacketSource | null = null;
    let encodeAudioSource: AudioSampleSource | null = null;

    if (audioTrack && canCopyAudio) {
      copyAudioSource = new EncodedAudioPacketSource(sourceAudioCodec as Parameters<typeof EncodedAudioPacketSource extends new (codec: infer C) => unknown ? (c: C) => void : never>[0]);
      output.addAudioTrack(copyAudioSource);
    } else if (audioTrack) {
      const origChannels = (await audioTrack.getNumberOfChannels()) || 2;
      const origSampleRate = (await audioTrack.getSampleRate()) || 48_000;
      const outChannels = Math.min(2, origChannels);
      encodeAudioSource = new AudioSampleSource({
        codec: 'aac',
        quality: new Quality({ bitrate: plan.audioKbps * 1000 }),
        ...(outChannels !== origChannels ? { transform: { numberOfChannels: outChannels, sampleRate: origSampleRate } } : {}),
      });
      output.addAudioTrack(encodeAudioSource);
    }

    await output.start();

    let latestFps = 0;
    const totalDurationS = metadata.durationS > 0 ? metadata.durationS : 1;

    const pumpVideo = async (): Promise<void> => {
      const videoSink = new VideoSampleSink(videoTrack, {
        hardwareAcceleration: tier === 'webcodecs-hw' ? 'prefer-hardware' : 'prefer-software',
      });
      for await (const sample of videoSink.samples()) {
        try {
          if (cancelRequested || bailedOut) {
            break;
          }
          const encodeOptions =
            activeBitrateMode === 'quantizer'
              ? buildQuantizerEncodeOptions(codec, quantizerController.currentQp())
              : undefined;
          await videoSource.add(sample, encodeOptions);

          const processedTimeS = sample.timestamp + sample.duration;
          const now = performance.now();
          const elapsedMs = now - passStartTime;
          if (processedTimeS > 0 && elapsedMs > 0) {
            latestFps = (processedTimeS * plan.targetFps) / (elapsedMs / 1000);
          }
          if (now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
            lastProgressAt = now;
            const progressRatio = Math.max(0, Math.min(1, processedTimeS / totalDurationS));
            const etaMs =
              progressRatio > 0.02 && progressRatio < 1
                ? (elapsedMs / progressRatio) * (1 - progressRatio)
                : null;
            post({
              type: 'progress',
              jobId,
              progress: {
                stage: progressRatio >= 0.99 ? 'finalizing' : 'encoding',
                percent: Math.round(progressRatio * 1000) / 10,
                fps: Math.round(latestFps * 10) / 10,
                elapsedMs,
                etaMs,
                message:
                  pass.passIndex === 2
                    ? 'Pass 2 (calibrated): Encoding video frames...'
                    : 'Encoding video frames...',
              },
            });
          }
        } finally {
          sample.close();
        }
      }
      if (!cancelRequested && !bailedOut) {
        videoSource.close();
      }
    };

    const pumpAudio = async (): Promise<void> => {
      if (!audioTrack) {
        return;
      }
      if (copyAudioSource) {
        const packetSink = new EncodedPacketSink(audioTrack);
        const decoderConfig = await audioTrack.getDecoderConfig();
        let sentFirst = false;
        for await (const packet of packetSink.packets()) {
          if (cancelRequested || bailedOut) {
            break;
          }
          await copyAudioSource.add(
            packet,
            sentFirst ? undefined : { decoderConfig: decoderConfig ?? undefined },
          );
          sentFirst = true;
        }
        if (!cancelRequested && !bailedOut) {
          copyAudioSource.close();
        }
        return;
      }

      if (encodeAudioSource) {
        const audioSink = new AudioSampleSink(audioTrack);
        for await (const sample of audioSink.samples()) {
          try {
            if (cancelRequested || bailedOut) {
              break;
            }
            await encodeAudioSource.add(sample);
          } finally {
            sample.close();
          }
        }
        if (!cancelRequested && !bailedOut) {
          encodeAudioSource.close();
        }
      }
    };

    await Promise.all([pumpVideo(), pumpAudio()]);

    if (cancelRequested) {
      await output.cancel().catch(() => {});
      await cleanupTarget?.();
      return { status: 'cancelled' };
    }

    if (bailedOut) {
      await output.cancel().catch(() => {});
      await cleanupTarget?.();
      return { status: 'bailout', calibratedFactor, projectedVideoBytes };
    }

    post({
      type: 'progress',
      jobId,
      progress: {
        stage: 'finalizing',
        percent: 99.5,
        fps: Math.round(latestFps * 10) / 10,
        elapsedMs: performance.now() - passStartTime,
        etaMs: null,
        message: 'Finalizing MP4 container...',
      },
    });

    await output.finalize();

    const elapsedMs = performance.now() - passStartTime;
    const outputBlob = getOutputBlob ? await getOutputBlob() : null;
    const outputBytes = outputBlob ? outputBlob.size : maxBytesWritten;
    const targetBytes = Math.floor(plan.targetMb * 1024 * 1024);
    const targetMet = outputBytes <= targetBytes;
    const overshootBytes = Math.max(0, outputBytes - targetBytes);
    const totalFrames = metadata.durationS > 0 ? metadata.durationS * plan.targetFps : 0;
    const avgFps = elapsedMs > 0 && totalFrames > 0 ? totalFrames / (elapsedMs / 1000) : latestFps;
    const appliedSafetyFactor =
      (req.safetyFactor ?? BITRATE_SAFETY_FACTOR) * pass.bitrateMultiplier;

    const result: CompressionResult = {
      outputBlob,
      savedToDisk,
      outputFileName: buildOutputFileName(file.name, plan.targetMb),
      outputBytes,
      elapsedMs,
      avgFps: Math.round(avgFps * 10) / 10,
      tierUsed:
        negotiated.hardwareAcceleration === 'prefer-software'
          ? 'webcodecs-sw'
          : negotiated.hardwareAcceleration === 'prefer-hardware'
            ? 'webcodecs-hw'
            : tier,
      codecUsed: codec,
      hdrHandlingUsed: plan.hdrHandling,
      targetMet,
      overshootBytes,
      appliedSafetyFactor,
      autoCalibrated: pass.passIndex === 2,
    };

    return { status: 'done', result };
  } catch (err) {
    await output.cancel().catch(() => {});
    await cleanupTarget?.();
    throw err;
  } finally {
    if (activeOutput === output) {
      activeOutput = null;
    }
    processor?.dispose();
    input.dispose();
  }
}

async function runWebCodecsJob(req: WorkerStartRequest): Promise<void> {
  const { jobId, metadata, plan } = req;
  const totalStartTime = performance.now();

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
    activeJobId = null;
    post({ type: 'cancelled', jobId });
    return;
  }

  const canRetryStream = !req.saveWritable || Boolean(req.saveFileHandle);
  const initialMode = req.bitrateMode ?? 'variable';
  const allowQuantizerOnPass1 = initialMode === 'variable' && req.safetyFactor === undefined;

  try {
    const pass1 = await runWebCodecsPass(req, {
      passIndex: 1,
      bitrateMultiplier: 1,
      bitrateMode: initialMode,
      allowQuantizer: allowQuantizerOnPass1,
      enableBailout: canRetryStream && initialMode !== 'constant',
    });

    if (pass1.status === 'cancelled') {
      post({ type: 'cancelled', jobId });
      return;
    }

    if (pass1.status === 'done') {
      post({ type: 'done', jobId, result: pass1.result });
      return;
    }

    const projectedMb = (pass1.projectedVideoBytes / (1024 * 1024)).toFixed(1);
    const scalePct = Math.round(pass1.calibratedFactor * 100);
    post({
      type: 'warning',
      jobId,
      message: `Projected rate-control overshoot (~${projectedMb} MB video); auto-calibrating bitrate to ${scalePct}% in CBR mode...`,
    });
    post({
      type: 'progress',
      jobId,
      progress: {
        stage: 'encoding',
        percent: 0,
        fps: 0,
        elapsedMs: performance.now() - totalStartTime,
        etaMs: null,
        message: `Auto-calibrating bitrate (${scalePct}% CBR)...`,
      },
    });

    const pass2 = await runWebCodecsPass(req, {
      passIndex: 2,
      bitrateMultiplier: pass1.calibratedFactor,
      bitrateMode: 'constant',
      allowQuantizer: false,
      enableBailout: false,
    });

    if (pass2.status === 'cancelled') {
      post({ type: 'cancelled', jobId });
      return;
    }

    if (pass2.status === 'done') {
      post({
        type: 'done',
        jobId,
        result: {
          ...pass2.result,
          elapsedMs: performance.now() - totalStartTime,
        },
      });
    }
  } catch (err: unknown) {
    if (cancelRequested) {
      post({ type: 'cancelled', jobId });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    post({ type: 'error', jobId, message });
  } finally {
    activeOutput = null;
    activeJobId = null;
  }
}

workerScope.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const data = event.data;
  if (data.type === 'cancel') {
    if (!data.jobId || data.jobId === activeJobId) {
      cancelRequested = true;
      void activeOutput?.cancel().catch(() => {});
    }
    return;
  }
  if (data.type === 'start') {
    void runWebCodecsJob(data);
  }
});
