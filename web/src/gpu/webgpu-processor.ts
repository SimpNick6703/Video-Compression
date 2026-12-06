import type { VideoSample } from 'mediabunny';
import type { HdrHandling, HdrTransfer } from '../core/types.ts';

export type FrameProcessorOptions = {
  targetWidth: number;
  targetHeight: number;
  hdrHandling: HdrHandling;
  hdrTransfer?: HdrTransfer | null;
};

export type FrameProcessor = {
  readonly backend: 'webgpu' | 'canvas2d';
  process: (sampleOrFrame: VideoSample | VideoFrame) => Promise<VideoFrame>;
  dispose: () => void;
};

type GpuAdapterInfoLike = {
  isFallbackAdapter?: boolean;
};

type GpuAdapterLike = {
  isFallbackAdapter?: boolean;
  info?: GpuAdapterInfoLike;
  requestDevice: () => Promise<GpuDeviceLike>;
};

type GpuNavigatorLike = {
  gpu?: {
    requestAdapter: () => Promise<GpuAdapterLike | null>;
    getPreferredCanvasFormat?: () => string;
  };
};

type GpuTextureViewLike = object;

type GpuTextureLike = {
  createView: () => GpuTextureViewLike;
  destroy: () => void;
};

type GpuBufferLike = {
  destroy: () => void;
};

type GpuSamplerLike = object;
type GpuShaderModuleLike = object;
type GpuBindGroupLayoutLike = object;
type GpuBindGroupLike = object;

type GpuRenderPipelineLike = {
  getBindGroupLayout: (index: number) => GpuBindGroupLayoutLike;
};

type GpuRenderPassEncoderLike = {
  setPipeline: (pipeline: GpuRenderPipelineLike) => void;
  setBindGroup: (index: number, bindGroup: GpuBindGroupLike) => void;
  draw: (vertexCount: number) => void;
  end: () => void;
};

type GpuCommandEncoderLike = {
  beginRenderPass: (descriptor: {
    colorAttachments: Array<{
      view: GpuTextureViewLike;
      loadOp: 'clear' | 'load';
      storeOp: 'store' | 'discard';
      clearValue?: { r: number; g: number; b: number; a: number };
    }>;
  }) => GpuRenderPassEncoderLike;
  finish: () => object;
};

type GpuDeviceLike = {
  createShaderModule: (descriptor: { code: string }) => GpuShaderModuleLike;
  createSampler: (descriptor: {
    magFilter: 'nearest' | 'linear';
    minFilter: 'nearest' | 'linear';
    addressModeU?: 'clamp-to-edge';
    addressModeV?: 'clamp-to-edge';
  }) => GpuSamplerLike;
  createBuffer: (descriptor: { size: number; usage: number }) => GpuBufferLike;
  createTexture: (descriptor: {
    size: { width: number; height: number };
    format: string;
    usage: number;
  }) => GpuTextureLike;
  createRenderPipeline: (descriptor: {
    layout: 'auto';
    vertex: { module: GpuShaderModuleLike; entryPoint: string };
    fragment: {
      module: GpuShaderModuleLike;
      entryPoint: string;
      targets: Array<{ format: string }>;
    };
    primitive: { topology: 'triangle-list' };
  }) => GpuRenderPipelineLike;
  createBindGroup: (descriptor: {
    layout: GpuBindGroupLayoutLike;
    entries: Array<{ binding: number; resource: object }>;
  }) => GpuBindGroupLike;
  importExternalTexture: (descriptor: { source: VideoFrame }) => object;
  createCommandEncoder: () => GpuCommandEncoderLike;
  queue: {
    writeBuffer: (buffer: GpuBufferLike, bufferOffset: number, data: BufferSource) => void;
    submit: (commandBuffers: object[]) => void;
  };
  destroy: () => void;
};

type GpuCanvasContextLike = {
  configure: (config: { device: GpuDeviceLike; format: string; alphaMode?: 'opaque' | 'premultiplied' }) => void;
  getCurrentTexture: () => GpuTextureLike;
};

const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;

const FULLSCREEN_VERTEX_WGSL = /* wgsl */ `
struct VertexOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VertexOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );
  let p = positions[vid];
  var out: VertexOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = vec2f(p.x * 0.5 + 0.5, 1.0 - (p.y * 0.5 + 0.5));
  return out;
}
`;

const TONEMAP_WGSL = /* wgsl */ `
${FULLSCREEN_VERTEX_WGSL}

struct HdrUniforms {
  transferMode: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var extTex: texture_external;
@group(0) @binding(2) var<uniform> hdrParams: HdrUniforms;

fn pqToLinear(v: vec3f) -> vec3f {
  let m1 = 0.1593017578125;
  let m2 = 78.84375;
  let c1 = 0.8359375;
  let c2 = 18.8515625;
  let c3 = 18.6875;

  let n = clamp(v, vec3f(0.0), vec3f(1.0));
  let np = pow(n, vec3f(1.0 / m2));
  let num = max(np - vec3f(c1), vec3f(0.0));
  let den = max(vec3f(c2) - vec3f(c3) * np, vec3f(1e-6));
  let luminanceNorm = pow(num / den, vec3f(1.0 / m1));
  return luminanceNorm * 100.0;
}

fn hlgChannelToLinear(e: f32) -> f32 {
  let a = 0.17883277;
  let b = 0.28466892;
  let c = 0.55991073;
  let x = clamp(e, 0.0, 1.0);
  if (x <= 0.5) {
    return (x * x) / 3.0;
  }
  return (exp((x - c) / a) + b) / 12.0;
}

fn hlgToLinear(v: vec3f) -> vec3f {
  return vec3f(
    hlgChannelToLinear(v.r),
    hlgChannelToLinear(v.g),
    hlgChannelToLinear(v.b)
  ) * 10.0;
}

fn bt2020ToBt709(c: vec3f) -> vec3f {
  let r = 1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b;
  let g = -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b;
  let b = -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b;
  return max(vec3f(r, g, b), vec3f(0.0));
}

fn hablePartial(x: vec3f) -> vec3f {
  let a = 0.15;
  let b = 0.50;
  let c = 0.10;
  let d = 0.20;
  let e = 0.02;
  let f = 0.30;
  return ((x * (a * x + c * b) + d * e) / (x * (a * x + b) + d * f)) - e / f;
}

fn bt709OetfChannel(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  if (x < 0.018) {
    return 4.5 * x;
  }
  return 1.099 * pow(x, 0.45) - 0.099;
}

fn bt709Oetf(c: vec3f) -> vec3f {
  return vec3f(
    bt709OetfChannel(c.r),
    bt709OetfChannel(c.g),
    bt709OetfChannel(c.b)
  );
}

@fragment
fn fsTonemap(in: VertexOut) -> @location(0) vec4f {
  let encoded = textureSampleBaseClampToEdge(extTex, srcSampler, in.uv).rgb;
  var linear2020: vec3f;
  if (hdrParams.transferMode == 1u) {
    linear2020 = hlgToLinear(encoded);
  } else {
    linear2020 = pqToLinear(encoded);
  }
  let linear709 = bt2020ToBt709(linear2020);
  let whiteScale = hablePartial(vec3f(11.2));
  let mapped = clamp(hablePartial(linear709) / whiteScale, vec3f(0.0), vec3f(1.0));
  let sdr = bt709Oetf(mapped);
  return vec4f(clamp(sdr, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

const LANCZOS_COMMON_WGSL = /* wgsl */ `
struct ScaleUniforms {
  srcWidth: f32,
  srcHeight: f32,
  dstWidth: f32,
  dstHeight: f32,
  scaleRatio: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

fn sinc(x: f32) -> f32 {
  if (abs(x) < 1e-5) {
    return 1.0;
  }
  let px = 3.14159265359 * x;
  return sin(px) / px;
}

fn lanczos3(x: f32) -> f32 {
  let ax = abs(x);
  if (ax >= 3.0) {
    return 0.0;
  }
  return sinc(x) * sinc(x / 3.0);
}
`;

const LANCZOS_HORIZONTAL_EXT_WGSL = /* wgsl */ `
${FULLSCREEN_VERTEX_WGSL}
${LANCZOS_COMMON_WGSL}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var extTex: texture_external;
@group(0) @binding(2) var<uniform> params: ScaleUniforms;

@fragment
fn fsLanczosH(in: VertexOut) -> @location(0) vec4f {
  let dstX = floor(in.uv.x * params.dstWidth);
  let srcCenter = (dstX + 0.5) * (params.srcWidth / params.dstWidth) - 0.5;
  let radius = 3.0 * params.scaleRatio;
  let iStart = i32(ceil(srcCenter - radius));
  let iEnd = i32(floor(srcCenter + radius));
  let maxIdx = i32(params.srcWidth) - 1;

  var colorSum = vec3f(0.0);
  var weightSum = 0.0;
  for (var i = iStart; i <= iEnd; i = i + 1) {
    let w = lanczos3((f32(i) - srcCenter) / params.scaleRatio);
    let clampedX = clamp(i, 0, maxIdx);
    let sampleU = (f32(clampedX) + 0.5) / params.srcWidth;
    let rgb = textureSampleBaseClampToEdge(extTex, srcSampler, vec2f(sampleU, in.uv.y)).rgb;
    colorSum = colorSum + rgb * w;
    weightSum = weightSum + w;
  }
  return vec4f(clamp(colorSum / max(weightSum, 1e-5), vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

const LANCZOS_HORIZONTAL_2D_WGSL = /* wgsl */ `
${FULLSCREEN_VERTEX_WGSL}
${LANCZOS_COMMON_WGSL}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: ScaleUniforms;

@fragment
fn fsLanczosH2d(in: VertexOut) -> @location(0) vec4f {
  let dstX = floor(in.uv.x * params.dstWidth);
  let srcCenter = (dstX + 0.5) * (params.srcWidth / params.dstWidth) - 0.5;
  let radius = 3.0 * params.scaleRatio;
  let iStart = i32(ceil(srcCenter - radius));
  let iEnd = i32(floor(srcCenter + radius));
  let maxIdx = i32(params.srcWidth) - 1;

  var colorSum = vec3f(0.0);
  var weightSum = 0.0;
  for (var i = iStart; i <= iEnd; i = i + 1) {
    let w = lanczos3((f32(i) - srcCenter) / params.scaleRatio);
    let clampedX = clamp(i, 0, maxIdx);
    let sampleU = (f32(clampedX) + 0.5) / params.srcWidth;
    let rgb = textureSampleLevel(srcTex, srcSampler, vec2f(sampleU, in.uv.y), 0.0).rgb;
    colorSum = colorSum + rgb * w;
    weightSum = weightSum + w;
  }
  return vec4f(clamp(colorSum / max(weightSum, 1e-5), vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

const LANCZOS_VERTICAL_2D_WGSL = /* wgsl */ `
${FULLSCREEN_VERTEX_WGSL}
${LANCZOS_COMMON_WGSL}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: ScaleUniforms;

@fragment
fn fsLanczosV2d(in: VertexOut) -> @location(0) vec4f {
  let dstY = floor(in.uv.y * params.dstHeight);
  let srcCenter = (dstY + 0.5) * (params.srcHeight / params.dstHeight) - 0.5;
  let radius = 3.0 * params.scaleRatio;
  let iStart = i32(ceil(srcCenter - radius));
  let iEnd = i32(floor(srcCenter + radius));
  let maxIdx = i32(params.srcHeight) - 1;

  var colorSum = vec3f(0.0);
  var weightSum = 0.0;
  for (var i = iStart; i <= iEnd; i = i + 1) {
    let w = lanczos3((f32(i) - srcCenter) / params.scaleRatio);
    let clampedY = clamp(i, 0, maxIdx);
    let sampleV = (f32(clampedY) + 0.5) / params.srcHeight;
    let rgb = textureSampleLevel(srcTex, srcSampler, vec2f(in.uv.x, sampleV), 0.0).rgb;
    colorSum = colorSum + rgb * w;
    weightSum = weightSum + w;
  }
  return vec4f(clamp(colorSum / max(weightSum, 1e-5), vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

const BLIT_2D_WGSL = /* wgsl */ `
${FULLSCREEN_VERTEX_WGSL}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

@fragment
fn fsBlit2d(in: VertexOut) -> @location(0) vec4f {
  let rgb = textureSampleLevel(srcTex, srcSampler, in.uv, 0.0).rgb;
  return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

function isVideoFrameInstance(input: VideoSample | VideoFrame): input is VideoFrame {
  return typeof VideoFrame !== 'undefined' && input instanceof VideoFrame;
}

function getFrameTimingMicroseconds(sampleOrFrame: VideoSample | VideoFrame): {
  timestamp: number;
  duration: number | undefined;
} {
  if (isVideoFrameInstance(sampleOrFrame)) {
    return {
      timestamp: sampleOrFrame.timestamp,
      duration: sampleOrFrame.duration !== null && sampleOrFrame.duration > 0 ? sampleOrFrame.duration : undefined,
    };
  }
  const timestamp = Math.round(sampleOrFrame.microsecondTimestamp);
  const rawDuration = Math.round(sampleOrFrame.microsecondDuration);
  return {
    timestamp,
    duration: rawDuration > 0 ? rawDuration : undefined,
  };
}

function buildOutputVideoFrame(
  canvas: OffscreenCanvas,
  sampleOrFrame: VideoSample | VideoFrame,
): VideoFrame {
  const { timestamp, duration } = getFrameTimingMicroseconds(sampleOrFrame);
  return duration !== undefined
    ? new VideoFrame(canvas, { timestamp, duration })
    : new VideoFrame(canvas, { timestamp });
}

function createCanvas2dProcessor(options: FrameProcessorOptions): FrameProcessor {
  const { targetWidth, targetHeight } = options;
  const canvas = new OffscreenCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire OffscreenCanvas 2D context for frame fallback.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  return {
    backend: 'canvas2d',
    async process(sampleOrFrame: VideoSample | VideoFrame): Promise<VideoFrame> {
      const ownedFrame = isVideoFrameInstance(sampleOrFrame) ? null : sampleOrFrame.toVideoFrame();
      const inputFrame = ownedFrame ?? (sampleOrFrame as VideoFrame);
      try {
        ctx.clearRect(0, 0, targetWidth, targetHeight);
        ctx.drawImage(inputFrame, 0, 0, targetWidth, targetHeight);
        return buildOutputVideoFrame(canvas, sampleOrFrame);
      } finally {
        if (ownedFrame) {
          ownedFrame.close();
        } else {
          inputFrame.close();
        }
      }
    },
    dispose(): void {
      canvas.width = 1;
      canvas.height = 1;
    },
  };
}

function isFallbackGpuAdapter(adapter: GpuAdapterLike): boolean {
  return Boolean(adapter.isFallbackAdapter ?? adapter.info?.isFallbackAdapter);
}

/**
 * Create a GPU-accelerated frame processor using WebGPU `importExternalTexture` + WGSL
 * (with `rgba16float` HDR-to-SDR Hable tone-mapping and Lanczos-3 downscaling), falling back
 * to high-quality `OffscreenCanvas` 2D when WebGPU is unavailable or uses a fallback adapter.
 */
export async function createFrameProcessor(options: FrameProcessorOptions): Promise<FrameProcessor> {
  const { targetWidth, targetHeight, hdrHandling, hdrTransfer } = options;

  if (typeof OffscreenCanvas === 'undefined' || typeof VideoFrame === 'undefined') {
    throw new Error('OffscreenCanvas and VideoFrame are required for frame processing.');
  }

  const gpuNav = (typeof navigator !== 'undefined' ? navigator : undefined) as GpuNavigatorLike | undefined;
  const gpu = gpuNav?.gpu;
  if (!gpu) {
    return createCanvas2dProcessor(options);
  }

  let adapter: GpuAdapterLike | null = null;
  try {
    adapter = await gpu.requestAdapter();
  } catch {
    adapter = null;
  }

  if (!adapter || isFallbackGpuAdapter(adapter)) {
    return createCanvas2dProcessor(options);
  }

  let device: GpuDeviceLike;
  try {
    device = await adapter.requestDevice();
  } catch {
    return createCanvas2dProcessor(options);
  }

  if (typeof device.importExternalTexture !== 'function') {
    device.destroy();
    return createCanvas2dProcessor(options);
  }

  const canvas = new OffscreenCanvas(targetWidth, targetHeight);
  const rawContext = canvas.getContext('webgpu') as unknown as GpuCanvasContextLike | null;
  if (!rawContext) {
    device.destroy();
    return createCanvas2dProcessor(options);
  }

  let canvasFormat = 'rgba8unorm';
  try {
    rawContext.configure({ device, format: 'rgba8unorm', alphaMode: 'opaque' });
  } catch {
    const preferred = gpu.getPreferredCanvasFormat?.() ?? 'bgra8unorm';
    try {
      rawContext.configure({ device, format: preferred, alphaMode: 'opaque' });
      canvasFormat = preferred;
    } catch {
      device.destroy();
      return createCanvas2dProcessor(options);
    }
  }

  const nearestSampler = device.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const linearSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const tonemapPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: TONEMAP_WGSL }), entryPoint: 'vsMain' },
    fragment: {
      module: device.createShaderModule({ code: TONEMAP_WGSL }),
      entryPoint: 'fsTonemap',
      targets: [{ format: 'rgba16float' }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const lanczosHExtPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: LANCZOS_HORIZONTAL_EXT_WGSL }), entryPoint: 'vsMain' },
    fragment: {
      module: device.createShaderModule({ code: LANCZOS_HORIZONTAL_EXT_WGSL }),
      entryPoint: 'fsLanczosH',
      targets: [{ format: 'rgba8unorm' }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const lanczosH2dPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: LANCZOS_HORIZONTAL_2D_WGSL }), entryPoint: 'vsMain' },
    fragment: {
      module: device.createShaderModule({ code: LANCZOS_HORIZONTAL_2D_WGSL }),
      entryPoint: 'fsLanczosH2d',
      targets: [{ format: 'rgba8unorm' }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const lanczosV2dPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: LANCZOS_VERTICAL_2D_WGSL }), entryPoint: 'vsMain' },
    fragment: {
      module: device.createShaderModule({ code: LANCZOS_VERTICAL_2D_WGSL }),
      entryPoint: 'fsLanczosV2d',
      targets: [{ format: canvasFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const blit2dPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: device.createShaderModule({ code: BLIT_2D_WGSL }), entryPoint: 'vsMain' },
    fragment: {
      module: device.createShaderModule({ code: BLIT_2D_WGSL }),
      entryPoint: 'fsBlit2d',
      targets: [{ format: canvasFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const hdrUniformBuffer = device.createBuffer({
    size: 16,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  const horizUniformBuffer = device.createBuffer({
    size: 32,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  const vertUniformBuffer = device.createBuffer({
    size: 32,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });

  const hdrData = new Uint32Array([hdrTransfer === 'arib-std-b67' ? 1 : 0, 0, 0, 0]);
  device.queue.writeBuffer(hdrUniformBuffer, 0, hdrData);

  let cachedSrcWidth = 0;
  let cachedSrcHeight = 0;
  let tonemapTexture: GpuTextureLike | null = null;
  let horizTexture: GpuTextureLike | null = null;
  let disposed = false;

  const ensureIntermediateTextures = (srcW: number, srcH: number): void => {
    if (cachedSrcWidth === srcW && cachedSrcHeight === srcH) {
      return;
    }
    tonemapTexture?.destroy();
    horizTexture?.destroy();
    tonemapTexture = null;
    horizTexture = null;

    if (hdrHandling === 'tonemap') {
      tonemapTexture = device.createTexture({
        size: { width: srcW, height: srcH },
        format: 'rgba16float',
        usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      });
    }
    if (srcW !== targetWidth || srcH !== targetHeight) {
      horizTexture = device.createTexture({
        size: { width: targetWidth, height: srcH },
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      });
    }

    cachedSrcWidth = srcW;
    cachedSrcHeight = srcH;
  };

  return {
    backend: 'webgpu',
    async process(sampleOrFrame: VideoSample | VideoFrame): Promise<VideoFrame> {
      if (disposed) {
        throw new Error('FrameProcessor has been disposed.');
      }

      const ownedFrame = isVideoFrameInstance(sampleOrFrame) ? null : sampleOrFrame.toVideoFrame();
      const inputFrame = ownedFrame ?? (sampleOrFrame as VideoFrame);

      try {
        const srcW = Math.max(1, inputFrame.displayWidth || inputFrame.codedWidth);
        const srcH = Math.max(1, inputFrame.displayHeight || inputFrame.codedHeight);
        ensureIntermediateTextures(srcW, srcH);

        const extTex = device.importExternalTexture({ source: inputFrame });
        const encoder = device.createCommandEncoder();
        const canvasView = rawContext.getCurrentTexture().createView();
        const needsScale = srcW !== targetWidth || srcH !== targetHeight;

        if (hdrHandling === 'tonemap' && tonemapTexture) {
          const tonemapView = tonemapTexture.createView();
          const tonemapPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: tonemapView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            }],
          });
          tonemapPass.setPipeline(tonemapPipeline);
          tonemapPass.setBindGroup(0, device.createBindGroup({
            layout: tonemapPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: linearSampler },
              { binding: 1, resource: extTex },
              { binding: 2, resource: { buffer: hdrUniformBuffer } },
            ],
          }));
          tonemapPass.draw(3);
          tonemapPass.end();

          if (!needsScale) {
            const blitPass = encoder.beginRenderPass({
              colorAttachments: [{
                view: canvasView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              }],
            });
            blitPass.setPipeline(blit2dPipeline);
            blitPass.setBindGroup(0, device.createBindGroup({
              layout: blit2dPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: linearSampler },
                { binding: 1, resource: tonemapView },
              ],
            }));
            blitPass.draw(3);
            blitPass.end();
          } else if (horizTexture) {
            const horizScale = Math.min(4.0, Math.max(1.0, srcW / targetWidth));
            const vertScale = Math.min(4.0, Math.max(1.0, srcH / targetHeight));
            device.queue.writeBuffer(horizUniformBuffer, 0, new Float32Array([
              srcW, srcH, targetWidth, srcH, horizScale, 0, 0, 0,
            ]));
            device.queue.writeBuffer(vertUniformBuffer, 0, new Float32Array([
              targetWidth, srcH, targetWidth, targetHeight, vertScale, 0, 0, 0,
            ]));

            const horizView = horizTexture.createView();
            const hPass = encoder.beginRenderPass({
              colorAttachments: [{
                view: horizView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              }],
            });
            hPass.setPipeline(lanczosH2dPipeline);
            hPass.setBindGroup(0, device.createBindGroup({
              layout: lanczosH2dPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: nearestSampler },
                { binding: 1, resource: tonemapView },
                { binding: 2, resource: { buffer: horizUniformBuffer } },
              ],
            }));
            hPass.draw(3);
            hPass.end();

            const vPass = encoder.beginRenderPass({
              colorAttachments: [{
                view: canvasView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              }],
            });
            vPass.setPipeline(lanczosV2dPipeline);
            vPass.setBindGroup(0, device.createBindGroup({
              layout: lanczosV2dPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: nearestSampler },
                { binding: 1, resource: horizView },
                { binding: 2, resource: { buffer: vertUniformBuffer } },
              ],
            }));
            vPass.draw(3);
            vPass.end();
          }
        } else if (needsScale && horizTexture) {
          const horizScale = Math.min(4.0, Math.max(1.0, srcW / targetWidth));
          const vertScale = Math.min(4.0, Math.max(1.0, srcH / targetHeight));
          device.queue.writeBuffer(horizUniformBuffer, 0, new Float32Array([
            srcW, srcH, targetWidth, srcH, horizScale, 0, 0, 0,
          ]));
          device.queue.writeBuffer(vertUniformBuffer, 0, new Float32Array([
            targetWidth, srcH, targetWidth, targetHeight, vertScale, 0, 0, 0,
          ]));

          const horizView = horizTexture.createView();
          const hPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: horizView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            }],
          });
          hPass.setPipeline(lanczosHExtPipeline);
          hPass.setBindGroup(0, device.createBindGroup({
            layout: lanczosHExtPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: nearestSampler },
              { binding: 1, resource: extTex },
              { binding: 2, resource: { buffer: horizUniformBuffer } },
            ],
          }));
          hPass.draw(3);
          hPass.end();

          const vPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: canvasView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            }],
          });
          vPass.setPipeline(lanczosV2dPipeline);
          vPass.setBindGroup(0, device.createBindGroup({
            layout: lanczosV2dPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: nearestSampler },
              { binding: 1, resource: horizView },
              { binding: 2, resource: { buffer: vertUniformBuffer } },
            ],
          }));
          vPass.draw(3);
          vPass.end();
        } else {
          // Direct unscaled SDR blit via horizontal Lanczos identity pass
          device.queue.writeBuffer(horizUniformBuffer, 0, new Float32Array([
            srcW, srcH, targetWidth, targetHeight, 1.0, 0, 0, 0,
          ]));
          const pass = encoder.beginRenderPass({
            colorAttachments: [{
              view: canvasView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            }],
          });
          pass.setPipeline(lanczosHExtPipeline);
          pass.setBindGroup(0, device.createBindGroup({
            layout: lanczosHExtPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: nearestSampler },
              { binding: 1, resource: extTex },
              { binding: 2, resource: { buffer: horizUniformBuffer } },
            ],
          }));
          pass.draw(3);
          pass.end();
        }

        device.queue.submit([encoder.finish()]);
        return buildOutputVideoFrame(canvas, sampleOrFrame);
      } finally {
        if (ownedFrame) {
          ownedFrame.close();
        } else {
          inputFrame.close();
        }
      }
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      tonemapTexture?.destroy();
      horizTexture?.destroy();
      hdrUniformBuffer.destroy();
      horizUniformBuffer.destroy();
      vertUniformBuffer.destroy();
      device.destroy();
      canvas.width = 1;
      canvas.height = 1;
    },
  };
}
