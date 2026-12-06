import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  WASM_CACHE_NAME,
  WASM_MANIFEST,
  clearWasmCache,
  ensureWasmCached,
  inspectWasmDownloads,
  listCachedWasm,
  type WasmArtifactId,
  type WasmArtifactManifest,
  type WasmDownloadProgress,
} from '../src/wasm/cache.ts';

type MockCacheBucket = Map<string, Response>;

function createMockCacheStorage(buckets: Map<string, MockCacheBucket>): CacheStorage {
  const makeCache = (name: string): Cache => {
    let bucket = buckets.get(name);
    if (!bucket) {
      bucket = new Map<string, Response>();
      buckets.set(name, bucket);
    }
    return {
      async match(request: RequestInfo | URL): Promise<Response | undefined> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
        const found = bucket.get(key);
        return found ? found.clone() : undefined;
      },
      async put(request: RequestInfo | URL, response: Response): Promise<void> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
        bucket.set(key, response.clone());
      },
      async delete(request: RequestInfo | URL): Promise<boolean> {
        const key = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
        return bucket.delete(key);
      },
      async add(): Promise<void> {},
      async addAll(): Promise<void> {},
      async keys(): Promise<readonly Request[]> {
        return [];
      },
      async matchAll(): Promise<readonly Response[]> {
        return [];
      },
    };
  };

  return {
    async open(cacheName: string): Promise<Cache> {
      return makeCache(cacheName);
    },
    async has(cacheName: string): Promise<boolean> {
      return buckets.has(cacheName);
    },
    async delete(cacheName: string): Promise<boolean> {
      return buckets.delete(cacheName);
    },
    async keys(): Promise<string[]> {
      return Array.from(buckets.keys());
    },
    async match(): Promise<Response | undefined> {
      return undefined;
    },
  };
}

async function computeSha384Integrity(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-384', copy.buffer);
  return `sha384-${Buffer.from(digest).toString('base64')}`;
}

function createChunkedResponse(chunks: Uint8Array[], contentType: string): Response {
  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx]);
        idx++;
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(totalBytes),
    },
  });
}

describe('wasm cache manager', () => {
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const originalFetch = globalThis.fetch;

  let buckets: Map<string, MockCacheBucket>;
  let fetchCalls: string[];

  beforeEach(() => {
    buckets = new Map<string, MockCacheBucket>();
    fetchCalls = [];
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      writable: true,
      value: createMockCacheStorage(buckets),
    });
  });

  afterEach(() => {
    if (originalCaches) {
      Object.defineProperty(globalThis, 'caches', originalCaches);
    } else {
      Reflect.deleteProperty(globalThis, 'caches');
    }
    globalThis.fetch = originalFetch;
  });

  it('inspects uncached and partially cached artifacts accurately', async () => {
    const initial = await inspectWasmDownloads(['aac-wasm', 'ffmpeg-wasm', 'aac-wasm']);
    assert.equal(initial.length, 2);
    assert.equal(initial[0]?.cached, false);
    assert.equal(initial[1]?.cached, false);

    // Partial cache (core.js only, missing core.wasm) must still report cached: false
    const bucket = new Map<string, Response>();
    bucket.set(
      WASM_MANIFEST['ffmpeg-wasm'].files[0].url,
      new Response('/* core */', { status: 200 }),
    );
    buckets.set(WASM_CACHE_NAME, bucket);

    const partial = await inspectWasmDownloads(['ffmpeg-wasm']);
    assert.equal(partial[0]?.cached, false);

    // Full cache hit
    bucket.set(
      WASM_MANIFEST['ffmpeg-wasm'].files[1].url,
      new Response(new Uint8Array([0, 97, 115, 109]), { status: 200 }),
    );
    const full = await inspectWasmDownloads(['ffmpeg-wasm']);
    assert.equal(full[0]?.cached, true);
  });

  it('downloads missing files with progress, caches them, and reuses cache on second call', async () => {
    const coreBytes = new TextEncoder().encode('export default function createFFmpegCore() {}');
    const wasmChunkA = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
    const wasmChunkB = new Uint8Array([0x01, 0x00, 0x00, 0x00]);
    const wasmBytes = new Uint8Array([...wasmChunkA, ...wasmChunkB]);

    const testManifest: Record<WasmArtifactId, WasmArtifactManifest> = {
      'aac-wasm': WASM_MANIFEST['aac-wasm'],
      'ffmpeg-wasm': {
        id: 'ffmpeg-wasm',
        label: 'Test FFmpeg WASM',
        version: '0.12.10-test',
        sizeMb: 0.01,
        primaryUrl: 'https://example.test/ffmpeg-core.js',
        files: [
          {
            key: 'core',
            url: 'https://example.test/ffmpeg-core.js',
            mimeType: 'text/javascript',
            bytes: coreBytes.byteLength,
            integrity: await computeSha384Integrity(coreBytes),
          },
          {
            key: 'wasm',
            url: 'https://example.test/ffmpeg-core.wasm',
            mimeType: 'application/wasm',
            bytes: wasmBytes.byteLength,
            integrity: await computeSha384Integrity(wasmBytes),
          },
        ],
      },
    };

    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push(url);
      if (url === 'https://example.test/ffmpeg-core.js') {
        return createChunkedResponse([coreBytes], 'text/javascript');
      }
      if (url === 'https://example.test/ffmpeg-core.wasm') {
        return createChunkedResponse([wasmChunkA, wasmChunkB], 'application/wasm');
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const progressEvents: WasmDownloadProgress[] = [];
    const first = await ensureWasmCached(
      'ffmpeg-wasm',
      (p) => progressEvents.push(p),
      testManifest,
    );

    assert.equal(first.fromCache, false);
    assert.equal(fetchCalls.length, 2);
    assert.equal(progressEvents[progressEvents.length - 1]?.percent, 100);
    assert.deepEqual(new Uint8Array(await first.files.wasm.arrayBuffer()), wasmBytes);

    // Second call must hit Cache Storage with zero network fetches
    fetchCalls.length = 0;
    const hitEvents: WasmDownloadProgress[] = [];
    const second = await ensureWasmCached('ffmpeg-wasm', (p) => hitEvents.push(p), testManifest);

    assert.equal(second.fromCache, true);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(hitEvents, [
      {
        id: 'ffmpeg-wasm',
        loadedBytes: coreBytes.byteLength + wasmBytes.byteLength,
        totalBytes: coreBytes.byteLength + wasmBytes.byteLength,
        percent: 100,
        fromCache: true,
      },
    ]);

    const listed = await listCachedWasm(testManifest);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.version, '0.12.10-test');
    assert.equal(listed[0]?.bytes, coreBytes.byteLength + wasmBytes.byteLength);

    const cleared = await clearWasmCache();
    assert.equal(cleared, true);
    assert.deepEqual(await listCachedWasm(testManifest), []);
  });

  it('rejects SRI mismatches and avoids writing corrupt data to cache', async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(new Uint8Array([9, 9, 9, 9]), {
        status: 200,
        headers: { 'Content-Type': 'text/javascript', 'Content-Length': '4' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => ensureWasmCached('aac-wasm'),
      /SRI verification failed/,
    );

    const status = await inspectWasmDownloads(['aac-wasm']);
    assert.equal(status[0]?.cached, false);
  });

  it('degrades gracefully when Cache Storage API is unavailable', async () => {
    Reflect.deleteProperty(globalThis, 'caches');

    const status = await inspectWasmDownloads(['aac-wasm']);
    assert.equal(status[0]?.cached, false);
    assert.deepEqual(await listCachedWasm(), []);
    assert.equal(await clearWasmCache(), false);
  });
});
