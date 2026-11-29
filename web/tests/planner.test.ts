import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AUDIO_MAX_TARGET_SHARE,
  AUDIO_REENCODE_KBPS,
  AUDIO_REENCODE_MIN_KBPS,
  BITRATE_SAFETY_FACTOR,
  FPS_LADDER,
  HEIGHT_LADDER,
  LOSSLESS_AUDIO_CODECS,
  MB_TO_BITS,
  MB_TO_BYTES,
  MIN_BPP,
  calculateVideoBitrate,
  formatOutputFileName,
  getOptimalSettings,
  planAudio,
  planCompression,
  resolveHdrHandling,
} from '../src/core/planner.ts';
import type { HdrSource, VideoMetadata } from '../src/core/types.ts';

const HDR_PQ: HdrSource = {
  transfer: 'smpte2084',
  tenBit: true,
  hasTransfer: true,
  hasPrimaries: true,
  hasMatrix: true,
};

const HDR_HLG: HdrSource = {
  transfer: 'arib-std-b67',
  tenBit: true,
  hasTransfer: true,
  hasPrimaries: true,
  hasMatrix: true,
};

describe('planner constants', () => {
  it('matches Python core.py constants', () => {
    assert.equal(MB_TO_BYTES, 1048576);
    assert.equal(MB_TO_BITS, 8388608);
    assert.equal(BITRATE_SAFETY_FACTOR, 0.9);
    assert.equal(MIN_BPP, 0.04);
    assert.equal(AUDIO_REENCODE_KBPS, 128);
    assert.equal(AUDIO_REENCODE_MIN_KBPS, 160);
    assert.equal(AUDIO_MAX_TARGET_SHARE, 0.1);
    assert.deepEqual(LOSSLESS_AUDIO_CODECS, [
      'flac',
      'alac',
      'truehd',
      'mlp',
      'wavpack',
      'tta',
      'ape',
    ]);
    assert.deepEqual(HEIGHT_LADDER, [2160, 1440, 1080, 720]);
    assert.deepEqual(FPS_LADDER, [120, 90, 60]);
  });
});

describe('calculateVideoBitrate', () => {
  it('computes single-pass bitrate with audio subtraction and 0.90 safety factor', () => {
    // 50 MB over 60 s with 128 kbps audio -> floor(((50 - 0.91552734375) * 8388608 / 60 / 1000) * 0.90) = 6176
    assert.equal(calculateVideoBitrate(50, 60, 128), 6176);
  });

  it('supports tighter retry safety factors', () => {
    assert.equal(calculateVideoBitrate(50, 60, 128, 0.8), 5490);
  });

  it('floors video budget at 0.5 MB when audio exceeds target size', () => {
    const kbps = calculateVideoBitrate(1, 60, 320);
    assert.equal(kbps, Math.floor(((0.5 * MB_TO_BITS) / 60 / 1000) * 0.9));
  });

  it('returns 0 for non-positive duration or target', () => {
    assert.equal(calculateVideoBitrate(50, 0, 128), 0);
    assert.equal(calculateVideoBitrate(0, 60, 128), 0);
  });
});

describe('planAudio', () => {
  it('copies lossy audio within 10% of target budget', () => {
    assert.deepEqual(planAudio('aac', 192, 110, 183), {
      audioKbps: 192,
      reencodeAudio: false,
    });
    assert.deepEqual(planAudio('ac3', 384, 110, 183), {
      audioKbps: 384,
      reencodeAudio: false,
    });
  });

  it('re-encodes lossy audio over 160 kbps when it exceeds 10% of target', () => {
    assert.deepEqual(planAudio('aac', 192, 20, 183), {
      audioKbps: 128,
      reencodeAudio: true,
    });
  });

  it('copies lossy audio at or below 160 kbps even over 10% share', () => {
    assert.deepEqual(planAudio('aac', 160, 8, 183), {
      audioKbps: 160,
      reencodeAudio: false,
    });
  });

  it('re-encodes lossless PCM and FLAC codecs regardless of target share', () => {
    assert.deepEqual(planAudio('pcm_s16le', 1536, 1024, 60), {
      audioKbps: 128,
      reencodeAudio: true,
    });
    assert.deepEqual(planAudio('flac', 900, 1024, 60), {
      audioKbps: 128,
      reencodeAudio: true,
    });
  });

  it('copies when AAC encoding or source decoding is unavailable', () => {
    assert.deepEqual(planAudio('alac', 1461, 5, 24, { canDecodeSource: false }), {
      audioKbps: 1461,
      reencodeAudio: false,
    });
    assert.deepEqual(planAudio('flac', 900, 5, 60, { canEncodeAac: false }), {
      audioKbps: 900,
      reencodeAudio: false,
    });
  });

  it('returns zero audio for silent streams', () => {
    assert.deepEqual(planAudio('', 0, 100, 60), {
      audioKbps: 0,
      reencodeAudio: false,
    });
  });
});

describe('getOptimalSettings', () => {
  it('never upscales resolution or frame rate', () => {
    const res = getOptimalSettings(500, 30, 1280, 720, 30);
    assert.equal(res.targetHeight, 720);
    assert.equal(res.targetWidth, 1280);
    assert.equal(res.targetFps, 30);
    assert.ok(res.bpp >= MIN_BPP);
  });

  it('prioritizes 60+ fps and picks highest pixel throughput above MIN_BPP', () => {
    // 4K 120fps 30s @ 50MB -> 1440p90 passes >= 0.04 BPP with highest throughput
    const res = getOptimalSettings(50, 30, 3840, 2160, 120);
    assert.equal(res.targetHeight, 1440);
    assert.equal(res.targetWidth, 2560);
    assert.equal(res.targetFps, 90);
    assert.ok(res.bpp >= MIN_BPP);
  });

  it('falls back to smallest valid config when no candidate reaches MIN_BPP', () => {
    const res = getOptimalSettings(20, 180, 1920, 1080, 60);
    assert.equal(res.targetHeight, 720);
    assert.equal(res.targetWidth, 1280);
    assert.equal(res.targetFps, 60);
    assert.ok(res.bpp < MIN_BPP);
  });

  it('preserves non-ladder source height when BPP floor is met and produces even width on scale', () => {
    const nativeRes = getOptimalSettings(100, 30, 1600, 900, 60);
    assert.equal(nativeRes.targetHeight, 900);
    assert.equal(nativeRes.targetWidth, 1600);
    assert.equal(nativeRes.targetFps, 60);

    // 1000x1000 scaled to 720 -> 720x720 (even); 1500x1000 -> 720 -> 1080
    const oddRatio = getOptimalSettings(20, 180, 1921, 1080, 60);
    assert.equal(oddRatio.targetWidth % 2, 0);
  });
});

describe('resolveHdrHandling', () => {
  it('returns sdr when source is not HDR', () => {
    assert.equal(resolveHdrHandling(null, 'hevc', 'webcodecs-hw', 2160, 2160), 'sdr');
  });

  it('keeps 10-bit HDR only when unscaled + hevc + webcodecs-hw', () => {
    assert.equal(resolveHdrHandling(HDR_PQ, 'hevc', 'webcodecs-hw', 2160, 2160), 'keep');
    assert.equal(resolveHdrHandling(HDR_HLG, 'hevc', 'webcodecs-hw', 1080, 1080), 'keep');
  });

  it('tone-maps HDR to SDR whenever downscaled even with HW HEVC', () => {
    assert.equal(resolveHdrHandling(HDR_PQ, 'hevc', 'webcodecs-hw', 1440, 2160), 'tonemap');
    assert.equal(resolveHdrHandling(HDR_HLG, 'hevc', 'webcodecs-hw', 720, 1080), 'tonemap');
  });

  it('tone-maps HDR for H.264, WebCodecs SW, or default FFmpeg WASM', () => {
    assert.equal(resolveHdrHandling(HDR_PQ, 'h264', 'webcodecs-hw', 2160, 2160), 'tonemap');
    assert.equal(resolveHdrHandling(HDR_PQ, 'hevc', 'webcodecs-sw', 2160, 2160), 'tonemap');
    assert.equal(resolveHdrHandling(HDR_PQ, 'hevc', 'ffmpeg-wasm', 2160, 2160), 'tonemap');
  });

  it('allows keeping HDR in FFmpeg WASM only when explicitly requested and unscaled', () => {
    assert.equal(
      resolveHdrHandling(HDR_PQ, 'hevc', 'ffmpeg-wasm', 2160, 2160, { allowWasm10Bit: true }),
      'keep',
    );
    assert.equal(
      resolveHdrHandling(HDR_PQ, 'hevc', 'ffmpeg-wasm', 1080, 2160, { allowWasm10Bit: true }),
      'tonemap',
    );
  });

  it('tone-maps 10-bit HDR when HEVC Main10 hardware support is missing', () => {
    assert.equal(
      resolveHdrHandling(HDR_PQ, 'hevc', 'webcodecs-hw', 2160, 2160, {
        hdr10HardwareSupported: false,
      }),
      'tonemap',
    );
  });
});

describe('planCompression and formatOutputFileName', () => {
  it('builds a full OptimalPlan and detects already-within-target files', () => {
    const meta: VideoMetadata = {
      fileName: 'capture.mov',
      fileSizeBytes: 18 * MB_TO_BYTES,
      durationS: 30,
      width: 1920,
      height: 1080,
      fps: 60,
      videoCodec: 'h264',
      audioCodec: 'pcm_s16le',
      audioKbps: 1536,
      hdr: null,
      containerFormat: 'mov',
      parsedBy: 'mediabunny',
    };

    const planWithin = planCompression(meta, 20, {
      codec: 'hevc',
      tier: 'webcodecs-hw',
    });
    assert.equal(planWithin.alreadyWithinTarget, true);
    assert.equal(planWithin.reencodeAudio, true);
    assert.equal(planWithin.audioKbps, 128);
    assert.equal(planWithin.hdrHandling, 'sdr');

    const planOver = planCompression(meta, 10, {
      codec: 'hevc',
      tier: 'webcodecs-hw',
    });
    assert.equal(planOver.alreadyWithinTarget, false);
    assert.ok(planOver.videoBitrateKbps > 0);
  });

  it('formats output file names with MB suffix', () => {
    assert.equal(formatOutputFileName('gameplay.mkv', 50), 'gameplay_50MB.mp4');
    assert.equal(formatOutputFileName('clip', 20), 'clip_20MB.mp4');
  });
});
