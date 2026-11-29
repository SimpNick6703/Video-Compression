import { ALL_FORMATS, BlobSource, Input, type InputVideoTrack } from 'mediabunny';
import type { HdrSource, HdrTransfer, VideoMetadata } from './types.ts';

const PACKET_SAMPLE_COUNT = 120;
const DEFAULT_FPS = 30;
const DEFAULT_AUDIO_BPS = 128_000;
const HTML_PROBE_TIMEOUT_MS = 2500;

type HtmlProbeDimensions = {
  durationS: number;
  width: number;
  height: number;
};

function mapHdrTransfer(transfer: string | null | undefined): HdrTransfer | null {
  if (transfer === 'pq' || transfer === 'smpte2084') {
    return 'smpte2084';
  }
  if (transfer === 'hlg' || transfer === 'arib-std-b67') {
    return 'arib-std-b67';
  }
  return null;
}

function inferTenBitFromCodecString(codecString: string | undefined, isHdr: boolean): boolean {
  if (!codecString) {
    return isHdr;
  }
  if (/^(?:hvc1|hev1)\.1\./i.test(codecString)) {
    return false;
  }
  if (/^(?:hvc1|hev1)\.2\./i.test(codecString)) {
    return true;
  }
  if (/^(?:av01|vp09)\.[^.]+\.[^.]+\.10/i.test(codecString)) {
    return true;
  }
  return isHdr;
}

async function detectHdrSource(videoTrack: InputVideoTrack): Promise<HdrSource | null> {
  const [colorSpace, hasHdr, decoderConfig] = await Promise.all([
    videoTrack.getColorSpace(),
    videoTrack.hasHighDynamicRange(),
    videoTrack.getDecoderConfig(),
  ]);

  const mappedTransfer = mapHdrTransfer(colorSpace.transfer);
  if (!mappedTransfer && !hasHdr) {
    return null;
  }

  const transfer: HdrTransfer = mappedTransfer ?? 'smpte2084';
  const tenBit = inferTenBitFromCodecString(decoderConfig?.codec, hasHdr || mappedTransfer !== null);

  return {
    transfer,
    tenBit,
    hasTransfer: mappedTransfer !== null,
    hasPrimaries: Boolean(colorSpace.primaries),
    hasMatrix: Boolean(colorSpace.matrix),
  };
}

function extensionFromFileName(fileName: string): string {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === fileName.length - 1) {
    return 'unknown';
  }
  return fileName.slice(dotIdx + 1).toLowerCase();
}

async function probeViaHtmlVideo(file: File): Promise<HtmlProbeDimensions | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;

  try {
    return await new Promise<HtmlProbeDimensions | null>((resolve) => {
      let settled = false;
      const finish = (result: HtmlProbeDimensions | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        video.removeAttribute('src');
        video.load();
        resolve(result);
      };

      const timer = setTimeout(() => finish(null), HTML_PROBE_TIMEOUT_MS);

      video.addEventListener(
        'loadedmetadata',
        () => {
          const durationS = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
          const width = video.videoWidth > 0 ? video.videoWidth : 0;
          const height = video.videoHeight > 0 ? video.videoHeight : 0;
          if (durationS > 0 || (width > 0 && height > 0)) {
            finish({ durationS, width, height });
          } else {
            finish(null);
          }
        },
        { once: true },
      );

      video.addEventListener('error', () => finish(null), { once: true });
      video.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Probe a video File using Mediabunny and return normalized metadata.
 * Falls back to basic container metadata when Mediabunny cannot parse the file.
 */
export async function probeVideoFile(file: File): Promise<VideoMetadata> {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });

  try {
    const format = await input.getFormat();
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error('No video track found in media file.');
    }

    let durationS = await input.getDurationFromMetadata();
    if (!durationS || !Number.isFinite(durationS) || durationS <= 0) {
      durationS = await input.computeDuration();
    }
    if (!Number.isFinite(durationS) || durationS < 0) {
      durationS = 0;
    }

    const displayW = await videoTrack.getDisplayWidth();
    const displayH = await videoTrack.getDisplayHeight();
    const width = displayW > 0 ? Math.round(displayW) : await videoTrack.getCodedWidth();
    const height = displayH > 0 ? Math.round(displayH) : await videoTrack.getCodedHeight();

    const packetStats = await videoTrack.computePacketStats(PACKET_SAMPLE_COUNT);
    const rawRate = packetStats.averagePacketRate;
    const fps =
      Number.isFinite(rawRate) && rawRate > 0 && rawRate <= 240
        ? Math.round(rawRate * 1000) / 1000
        : DEFAULT_FPS;

    const rawVideoCodec = (await videoTrack.getCodec()) ?? (await videoTrack.getInternalCodecId());
    const videoCodec = rawVideoCodec ? String(rawVideoCodec) : 'unknown';

    const hdr = await detectHdrSource(videoTrack);

    const audioTrack = await input.getPrimaryAudioTrack();
    let audioCodec = '';
    let audioKbps = 0;
    if (audioTrack) {
      const rawAudioCodec = (await audioTrack.getCodec()) ?? (await audioTrack.getInternalCodecId());
      audioCodec = rawAudioCodec ? String(rawAudioCodec) : 'unknown';

      let audioBps = (await audioTrack.getAverageBitrate()) ?? (await audioTrack.getBitrate()) ?? 0;
      if (!Number.isFinite(audioBps) || audioBps <= 0) {
        const audioStats = await audioTrack.computePacketStats(PACKET_SAMPLE_COUNT);
        audioBps = Number.isFinite(audioStats.averageBitrate) ? audioStats.averageBitrate : 0;
      }
      if (!Number.isFinite(audioBps) || audioBps <= 0) {
        audioBps = DEFAULT_AUDIO_BPS;
      }
      audioKbps = Math.ceil(audioBps / 1000);
    }

    return {
      fileName: file.name,
      fileSizeBytes: file.size,
      durationS,
      width,
      height,
      fps,
      videoCodec,
      audioCodec,
      audioKbps,
      hdr,
      containerFormat: format.name,
      parsedBy: 'mediabunny',
    };
  } catch {
    const htmlInfo = await probeViaHtmlVideo(file);
    return {
      fileName: file.name,
      fileSizeBytes: file.size,
      durationS: htmlInfo?.durationS ?? 0,
      width: htmlInfo?.width ?? 0,
      height: htmlInfo?.height ?? 0,
      fps: DEFAULT_FPS,
      videoCodec: 'unknown',
      audioCodec: 'unknown',
      audioKbps: 128,
      hdr: null,
      containerFormat: extensionFromFileName(file.name),
      parsedBy: 'fallback',
    };
  } finally {
    input.dispose();
  }
}
