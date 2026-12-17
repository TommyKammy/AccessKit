/**
 * Reading a request body within limits (ADR-059 §4; 05 §1 "実chunk byte、最大chunk処理数、deadline").
 *
 * The body stream is read chunk by chunk. The read bytes and the number of chunks are counted as they
 * arrive; past either limit the reader is cancelled and nothing more is read. The signal (the
 * request's deadline, or the client going away) cancels the reader too, so a pending read ends at
 * once. The reader's lock is always released.
 */

export interface BodyLimits {
  readonly maxBodyBytes: number;
  readonly maxBodyChunks: number;
}

export type BodyResult =
  | { readonly status: 'ok'; readonly bytes: Uint8Array }
  | { readonly status: 'too_large' }
  | { readonly status: 'bad_body' }
  | { readonly status: 'aborted' };

const EMPTY = new Uint8Array(0);

export async function readBody(body: ReadableStream<Uint8Array> | null, limits: BodyLimits, signal: AbortSignal): Promise<BodyResult> {
  if (signal.aborted) return { status: 'aborted' };
  if (body === null) return { status: 'ok', bytes: EMPTY };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return { status: 'bad_body' }; // already read or locked
  }
  const stop = (): void => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return { status: 'aborted' };
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        stop();
        return { status: 'bad_body' };
      }
      bytes += value.byteLength;
      count += 1;
      if (bytes > limits.maxBodyBytes || count > limits.maxBodyChunks) {
        stop();
        return { status: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return signal.aborted ? { status: 'aborted' } : { status: 'bad_body' };
  } finally {
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
  if (chunks.length === 1) return { status: 'ok', bytes: chunks[0]! };
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return { status: 'ok', bytes: all };
}
