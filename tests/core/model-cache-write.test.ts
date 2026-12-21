// @vitest-environment node
/**
 * The write of a model into Cache Storage ('doccloak-models'), as the detection worker does it.
 *
 * Safari 27.3 fails any whole read of a blob above 100 MiB, and with it
 * `cache.put(url, new Response(blob))`: the model works, but is downloaded again on every start.
 * The write is therefore tried whole first, exactly as before, and from 8 MiB slices only when
 * the browser could not read the blob (TypeError in WebKit, NotReadableError). What the storage
 * refuses is not retried: a full quota, and Chrome's UnknownError in an Incognito window, where
 * the write in slices fails the same way.
 *
 * Node environment: jsdom's Blob has no arrayBuffer(); Node ships Blob and Response.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { MODEL_CACHE_NAME } from '../../src/model-cache.ts';
import { cacheStorageBlobCache } from '../../src/engine-env.web.ts';

const URL_MODEL = 'https://models.example/model.onnx';
const SLICE = 8 * 1024 * 1024;

/** Two full slices and a short third one. */
function largeBlob(): Blob {
  const bytes = new Uint8Array(2 * SLICE + 5);
  for (let i = 0; i < bytes.length; i += 4099) bytes[i] = (i / 4099) & 0xff;
  bytes[bytes.length - 1] = 0x7f;
  return new Blob([bytes], { type: 'application/octet-stream' });
}

interface FakeCache {
  put: ReturnType<typeof vi.fn<(url: string, response: Response) => Promise<void>>>;
  stored: Map<string, { bytes: Uint8Array; type: string | null }>;
  opened: string[];
}

/**
 * A model bucket whose put() reads the whole body before it keeps the entry, as Cache Storage
 * does. `failures` are thrown by the first calls, in order, before the body is touched.
 */
function fakeModelCache(failures: unknown[] = []): FakeCache {
  const stored: FakeCache['stored'] = new Map();
  const opened: string[] = [];
  const pending = [...failures];
  const put = vi.fn(async (url: string, response: Response) => {
    if (pending.length > 0) throw pending.shift();
    stored.set(url, { bytes: new Uint8Array(await response.arrayBuffer()), type: response.headers.get('content-type') });
  });
  vi.stubGlobal('caches', {
    open: async (name: string) => {
      opened.push(name);
      return { put };
    },
  });
  return { put, stored, opened };
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

/** Byte equality without handing 16 MiB to the matcher's differ. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('model cache write (Cache Storage adapter)', () => {
  it('writes the blob whole, once, when the browser accepts it', async () => {
    const cache = fakeModelCache();
    const blob = largeBlob();
    const expected = await bytesOf(blob);
    const slice = vi.spyOn(blob, 'slice');

    expect(await cacheStorageBlobCache().put(URL_MODEL, blob)).toBe(true);

    expect(cache.opened).toEqual([MODEL_CACHE_NAME]);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(slice).not.toHaveBeenCalled();
    expect(sameBytes(cache.stored.get(URL_MODEL)!.bytes, expected)).toBe(true);
    expect(cache.stored.get(URL_MODEL)!.type).toBe('application/octet-stream');
  });

  it.each([
    ['TypeError (WebKit: Blob loading failed)', () => new TypeError('Blob loading failed')],
    ['NotReadableError', () => new DOMException('The I/O read operation failed.', 'NotReadableError')],
  ])('writes the same bytes from 8 MiB slices when the whole write fails with %s', async (_name, failure) => {
    const cache = fakeModelCache([failure()]);
    const blob = largeBlob();
    const expected = await bytesOf(blob);
    const slice = vi.spyOn(blob, 'slice');

    expect(await cacheStorageBlobCache().put(URL_MODEL, blob)).toBe(true);

    expect(cache.put).toHaveBeenCalledTimes(2);
    expect(cache.put.mock.calls.map((call) => call[0])).toEqual([URL_MODEL, URL_MODEL]);
    expect(slice.mock.calls).toEqual([
      [0, SLICE],
      [SLICE, 2 * SLICE],
      [2 * SLICE, 3 * SLICE],
    ]);
    const entry = cache.stored.get(URL_MODEL)!;
    expect(entry.bytes.byteLength).toBe(blob.size);
    expect(sameBytes(entry.bytes, expected)).toBe(true);
    expect(entry.type).toBe('application/octet-stream');
  });

  it.each([
    ['a full quota', () => new DOMException('Quota exceeded.', 'QuotaExceededError')],
    ['Chrome Incognito (UnknownError)', () => new DOMException("Failed to execute 'put' on 'Cache': Unexpected internal error.", 'UnknownError')],
    ['an error without a name', () => 'refused'],
  ])('does not retry what the storage refuses, %s: the error goes to core, which keeps the model in memory', async (_name, failure) => {
    const refused = failure();
    const cache = fakeModelCache([refused]);
    const blob = largeBlob();
    const slice = vi.spyOn(blob, 'slice');

    await expect(cacheStorageBlobCache().put(URL_MODEL, blob)).rejects.toBe(refused);

    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(slice).not.toHaveBeenCalled();
    expect(cache.stored.size).toBe(0);
  });

  it('throws the error of the second write when that fails too, and keeps nothing', async () => {
    const second = new DOMException('Quota exceeded.', 'QuotaExceededError');
    const cache = fakeModelCache([new TypeError('Blob loading failed'), second]);

    await expect(cacheStorageBlobCache().put(URL_MODEL, largeBlob())).rejects.toBe(second);

    expect(cache.put).toHaveBeenCalledTimes(2);
    expect(cache.stored.size).toBe(0);
  });

  it('retries a small entry (a verification marker) as it is', async () => {
    const cache = fakeModelCache([new TypeError('Load failed')]);
    const marker = new Blob(['a'.repeat(64) + ':308593401']);
    const slice = vi.spyOn(marker, 'slice');

    expect(await cacheStorageBlobCache().put(`${URL_MODEL}?doccloak-sha256-verified=x`, marker)).toBe(true);

    expect(cache.put).toHaveBeenCalledTimes(2);
    expect(slice).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(cache.stored.get(`${URL_MODEL}?doccloak-sha256-verified=x`)!.bytes)).toBe('a'.repeat(64) + ':308593401');
  });

  it('answers false without Cache Storage and writes nothing', async () => {
    vi.stubGlobal('caches', { open: async () => { throw new DOMException('denied', 'SecurityError'); } });

    expect(await cacheStorageBlobCache().put(URL_MODEL, largeBlob())).toBe(false);
  });
});
