// SSE text-protocol parser. Reads a ReadableStream<Uint8Array> body (from
// `fetch().body`), buffers partial frames across chunk boundaries, and yields
// raw { event, data } frames. Comment lines (such as `: waiting`) are ignored
// as frames, while any incoming bytes count as a sign of life for the optional
// idle timeout. Narrowing a raw frame to the declared, typed CouncilFrame union
// is the generated toCouncilFrame (src/web/generated/council-frames.ts, from
// metaobjects/sse-frames/), so adding an SSE event needs no change here.

/**
 * Raw frame as it comes off the wire — `event` is still an arbitrary string
 * because a malicious or out-of-date server could send an unknown event name.
 */
export interface RawCouncilFrame {
  event: string;
  data: unknown;
}

/** Thrown when no bytes (not even a `: waiting` comment) arrive before `idleTimeoutMs`. */
export class SseIdleTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Stream was silent for ${timeoutMs}ms`);
    this.name = "SseIdleTimeoutError";
  }
}

export interface ParseSseOptions {
  /** Abort reading and throw `SseIdleTimeoutError` if no bytes arrive within this many ms. */
  idleTimeoutMs?: number;
  /** Called if the idle timeout fires, before rejecting (e.g. to abort the underlying fetch). */
  onIdleTimeout?: () => void;
}

function readNext(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number | undefined,
  onIdleTimeout: (() => void) | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (idleTimeoutMs === undefined) return reader.read();
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const timer = setTimeout(() => {
      onIdleTimeout?.();
      void reader.cancel(new SseIdleTimeoutError(idleTimeoutMs)).catch(() => {});
      reject(new SseIdleTimeoutError(idleTimeoutMs));
    }, idleTimeoutMs);
    reader.read().then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  options: ParseSseOptions = {},
): AsyncGenerator<RawCouncilFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let readerDone = false;
  try {
    while (true) {
      const { done, value } = await readNext(reader, options.idleTimeoutMs, options.onIdleTimeout);
      if (done) {
        readerDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      // SSE frames are separated by a blank line ("\n\n").
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const frame = parseFrame(block);
        if (frame !== null) yield frame;
      }
    }
    const tail = decoder.decode().replace(/\r\n/g, "\n");
    if (tail.length > 0) buffer += tail;
    // Drain any trailing block (some servers don't end with \n\n).
    if (buffer.trim().length > 0) {
      const frame = parseFrame(buffer);
      if (frame !== null) yield frame;
    }
  } finally {
    if (!readerDone) {
      await reader.cancel().catch(() => {});
    }
  }
}

function parseFrame(block: string): RawCouncilFrame | null {
  const trimmed = block.trim();
  if (trimmed.length === 0) return null;
  const eventMatch = /^event:\s*(.+)$/m.exec(trimmed);
  const dataMatch = /^data:\s*(.+)$/m.exec(trimmed);
  if (!eventMatch || !dataMatch) return null;
  let data: unknown;
  try {
    data = JSON.parse(dataMatch[1]!.trim());
  } catch {
    return null;
  }
  return { event: eventMatch[1]!.trim(), data };
}
