import type {
  CodecChoice,
  CompressionResult,
  HdrSource,
  OptimalPlan,
  VideoMetadata,
} from '../core/types.ts';
import { createCachedBlobUrls, ensureWasmCached } from '../wasm/cache.ts';
import type { WorkerRequest, WorkerResponse, WorkerStartRequest } from './webcodecs.worker.ts';

type FfmpegCoreInstance = {
  ret: number;
  setLogger: (cb: (data: { type: string; message: string }) => void) => void;
  setProgress: (cb: (data: { progress: number; time: number }) => void) => void;
  exec: (...args: string[]) => void;
  reset: () => void;
  FS: {
    mkdir: (path: string) => void;
    mount: (fs: unknown, options: { files: File[] }, mountPoint: string) => void;
    unmount: (mountPoint: string) => void;
    readFile: (path: string) => Uint8Array;
    unlink: (path: string) => void;
    filesystems: {
      WORKERFS: unknown;
    };
  };
};

type CreateFfmpegCoreFn = (options: { mainScriptUrlOrBlob: string }) => Promise<FfmpegCoreInstance>;

type WorkerScopeLike = {
  postMessage: (message: WorkerResponse) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void) => void;
};

const workerScope = globalThis as unknown as WorkerScopeLike;

const WASM_SAFE_TARGET_MB = 1500;
const WASM_WARN_TARGET_MB = 300;
const WASM_WARN_INPUT_BYTES = 1_500_000_000;
const MOUNT_DIR = '/in';
const PROGRESS_THROTTLE_MS = 150;

let activeJobId: string | null = null;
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

function buildTonemapFilters(hdr: HdrSource): string[] {
  let linearize = 'zscale=t=linear:npl=100';
  if (hdr.transfer === 'arib-std-b67') {
    linearize += ':agamma=0';
  }
  if (!hdr.hasTransfer) {
    linearize += `:tin=${hdr.transfer}`;
  }
  if (!hdr.hasPrimaries) {
    linearize += ':pin=bt2020:p=bt2020';
  }
  if (!hdr.hasMatrix) {
    linearize += ':min=bt2020nc';
  }
  return [
    linearize,
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
  ];
}

function buildFfmpegArgs(
  inputPath: string,
  outputPath: string,
  metadata: VideoMetadata,
  plan: OptimalPlan,
  codec: CodecChoice,
  bitrateMode: 'variable' | 'constant',
): string[] {
  const effectiveCodec: 'hevc' | 'h264' = codec === 'h264' ? 'h264' : 'hevc';
  const encoder = effectiveCodec === 'hevc' ? 'libx265' : 'libx264';
  const tag = effectiveCodec === 'hevc' ? 'hvc1' : 'avc1';

  const filters: string[] = [];
  if (metadata.fps > 0 && plan.targetFps < metadata.fps - 0.5) {
    filters.push(`fps=${plan.targetFps}`);
  }
  if (plan.targetHeight > 0 && (metadata.height === 0 || plan.targetHeight < metadata.height)) {
    filters.push(`scale=-2:${plan.targetHeight}:flags=lanczos`);
  }

  const colorTags: string[] = [];
  if (plan.hdrHandling === 'tonemap' && metadata.hdr) {
    filters.push(...buildTonemapFilters(metadata.hdr), 'format=yuv420p');
    colorTags.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
  } else if (plan.hdrHandling === 'keep' && metadata.hdr) {
    if (metadata.hdr.tenBit) {
      filters.push('format=p010le');
      colorTags.push('-profile:v', 'main10');
    }
    colorTags.push(
      '-color_primaries',
      'bt2020',
      '-color_trc',
      metadata.hdr.transfer,
      '-colorspace',
      'bt2020nc',
    );
  } else {
    filters.push('format=yuv420p');
  }

  const bitrateK = Math.max(100, Math.round(plan.videoBitrateKbps));
  const args: string[] = ['-i', inputPath];

  if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }

  args.push('-c:v', encoder, '-preset', 'medium', '-b:v', `${bitrateK}k`);
  if (bitrateMode === 'constant') {
    args.push('-minrate:v', `${bitrateK}k`);
  }
  args.push(
    '-maxrate:v',
    `${bitrateK}k`,
    '-bufsize:v',
    `${bitrateK * 2}k`,
    '-tag:v',
    tag,
    ...colorTags,
    '-map',
    '0:v:0',
  );

  if (plan.audioKbps <= 0) {
    args.push('-an');
  } else if (plan.reencodeAudio) {
    args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', '2');
  } else {
    args.push('-map', '0:a:0?', '-c:a', 'copy');
  }

  args.push('-movflags', '+faststart', '-y', outputPath);
  return args;
}

function parseLogFps(message: string): number | null {
  const match = /\bfps=\s*([0-9]+(?:\.[0-9]+)?)/.exec(message);
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function runFfmpegWasmJob(req: WorkerStartRequest): Promise<void> {
  const { jobId, file, metadata, plan, codec } = req;
  const startTime = performance.now();
  let lastProgressAt = 0;

  activeJobId = jobId;
  cancelRequested = false;

  if (plan.targetMb > WASM_SAFE_TARGET_MB) {
    post({
      type: 'error',
      jobId,
      message: `Target size (${plan.targetMb} MB) exceeds WASM32 ~1.5 GB safe RAM limit.`,
    });
    activeJobId = null;
    return;
  }

  if (
    plan.targetMb > WASM_WARN_TARGET_MB ||
    file.size > WASM_WARN_INPUT_BYTES ||
    (metadata.width >= 3840 && metadata.height >= 2160)
  ) {
    post({
      type: 'warning',
      jobId,
      message:
        'FFmpeg WASM CPU fallback: large target or 4K input approaches the ~1.5 GB safe browser RAM limit.',
    });
  }

  let core: FfmpegCoreInstance | null = null;
  let revokeUrls: (() => void) | null = null;
  let mounted = false;
  const outPath = `vc-out-${jobId}.mp4`;

  try {
    let coreURL: string;
    let wasmURL: string;

    if (req.ffmpegCoreUrls) {
      coreURL = req.ffmpegCoreUrls.coreURL;
      wasmURL = req.ffmpegCoreUrls.wasmURL;
    } else {
      const bundle = await ensureWasmCached('ffmpeg-wasm', (dl) => {
        post({
          type: 'progress',
          jobId,
          progress: {
            stage: 'downloading',
            percent: dl.percent,
            fps: 0,
            elapsedMs: performance.now() - startTime,
            etaMs: null,
            message: dl.fromCache
              ? 'Loading cached FFmpeg WASM core...'
              : `Downloading FFmpeg WASM core (${dl.percent}%)...`,
          },
        });
      });

      const blobUrls = await createCachedBlobUrls(bundle);
      coreURL = blobUrls.coreURL;
      if (!blobUrls.wasmURL) {
        throw new Error('FFmpeg WASM bundle missing core wasm binary.');
      }
      wasmURL = blobUrls.wasmURL;
      revokeUrls = blobUrls.revoke;
    }

    if (cancelRequested) {
      post({ type: 'cancelled', jobId });
      return;
    }

    post({
      type: 'progress',
      jobId,
      progress: {
        stage: 'probing',
        percent: 0,
        fps: 0,
        elapsedMs: performance.now() - startTime,
        etaMs: null,
        message: 'Initializing FFmpeg WASM engine...',
      },
    });

    const coreModule = (await import(/* @vite-ignore */ coreURL)) as { default?: CreateFfmpegCoreFn };
    const createFFmpegCore = coreModule.default;
    if (typeof createFFmpegCore !== 'function') {
      throw new Error('FFmpeg WASM core module did not export createFFmpegCore.');
    }
    const encodedHash = btoa(JSON.stringify({ wasmURL, workerURL: coreURL }));
    core = await createFFmpegCore({
      mainScriptUrlOrBlob: `${coreURL}#${encodedHash}`,
    });

    if (cancelRequested) {
      post({ type: 'cancelled', jobId });
      return;
    }

    try {
      core.FS.mkdir(MOUNT_DIR);
    } catch {
      // Directory may already exist
    }
    core.FS.mount(core.FS.filesystems.WORKERFS, { files: [file] }, MOUNT_DIR);
    mounted = true;

    let latestFps = 0;
    const recentLogs: string[] = [];

    core.setLogger(({ message }) => {
      if (message) {
        recentLogs.push(message);
        if (recentLogs.length > 25) {
          recentLogs.shift();
        }
        const parsedFps = parseLogFps(message);
        if (parsedFps !== null) {
          latestFps = parsedFps;
        }
      }
    });

    core.setProgress(({ progress, time }) => {
      const now = performance.now();
      if (now - lastProgressAt < PROGRESS_THROTTLE_MS && progress < 1) {
        return;
      }
      lastProgressAt = now;

      let fraction = Number.isFinite(progress) ? progress : 0;
      if ((fraction <= 0 || fraction > 1) && metadata.durationS > 0 && time > 0) {
        fraction = time / 1_000_000 / metadata.durationS;
      }
      const clamped = Math.max(0, Math.min(1, fraction));
      const elapsedMs = now - startTime;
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
          message: clamped >= 0.99 ? 'Finalizing MP4 output...' : 'Encoding via FFmpeg WASM (CPU)...',
        },
      });
    });

    const inputPath = `${MOUNT_DIR}/${file.name}`;
    const args = buildFfmpegArgs(
      inputPath,
      outPath,
      metadata,
      plan,
      codec,
      req.bitrateMode ?? 'variable',
    );

    core.exec('-nostdin', '-y', ...args);
    const exitCode = core.ret;
    core.reset();
    if (cancelRequested) {
      post({ type: 'cancelled', jobId });
      return;
    }
    if (exitCode !== 0) {
      const tail = recentLogs.slice(-5).join(' | ');
      throw new Error(`FFmpeg WASM exited with code ${exitCode}${tail ? `: ${tail}` : ''}`);
    }

    const bytes = core.FS.readFile(outPath);
    const copiedBytes = new Uint8Array(bytes.byteLength);
    copiedBytes.set(bytes);
    const outputBlob = new Blob([copiedBytes.buffer], { type: 'video/mp4' });

    let savedToDisk = false;
    let directWritable = req.saveWritable;
    if (!directWritable && req.saveFileHandle) {
      try {
        directWritable = await req.saveFileHandle.createWritable();
      } catch {
        directWritable = undefined;
      }
    }
    if (directWritable) {
      const writer = directWritable.getWriter();
      try {
        await writer.write({ type: 'write', data: copiedBytes, position: 0 });
        await writer.close();
        savedToDisk = true;
      } catch {
        await writer.abort().catch(() => {});
      }
    }

    const elapsedMs = performance.now() - startTime;
    const outputBytes = outputBlob.size;
    const targetBytes = Math.floor(plan.targetMb * 1024 * 1024);
    const totalFrames = metadata.durationS > 0 ? metadata.durationS * plan.targetFps : 0;
    const avgFps = elapsedMs > 0 && totalFrames > 0 ? totalFrames / (elapsedMs / 1000) : latestFps;

    const result: CompressionResult = {
      outputBlob: savedToDisk ? null : outputBlob,
      savedToDisk,
      outputFileName: buildOutputFileName(file.name, plan.targetMb),
      outputBytes,
      elapsedMs,
      avgFps: Math.round(avgFps * 10) / 10,
      tierUsed: 'ffmpeg-wasm',
      codecUsed: codec === 'h264' ? 'h264' : 'hevc',
      hdrHandlingUsed: plan.hdrHandling,
      targetMet: outputBytes <= targetBytes,
      overshootBytes: Math.max(0, outputBytes - targetBytes),
    };

    post({ type: 'done', jobId, result });
  } catch (err: unknown) {
    if (cancelRequested) {
      post({ type: 'cancelled', jobId });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    post({ type: 'error', jobId, message });
  } finally {
    try {
      core?.FS.unlink(outPath);
    } catch {
      // Ignore cleanup errors
    }
    if (mounted) {
      try {
        core?.FS.unmount(MOUNT_DIR);
      } catch {
        // Ignore unmount errors
      }
    }
    revokeUrls?.();
    activeJobId = null;
  }
}

workerScope.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const data = event.data;
  if (data.type === 'cancel') {
    if (!data.jobId || data.jobId === activeJobId) {
      cancelRequested = true;
    }
    return;
  }
  if (data.type === 'start') {
    void runFfmpegWasmJob(data);
  }
});
