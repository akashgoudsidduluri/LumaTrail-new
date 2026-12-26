import { describe, expect, it } from 'vitest';
import { readJson } from '../sync-client';

// Streaming cap: readJson must stop at the byte cap while reading, not
// buffer the whole body with text() and measure it afterwards.
function streamResponse(
  chunks: Uint8Array[],
  opts: { contentLength?: number; endless?: boolean } = {},
): { res: Response; state: { reads: number; cancelled: boolean; textCalled: boolean } } {
  const state = { reads: 0, cancelled: false, textCalled: false };
  const res = {
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' && opts.contentLength !== undefined ? String(opts.contentLength) : null,
    },
    body: {
      getReader: () => ({
        read: async () => {
          state.reads += 1;
          if (opts.endless) return { done: false, value: chunks[0] };
          const value = chunks[state.reads - 1];
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        cancel: async () => {
          state.cancelled = true;
        },
        releaseLock: () => undefined,
      }),
      cancel: async () => {
        state.cancelled = true;
      },
    },
    text: async () => {
      state.textCalled = true;
      throw new Error('text() must not be used when a stream exists');
    },
  } as unknown as Response;
  return { res, state };
}

const enc = (s: string) => new TextEncoder().encode(s);

describe('sync readJson streaming cap', () => {
  it('parses chunked JSON under the cap without text()', async () => {
    const { res, state } = streamResponse([enc('{"tok'), enc('en":"abc","n":1}')]);
    await expect(readJson(res, 1024)).resolves.toEqual({ token: 'abc', n: 1 });
    expect(state.textCalled).toBe(false);
    expect(state.cancelled).toBe(false);
  });

  it('cancels the reader at the cap on an endless body and throws', async () => {
    const { res, state } = streamResponse([enc('x'.repeat(1000))], { endless: true });
    await expect(readJson(res, 2500)).rejects.toThrow('Sync server response too large');
    expect(state.cancelled).toBe(true);
    expect(state.textCalled).toBe(false);
    // Bounded reads: cap crossed on the 3rd 1000-byte chunk, then stop —
    // the rest of the body is never pulled into memory.
    expect(state.reads).toBeLessThanOrEqual(3);
  });

  it('exactly at cap passes, one byte over throws', async () => {
    const atCap = streamResponse([enc('{"a":"12345678"}')]); // 16 bytes
    await expect(readJson(atCap.res, 16)).resolves.toEqual({ a: '12345678' });
    const overCap = streamResponse([enc('{"a":"123456789"}')]); // 17 bytes
    await expect(readJson(overCap.res, 16)).rejects.toThrow('too large');
    expect(overCap.state.cancelled).toBe(true);
  });

  it('declared Content-Length over cap refused before any read', async () => {
    const { res, state } = streamResponse([enc('{"token":"abc"}')], { contentLength: 10_000_000 });
    await expect(readJson(res, 1024)).rejects.toThrow('Sync server response too large');
    expect(state.reads).toBe(0);
    expect(state.cancelled).toBe(true);
    expect(state.textCalled).toBe(false);
  });

  it('empty, invalid and non-object JSON read as {} (unchanged contract)', async () => {
    await expect(readJson(streamResponse([]).res, 1024)).resolves.toEqual({});
    await expect(readJson(streamResponse([enc('{nope')]).res, 1024)).resolves.toEqual({});
    await expect(readJson(streamResponse([enc('[1,2]')]).res, 1024)).resolves.toEqual({});
  });
});
