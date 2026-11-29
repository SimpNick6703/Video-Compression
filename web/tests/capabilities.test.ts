import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  type CapabilityProbeEnv,
  detectBrowserCapabilities,
  findHardwareSupportedCandidate,
  negotiateEncoderConfig,
  resolveExecutionRoute,
} from '../src/core/capabilities.ts';
import { listOptimalCandidates } from '../src/core/planner.ts';
import type { BrowserCapabilities, HdrSource } from '../src/core/types.ts';

function makeEnv(overrides: {
  gpuDescription?: string;
  gpuIsFallback?: boolean;
  legacyFallbackFlag?: boolean;
  gpuNull?: boolean;
  gpuThrows?: boolean;
  h264Hw?: boolean;
  h264Sw?: boolean;
  hevcHw?: boolean;
  hevcSw?: boolean;
  hevc10Hw?: boolean;
  hevc10Sw?: boolean;
  av1Hw?: boolean;
  av1Sw?: boolean;
  noWebCodecs?: boolean;
  nativeAac?: boolean;
  filePicker?: boolean;
  opfs?: boolean;
  wasm?: boolean;
} = {}): CapabilityProbeEnv {
  return {
    navigator: {
      gpu: overrides.gpuNull
        ? {
            requestAdapter: async () => null,
          }
        : overrides.gpuThrows
          ? {
              requestAdapter: async () => {
                throw new Error('WebGPU blocked');
              },
            }
          : {
              requestAdapter: async () => ({
                info: {
                  vendor: 'amd',
                  architecture: 'rdna3',
                  description: overrides.gpuDescription ?? 'AMD Radeon RX 7800 XT',
                  isFallbackAdapter: overrides.gpuIsFallback ?? false,
                },
                isFallbackAdapter: overrides.legacyFallbackFlag ?? false,
              }),
            },
      storage: overrides.opfs === false ? {} : { getDirectory: async () => ({}) },
    },
    VideoEncoder: overrides.noWebCodecs
      ? undefined
      : {
          isConfigSupported: async (cfg) => {
            const isHw = cfg.hardwareAcceleration === 'prefer-hardware';
            if (cfg.codec.startsWith('avc1.')) {
              return { supported: isHw ? (overrides.h264Hw ?? true) : (overrides.h264Sw ?? true) };
            }
            if (cfg.codec.startsWith('hvc1.1.')) {
              return { supported: isHw ? (overrides.hevcHw ?? true) : (overrides.hevcSw ?? false) };
            }
            if (cfg.codec.startsWith('hvc1.2.')) {
              return {
                supported: isHw ? (overrides.hevc10Hw ?? true) : (overrides.hevc10Sw ?? false),
              };
            }
            if (cfg.codec.startsWith('av01.')) {
              return {
                supported: isHw ? (overrides.av1Hw ?? true) : (overrides.av1Sw ?? true),
              };
            }
            return { supported: false };
          },
        },
    AudioEncoder: overrides.noWebCodecs
      ? undefined
      : {
          isConfigSupported: async () => ({ supported: overrides.nativeAac ?? true }),
        },
    showSaveFilePicker: overrides.filePicker === false ? undefined : () => undefined,
    WebAssembly: overrides.wasm === false ? undefined : { instantiate: () => undefined },
  };
}

describe('detectBrowserCapabilities', () => {
  it('detects full desktop hardware capabilities', async () => {
    const caps = await detectBrowserCapabilities(
      { targetWidth: 1920, targetHeight: 1080, targetFps: 60 },
      makeEnv(),
    );

    assert.equal(caps.webCodecs, true);
    assert.equal(caps.webGpu, true);
    assert.equal(caps.gpuAdapterName, 'AMD Radeon RX 7800 XT');
    assert.equal(caps.gpuIsFallback, false);
    assert.equal(caps.h264.hardware, true);
    assert.equal(caps.h264.software, true);
    assert.equal(caps.hevc.hardware, true);
    assert.equal(caps.hevcHdr10.hardware, true);
    assert.equal(caps.nativeAacEncode, true);
    assert.equal(caps.fileSystemPicker, true);
    assert.equal(caps.opfs, true);
    assert.equal(caps.wasm, true);
  });

  it('detects fallback WebGPU adapter via info or legacy property', async () => {
    const caps = await detectBrowserCapabilities(
      undefined,
      makeEnv({ gpuDescription: 'SwiftShader', gpuIsFallback: true }),
    );
    assert.equal(caps.webGpu, true);
    assert.equal(caps.gpuIsFallback, true);

    const legacyCaps = await detectBrowserCapabilities(
      undefined,
      makeEnv({ gpuDescription: 'SwiftShader', legacyFallbackFlag: true }),
    );
    assert.equal(legacyCaps.gpuIsFallback, true);
  });

  it('handles missing WebCodecs, WebGPU errors, and absent storage APIs cleanly', async () => {
    const caps = await detectBrowserCapabilities(
      undefined,
      makeEnv({
        gpuThrows: true,
        noWebCodecs: true,
        filePicker: false,
        opfs: false,
        wasm: false,
      }),
    );

    assert.equal(caps.webCodecs, false);
    assert.equal(caps.webGpu, false);
    assert.equal(caps.gpuAdapterName, '');
    assert.equal(caps.h264.supported, false);
    assert.equal(caps.hevc.supported, false);
    assert.equal(caps.hevcHdr10.supported, false);
    assert.equal(caps.nativeAacEncode, false);
    assert.equal(caps.fileSystemPicker, false);
    assert.equal(caps.opfs, false);
    assert.equal(caps.wasm, false);
  });
});

describe('resolveExecutionRoute', () => {
  const fullCaps: BrowserCapabilities = {
    webCodecs: true,
    webGpu: true,
    gpuAdapterName: 'NVIDIA RTX 4070',
    gpuIsFallback: false,
    h264: {
      supported: true,
      hardware: true,
      software: true,
      codecString: 'avc1.64002a',
      reason: 'H.264 supported in hardware and software.',
    },
    hevc: {
      supported: true,
      hardware: true,
      software: false,
      codecString: 'hvc1.1.6.L123.90',
      reason: 'HEVC Main hardware encoding supported.',
    },
    hevcHdr10: {
      supported: true,
      hardware: true,
      software: false,
      codecString: 'hvc1.2.4.L123.90',
      reason: 'HEVC Main10 hardware encoding supported.',
    },
    av1: {
      supported: true,
      hardware: true,
      software: true,
      codecString: 'av01.0.08M.08',
      reason: 'AV1 Main supported in hardware and software.',
    },
    nativeAacEncode: true,
    fileSystemPicker: true,
    opfs: true,
    wasm: true,
  };

  it('selects Tier 1 WebCodecs HW with zero downloads when native AAC exists', () => {
    const route = resolveExecutionRoute(fullCaps, {
      codec: 'hevc',
      enginePreference: 'auto',
      reencodeAudio: true,
    });

    assert.equal(route.tier, 'webcodecs-hw');
    assert.equal(route.label, 'Tier 1: WebCodecs HW');
    assert.deepEqual(route.requiredDownloads, []);
    assert.deepEqual(route.warnings, []);
    assert.equal(route.hevcHardwareAvailable, true);
    assert.equal(route.h264HardwareAvailable, true);
  });

  it('requests aac-wasm download on Tier 1 when native AAC is absent and audio re-encode is needed', () => {
    const noAacCaps: BrowserCapabilities = { ...fullCaps, nativeAacEncode: false };
    const route = resolveExecutionRoute(noAacCaps, {
      codec: 'h264',
      reencodeAudio: true,
      cacheStatus: { 'aac-wasm': true },
    });

    assert.equal(route.tier, 'webcodecs-hw');
    assert.equal(route.requiredDownloads.length, 1);
    assert.equal(route.requiredDownloads[0].id, 'aac-wasm');
    assert.equal(route.requiredDownloads[0].cached, true);
  });

  it('selects Tier 2 WebCodecs SW when only software WebCodecs exists', () => {
    const swOnlyCaps: BrowserCapabilities = {
      ...fullCaps,
      h264: { ...fullCaps.h264, hardware: false, software: true },
    };
    const route = resolveExecutionRoute(swOnlyCaps, { codec: 'h264' });

    assert.equal(route.tier, 'webcodecs-sw');
    assert.equal(route.label, 'Tier 2: WebCodecs SW');
    assert.ok(route.warnings.some((w) => w.includes('software encoder')));
  });

  it('falls back to Tier 3 FFmpeg WASM when HEVC is unsupported (e.g. Firefox)', () => {
    const firefoxCaps: BrowserCapabilities = {
      ...fullCaps,
      hevc: {
        supported: false,
        hardware: false,
        software: false,
        codecString: 'hvc1.1.6.L123.90',
        reason: 'HEVC Main encoding is unavailable in WebCodecs.',
      },
      hevcHdr10: {
        supported: false,
        hardware: false,
        software: false,
        codecString: 'hvc1.2.4.L123.90',
        reason: 'HEVC Main10 encoding is unavailable in WebCodecs.',
      },
      fileSystemPicker: false,
    };

    const route = resolveExecutionRoute(firefoxCaps, {
      codec: 'hevc',
      fileSizeBytes: 2 * 1024 * 1024 * 1024,
    });

    assert.equal(route.tier, 'ffmpeg-wasm');
    assert.equal(route.label, 'Tier 3: FFmpeg WASM');
    assert.equal(route.hevcHardwareAvailable, false);
    assert.equal(route.h264HardwareAvailable, true);
    assert.equal(route.requiredDownloads.length, 1);
    assert.equal(route.requiredDownloads[0].id, 'ffmpeg-wasm');
    assert.equal(route.requiredDownloads[0].cached, false);
    assert.ok(route.warnings.some((w) => w.includes('1.5 GB')));
    assert.ok(route.warnings.some((w) => w.includes('exceeds')));
  });

  it('honors explicit ffmpeg-wasm preference and emits HDR/WebGPU warnings', () => {
    const hdr: HdrSource = {
      transfer: 'smpte2084',
      tenBit: true,
      hasTransfer: true,
      hasPrimaries: true,
      hasMatrix: true,
    };

    const forced = resolveExecutionRoute(fullCaps, {
      codec: 'h264',
      enginePreference: 'ffmpeg-wasm',
    });
    assert.equal(forced.tier, 'ffmpeg-wasm');

    const hdrWarnCaps: BrowserCapabilities = {
      ...fullCaps,
      webGpu: false,
      hevcHdr10: { ...fullCaps.hevcHdr10, hardware: false },
    };
    const hdrRoute = resolveExecutionRoute(hdrWarnCaps, {
      codec: 'hevc',
      hdr,
      srcHeight: 2160,
      targetHeight: 2160,
    });
    assert.equal(hdrRoute.tier, 'webcodecs-hw');
    assert.ok(hdrRoute.warnings.some((w) => w.includes('Main10')));
    assert.ok(hdrRoute.warnings.some((w) => w.includes('WebGPU is unavailable')));
  });

  it('finds a hardware-supported lower candidate when >1080p60 is capped by browser', async () => {
    const candidates = listOptimalCandidates(100, 47, 3840, 2160, 60);
    const cappedEnv = makeEnv();
    cappedEnv.VideoEncoder = {
      isConfigSupported: async (cfg) => ({
        supported: cfg.hardwareAcceleration === 'prefer-hardware'
          ? cfg.width <= 1920 && cfg.height <= 1080
          : true,
      }),
    };
    const hw = await findHardwareSupportedCandidate(candidates, 'h264', cappedEnv);
    assert.ok(hw !== null);
    assert.equal(hw.targetHeight, 1080);
    assert.equal(hw.targetFps, 60);
  });

  it('negotiates Main-tier AV1 codec strings, drops rejected latencyMode, and falls back when 4K HW rejects', async () => {
    const mockEnv = makeEnv();
    mockEnv.VideoEncoder = {
      isConfigSupported: async (cfg) => {
        // Reject High Tier 'H' AV1, reject latencyMode 'quality' on HW, and reject 4K HW
        if (cfg.codec.includes('H.')) return { supported: false };
        if (cfg.hardwareAcceleration === 'prefer-hardware') {
          return { supported: cfg.width <= 2560 && cfg.latencyMode !== 'quality' };
        }
        return { supported: cfg.bitrateMode !== 'quantizer' };
      },
    };

    const res4k = await negotiateEncoderConfig(
      {
        codec: 'av1',
        width: 3840,
        height: 2160,
        fps: 60,
        bitrateBps: 65_614_000,
        hardwareAcceleration: 'prefer-hardware',
        bitrateMode: 'variable',
        allowQuantizer: true,
      },
      mockEnv,
    );
    assert.ok(res4k.fullCodecString?.endsWith('M.08'));
    assert.equal(res4k.fellBackToSoftware, true);
    assert.equal(res4k.quantizerSupported, false);

    const res1080 = await negotiateEncoderConfig(
      {
        codec: 'av1',
        width: 1920,
        height: 1080,
        fps: 60,
        bitrateBps: 15_000_000,
        hardwareAcceleration: 'prefer-hardware',
        bitrateMode: 'variable',
        allowQuantizer: true,
      },
      mockEnv,
    );
    assert.equal(res1080.hardwareAcceleration, 'prefer-hardware');
    assert.equal(res1080.latencyMode, undefined);
    assert.equal(res1080.fellBackToSoftware, false);
  });

  it('scans past software-only candidates to find a later hardware-supported codec string', async () => {
    const env = makeEnv();
    env.VideoEncoder = {
      isConfigSupported: async (cfg) => {
        if (cfg.hardwareAcceleration === 'prefer-hardware') {
          return { supported: cfg.codec === 'avc1.640032' || cfg.codec === 'av01.0.12M.08' };
        }
        return { supported: true };
      },
    };
    const caps = await detectBrowserCapabilities(
      { targetWidth: 2560, targetHeight: 1440, targetFps: 60 },
      env,
    );
    assert.equal(caps.h264.hardware, true);
    assert.equal(caps.h264.codecString, 'avc1.640032');
    assert.equal(caps.av1.hardware, true);
    assert.equal(caps.av1.codecString, 'av01.0.12M.08');

    const gpuAuto = await negotiateEncoderConfig(
      {
        codec: 'av1',
        width: 2560,
        height: 1440,
        fps: 60,
        bitrateBps: 15_976_000,
        hardwareAcceleration: 'prefer-software',
        bitrateMode: 'variable',
        allowQuantizer: false,
        allowGpuAuto: true,
      },
      {
        ...env,
        VideoEncoder: {
          isConfigSupported: async (cfg) => ({ supported: cfg.hardwareAcceleration === 'no-preference' }),
        },
      },
    );
    assert.equal(gpuAuto.hardwareAcceleration, 'no-preference');
  });

  it('handles MediaFoundation >1080p60 static framerate rejection without losing HW route', async () => {
    const mfQuirkEnv = makeEnv();
    mfQuirkEnv.VideoEncoder = {
      isConfigSupported: async (cfg) => {
        if (cfg.hardwareAcceleration === 'prefer-hardware') {
          // Mimics Windows MediaFoundation rejecting prefer-hardware when framerate > 30 is pinned
          return { supported: cfg.framerate === undefined || cfg.framerate <= 30 };
        }
        return { supported: true };
      },
    };

    const caps = await detectBrowserCapabilities(
      { targetWidth: 2560, targetHeight: 1440, targetFps: 60.31, bitrateBps: 15_976_000 },
      mfQuirkEnv,
    );
    assert.equal(caps.h264.hardware, true);
    assert.equal(caps.av1.hardware, true);

    const negotiated = await negotiateEncoderConfig(
      {
        codec: 'av1',
        width: 2560,
        height: 1440,
        fps: 60,
        bitrateBps: 15_976_000,
        hardwareAcceleration: 'prefer-hardware',
        bitrateMode: 'variable',
        allowQuantizer: false,
      },
      mfQuirkEnv,
    );
    assert.equal(negotiated.hardwareAcceleration, 'prefer-hardware');
    assert.equal(negotiated.omitFramerate, true);
    assert.equal(negotiated.fellBackToSoftware, false);
  });
});
