import type { RouteDownloadRequirement } from '../core/types.ts';

export const WASM_CACHE_NAME = 'vc-wasm-v1';

export type WasmArtifactId = 'aac-wasm' | 'ffmpeg-wasm';

export type WasmArtifactFile = {
  key: 'module' | 'core' | 'wasm';
  url: string;
  mimeType: string;
  bytes: number;
  integrity?: string;
};

export type WasmArtifactManifest = {
  id: WasmArtifactId;
  label: string;
  version: string;
  sizeMb: number;
  primaryUrl: string;
  files: readonly WasmArtifactFile[];
};

export type WasmDownloadProgress = {
  id: WasmArtifactId;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  fromCache: boolean;
};

export type CachedWasmFile = {
  url: string;
  mimeType: string;
  bytes: number;
  integrity?: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
  blob: () => Promise<Blob>;
};

export type CachedWasmBundle = {
  id: WasmArtifactId;
  version: string;
  fromCache: boolean;
  files: Record<string, CachedWasmFile>;
  coreUrl: string;
  wasmUrl?: string;
};

export type CachedWasmEntry = {
  id: WasmArtifactId;
  label: string;
  version: string;
  url: string;
  bytes: number;
  sizeMb: number;
};

export const WASM_MANIFEST: Record<WasmArtifactId, WasmArtifactManifest> = {
  'aac-wasm': {
    id: 'aac-wasm',
    label: 'AAC WASM Encoder (@mediabunny/aac-encoder)',
    version: '1.66.5',
    sizeMb: 1.08,
    primaryUrl: 'https://unpkg.com/@mediabunny/aac-encoder@1.66.5/dist/bundles/mediabunny-aac-encoder.min.mjs',
    files: [
      {
        key: 'module',
        url: 'https://unpkg.com/@mediabunny/aac-encoder@1.66.5/dist/bundles/mediabunny-aac-encoder.min.mjs',
        mimeType: 'text/javascript',
        bytes: 1_132_868,
        integrity: 'sha384-yYx6CzJf/b1TEXlUFUtE9h7+qSW+0maQ3H9xqYB3YOAHQuUWUFAleKYxj2IgqZto',
      },
    ],
  },
  'ffmpeg-wasm': {
    id: 'ffmpeg-wasm',
    label: 'FFmpeg WASM Core (@ffmpeg/core single-thread)',
    version: '0.12.10',
    sizeMb: 30.85,
    primaryUrl: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js',
    files: [
      {
        key: 'core',
        url: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js',
        mimeType: 'text/javascript',
        bytes: 111_804,
        integrity: 'sha384-9KlAmgHu5wDqdgQvFhQGZOtKdCwGcMppDhM/kBkUpZ5LS7KGuAHbE+NgtJQEf84i',
      },
      {
        key: 'wasm',
        url: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm',
        mimeType: 'application/wasm',
        bytes: 32_232_419,
        integrity: 'sha384-U1VDhkPYrM3wTCT4/vjSpSsKqG/UjljYrYCI4hBSJ02svbCkxuCi6U6u/peg5vpW',
      },
    ],
  },
};

function getCacheStorage(): CacheStorage | null {
  if (typeof globalThis.caches === 'undefined') {
    return null;
  }
  return globalThis.caches;
}

async function openWasmCache(): Promise<Cache | null> {
  const storage = getCacheStorage();
  if (!storage) {
    return null;
  }
  return storage.open(WASM_CACHE_NAME);
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function verifySubresourceIntegrity(buffer: ArrayBuffer, expectedIntegrity: string | undefined, url: string): Promise<void> {
  if (!expectedIntegrity) {
    return;
  }
  const match = /^(sha256|sha384|sha512)-(.+)$/i.exec(expectedIntegrity.trim());
  if (!match) {
    return;
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return;
  }
  const algoMap: Record<string, string> = {
    sha256: 'SHA-256',
    sha384: 'SHA-384',
    sha512: 'SHA-512',
  };
  const algo = algoMap[match[1].toLowerCase()];
  if (!algo) {
    return;
  }
  const digest = await subtle.digest(algo, buffer);
  const actualBase64 = toBase64(new Uint8Array(digest));
  if (actualBase64 !== match[2]) {
    throw new Error(`SRI verification failed for ${url}`);
  }
}

async function readResponseWithProgress(
  response: Response,
  expectedBytes: number,
  onChunk: (deltaBytes: number, totalKnownBytes: number) => void,
): Promise<ArrayBuffer> {
  const headerLen = Number(response.headers.get('content-length') ?? 0);
  const totalKnown = headerLen > 0 ? headerLen : expectedBytes;

  if (!response.body) {
    const buf = await response.arrayBuffer();
    onChunk(buf.byteLength, Math.max(totalKnown, buf.byteLength));
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      received += value.byteLength;
      onChunk(value.byteLength, Math.max(totalKnown, received));
    }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

function wrapBufferAsCachedFile(file: WasmArtifactFile, buffer: ArrayBuffer): CachedWasmFile {
  return {
    url: file.url,
    mimeType: file.mimeType,
    bytes: buffer.byteLength,
    integrity: file.integrity,
    arrayBuffer: async () => buffer.slice(0),
    blob: async () => new Blob([buffer], { type: file.mimeType }),
  };
}

function wrapResponseAsCachedFile(file: WasmArtifactFile, response: Response): CachedWasmFile {
  const headerBytes = Number(response.headers.get('content-length') ?? 0);
  return {
    url: file.url,
    mimeType: file.mimeType,
    bytes: headerBytes > 0 ? headerBytes : file.bytes,
    integrity: file.integrity,
    arrayBuffer: async () => response.clone().arrayBuffer(),
    blob: async () => new Blob([await response.clone().arrayBuffer()], { type: file.mimeType }),
  };
}

/**
 * Inspect whether the requested WASM artifacts are already present in Browser Cache Storage.
 */
export async function inspectWasmDownloads(
  ids: readonly WasmArtifactId[],
  manifestMap: Record<WasmArtifactId, WasmArtifactManifest> = WASM_MANIFEST,
): Promise<RouteDownloadRequirement[]> {
  const cache = await openWasmCache();
  const uniqueIds = Array.from(new Set(ids));

  return Promise.all(
    uniqueIds.map(async (id): Promise<RouteDownloadRequirement> => {
      const manifest = manifestMap[id];
      let cached = false;

      if (cache) {
        const matches = await Promise.all(
          manifest.files.map(async (file) => {
            const hit = await cache.match(file.url);
            return Boolean(hit && hit.ok);
          }),
        );
        cached = matches.every(Boolean);
      }

      return {
        id: manifest.id,
        label: manifest.label,
        version: manifest.version,
        sizeMb: manifest.sizeMb,
        cached,
        url: manifest.primaryUrl,
      };
    }),
  );
}

/**
 * Ensure the requested WASM artifact bundle is cached in Browser Cache Storage (`vc-wasm-v1`),
 * downloading missing files with progress reporting and SRI verification.
 */
export async function ensureWasmCached(
  req: WasmArtifactId | RouteDownloadRequirement,
  onProgress?: (progress: WasmDownloadProgress) => void,
  manifestMap: Record<WasmArtifactId, WasmArtifactManifest> = WASM_MANIFEST,
): Promise<CachedWasmBundle> {
  const id: WasmArtifactId = typeof req === 'string' ? req : req.id;
  const manifest = manifestMap[id];
  const cache = await openWasmCache();

  const fileEntries: Record<string, CachedWasmFile> = {};
  const missingFiles: WasmArtifactFile[] = [];

  for (const file of manifest.files) {
    if (cache) {
      const cachedResp = await cache.match(file.url);
      if (cachedResp && cachedResp.ok) {
        fileEntries[file.key] = wrapResponseAsCachedFile(file, cachedResp);
        continue;
      }
    }
    missingFiles.push(file);
  }

  const totalBytes = manifest.files.reduce((sum, f) => sum + f.bytes, 0);

  if (missingFiles.length === 0) {
    onProgress?.({
      id,
      loadedBytes: totalBytes,
      totalBytes,
      percent: 100,
      fromCache: true,
    });
    return {
      id,
      version: manifest.version,
      fromCache: true,
      files: fileEntries,
      coreUrl: fileEntries.core?.url ?? fileEntries.module?.url ?? manifest.primaryUrl,
      wasmUrl: fileEntries.wasm?.url,
    };
  }

  let loadedBytes = manifest.files
    .filter((f) => !missingFiles.includes(f))
    .reduce((sum, f) => sum + f.bytes, 0);
  let dynamicTotalBytes = totalBytes;

  onProgress?.({
    id,
    loadedBytes,
    totalBytes: dynamicTotalBytes,
    percent: dynamicTotalBytes > 0 ? Math.round((loadedBytes / dynamicTotalBytes) * 100) : 0,
    fromCache: false,
  });

  for (const file of missingFiles) {
    const response = await fetch(file.url);
    if (!response.ok) {
      throw new Error(`Failed to download ${file.url} (HTTP ${response.status})`);
    }

    const baseLoaded = loadedBytes;
    let fileReceived = 0;
    const buffer = await readResponseWithProgress(response, file.bytes, (delta, fileTotal) => {
      fileReceived += delta;
      loadedBytes = baseLoaded + fileReceived;
      const adjustedTotal = Math.max(dynamicTotalBytes, loadedBytes, baseLoaded + fileTotal);
      dynamicTotalBytes = adjustedTotal;
      onProgress?.({
        id,
        loadedBytes,
        totalBytes: adjustedTotal,
        percent: adjustedTotal > 0 ? Math.min(99, Math.round((loadedBytes / adjustedTotal) * 100)) : 0,
        fromCache: false,
      });
    });

    await verifySubresourceIntegrity(buffer, file.integrity, file.url);

    if (cache) {
      const cacheResp = new Response(buffer.slice(0), {
        status: 200,
        headers: {
          'Content-Type': file.mimeType,
          'Content-Length': String(buffer.byteLength),
        },
      });
      await cache.put(file.url, cacheResp);
    }

    fileEntries[file.key] = wrapBufferAsCachedFile(file, buffer);
  }

  onProgress?.({
    id,
    loadedBytes: Math.max(loadedBytes, dynamicTotalBytes),
    totalBytes: Math.max(loadedBytes, dynamicTotalBytes),
    percent: 100,
    fromCache: false,
  });

  return {
    id,
    version: manifest.version,
    fromCache: false,
    files: fileEntries,
    coreUrl: fileEntries.core?.url ?? fileEntries.module?.url ?? manifest.primaryUrl,
    wasmUrl: fileEntries.wasm?.url,
  };
}

/**
 * Create temporary Blob URLs for a cached WASM bundle so Worker loaders can import them offline.
 */
export async function createCachedBlobUrls(bundle: CachedWasmBundle): Promise<{
  coreURL: string;
  wasmURL?: string;
  revoke: () => void;
}> {
  const createdUrls: string[] = [];
  const coreFile = bundle.files.core ?? bundle.files.module;
  if (!coreFile) {
    throw new Error(`Bundle ${bundle.id} does not contain a primary JS module.`);
  }

  const coreBlob = await coreFile.blob();
  const coreURL = URL.createObjectURL(coreBlob);
  createdUrls.push(coreURL);

  let wasmURL: string | undefined;
  if (bundle.files.wasm) {
    const wasmBlob = await bundle.files.wasm.blob();
    wasmURL = URL.createObjectURL(wasmBlob);
    createdUrls.push(wasmURL);
  }

  return {
    coreURL,
    wasmURL,
    revoke: () => {
      for (const u of createdUrls) {
        URL.revokeObjectURL(u);
      }
    },
  };
}

/**
 * List all versioned WASM artifacts currently stored in Browser Cache Storage.
 */
export async function listCachedWasm(
  manifestMap: Record<WasmArtifactId, WasmArtifactManifest> = WASM_MANIFEST,
): Promise<CachedWasmEntry[]> {
  const cache = await openWasmCache();
  if (!cache) {
    return [];
  }

  const entries: CachedWasmEntry[] = [];
  const manifests = Object.values(manifestMap);

  for (const manifest of manifests) {
    let totalBytes = 0;
    let fileHits = 0;
    for (const file of manifest.files) {
      const match = await cache.match(file.url);
      if (!match || !match.ok) {
        continue;
      }
      const headerLen = Number(match.headers.get('content-length') ?? 0);
      totalBytes += headerLen > 0 ? headerLen : file.bytes;
      fileHits += 1;
    }
    if (fileHits > 0) {
      entries.push({
        id: manifest.id,
        label: manifest.label,
        version: manifest.version,
        url: manifest.primaryUrl,
        bytes: totalBytes,
        sizeMb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
      });
    }
  }

  return entries;
}

/**
 * Delete the `vc-wasm-v1` Cache Storage bucket.
 */
export async function clearWasmCache(): Promise<boolean> {
  const storage = getCacheStorage();
  if (!storage) {
    return false;
  }
  return storage.delete(WASM_CACHE_NAME);
}
