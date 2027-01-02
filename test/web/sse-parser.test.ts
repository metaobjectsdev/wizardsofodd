import { describe, it, expect, vi, afterEach } from "vitest";
import { parseSseStream, SseIdleTimeoutError, type RawCouncilFrame } from "../../src/web/lib/sse-parser";

afterEach(() => vi.useRealTimers());

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

async function collect(s: ReadableStream<Uint8Array>): Promise<RawCouncilFrame[]> {
  const frames: RawCouncilFrame[] = [];
  for await (const f of parseSseStream(s)) frames.push(f);
  return frames;
}

describe("parseSseStream", () => {
  it("parses a single council frame", async () => {
    const frames = await collect(streamFrom(['event: council\ndata: {"id":"abc12xyz"}\n\n']));
    expect(frames).toEqual([{ event: "council", data: { id: "abc12xyz" } }]);
  });

  it("parses a multi-frame stream", async () => {
    const frames = await collect(streamFrom([
      'event: council\ndata: {"id":"abc"}\n\n',
      'event: wizard\ndata: {"wizardId":"grumbel","wizardName":"G","take":{"stance":"supports","takeMarkdown":"hi","oneLineSummary":"h","confidence":0.5,"keyClaims":["a"]}}\n\n',
      'event: done\ndata: {"ok":true}\n\n',
    ]));
    expect(frames).toHaveLength(3);
    expect(frames[0].event).toBe("council");
    expect(frames[1].event).toBe("wizard");
    expect(frames[2].event).toBe("done");
  });

  it("handles a frame split across two chunks", async () => {
    const frames = await collect(streamFrom([
      'event: council\ndata: {"id":"',
      'abc12xyz"}\n\n',
    ]));
    expect(frames).toEqual([{ event: "council", data: { id: "abc12xyz" } }]);
  });

  it("handles multiple frames concatenated in one chunk", async () => {
    const frames = await collect(streamFrom([
      'event: council\ndata: {"id":"abc"}\n\nevent: done\ndata: {"ok":true}\n\n',
    ]));
    expect(frames).toHaveLength(2);
  });

  it("splits frames when a CRLF line ending straddles two chunks", async () => {
    const frames = await collect(streamFrom([
      'event: council\r\ndata: {"id":"abc"}\r\n\r',
      '\nevent: done\r\ndata: {"ok":true}\r\n\r\n',
    ]));
    expect(frames).toEqual([
      { event: "council", data: { id: "abc" } },
      { event: "done", data: { ok: true } },
    ]);
  });

  it("ignores trailing whitespace-only data", async () => {
    const frames = await collect(streamFrom(['event: council\ndata: {"id":"abc"}\n\n   \n\n']));
    expect(frames).toHaveLength(1);
  });

  it("ignores ': waiting' comment lines as frames while treating them as signs of life", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('event: council\ndata: {"id":"abc"}\n\n'));
        let ticks = 0;
        const iv = setInterval(() => {
          ticks += 1;
          if (ticks <= 12) {
            controller.enqueue(enc.encode(": waiting\n\n"));
          } else {
            clearInterval(iv);
            controller.enqueue(enc.encode('event: done\ndata: {"ok":true}\n\n'));
            controller.close();
          }
        }, 5_000);
      },
    });

    const frames: RawCouncilFrame[] = [];
    const run = (async () => {
      for await (const f of parseSseStream(stream, { idleTimeoutMs: 20_000 })) {
        frames.push(f);
      }
    })();

    await vi.advanceTimersByTimeAsync(65_000);
    await run;
    expect(frames).toEqual([
      { event: "council", data: { id: "abc" } },
      { event: "done", data: { ok: true } },
    ]);
  });

  it("throws SseIdleTimeoutError when nothing arrives within idleTimeoutMs", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    let onTimeoutCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('event: council\ndata: {"id":"abc"}\n\n'));
        // Never sends anything else.
      },
    });

    const frames: RawCouncilFrame[] = [];
    const run = (async () => {
      for await (const f of parseSseStream(stream, {
        idleTimeoutMs: 20_000,
        onIdleTimeout: () => { onTimeoutCalled = true; },
      })) {
        frames.push(f);
      }
    })();
    const rejection = expect(run).rejects.toThrow(SseIdleTimeoutError);
    await vi.advanceTimersByTimeAsync(20_000);
    await rejection;
    expect(frames).toHaveLength(1);
    expect(onTimeoutCalled).toBe(true);
  });
});
