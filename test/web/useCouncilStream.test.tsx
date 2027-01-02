import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  useCouncilStream,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_POLL_INTERVAL_MS,
} from "../../src/web/hooks/useCouncilStream";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockEmptyStream() {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("useCouncilStream.start", () => {
  it("includes wizardIds in the POST body when provided", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockEmptyStream());
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok", ["grumbel", "brik"]); });
    const [, init] = fetchSpy.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      question: "q?", cfTurnstileToken: "tok", wizardIds: ["grumbel", "brik"],
    });
  });

  it("dispatches declared frames from the stream and skips undeclared events", async () => {
    const wire =
      'event: council\ndata: {"id":"abc12xyz"}\n\n' +
      'event: future_event\ndata: {"x":1}\n\n' +
      'event: error\ndata: {"wizardId":"pib","wizardName":"Pib","reason":"lost"}\n\n' +
      'event: done\ndata: {"ok":true}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(wire)); c.close(); },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });
    expect(result.current.state.status).toBe("complete");
    expect(result.current.state.slug).toBe("abc12xyz");
    expect(result.current.state.wizardTurns).toHaveLength(1);
    expect(result.current.state.wizardTurns[0]!.wizardId).toBe("pib");
  });

  it("omits wizardIds when not provided (back-compat)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockEmptyStream());
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });
    const [, init] = fetchSpy.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ question: "q?", cfTurnstileToken: "tok" });
  });

  it("shows the API's own refusal message for a 429, not the HTTP status", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "The Guild requires proof you are not a ghost." }), {
        status: 429,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });
    expect(result.current.state.status).toBe("error");
    expect(result.current.state.errorMessage).toBe("The Guild requires proof you are not a ghost.");
  });

  it("falls back to the HTTP status when the refusal carries no message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 }));
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });
    expect(result.current.state.errorMessage).toBe("The tower went dark: Council failed: HTTP 502");
  });

  it("clears an unfinished draft and surfaces a stream error when EOF arrives without done and the saved council errored", async () => {
    const wire =
      'event: council\ndata: {"id":"abc12xyz"}\n\n' +
      'event: wizard_delta\ndata: {"wizardId":"grumbel","wizardName":"Grumbel","delta":"half-written"}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(wire)); c.close(); },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/council") {
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      // Saved council already marked error on server -> stops immediately without polling.
      return new Response(
        JSON.stringify({ council: { id: "abc12xyz", question: "q?", status: "error", createdAt: 1 }, turns: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });
    expect(result.current.state.status).toBe("error");
    expect(result.current.state.recovering).toBe(false);
    expect(result.current.state.slug).toBe("abc12xyz");
    expect(result.current.state.draft).toBeNull();
    expect(result.current.state.wizardTurns).toEqual([]);
    expect(result.current.state.errorMessage).toMatch(/connection ended/i);
    // Checked saved council once; NEVER posted a second council.
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(["/api/council", "/c/abc12xyz.json"]);
  });

  it("stays alive through a 60-second silent verdict when ': waiting' arrives every 5 seconds", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('event: council\ndata: {"id":"abc12xyz"}\n\n'));
          c.enqueue(
            enc.encode(
              'event: wizard\ndata: {"wizardId":"grumbel","wizardName":"Grumbel","take":{"stance":"supports","takeMarkdown":"hi","oneLineSummary":"hi","confidence":0.8,"keyClaims":["a"]}}\n\n',
            ),
          );
          let elapsed = 0;
          const iv = setInterval(() => {
            elapsed += 5_000;
            if (elapsed < 60_000) {
              c.enqueue(enc.encode(": waiting\n\n"));
            } else {
              clearInterval(iv);
              c.enqueue(
                enc.encode(
                  'event: verdict\ndata: {"verdict":{"stance":"yes","confidence":0.85,"takeMarkdown":"Agreed.","dissents":[],"evidenceQuality":"strong"}}\n\n',
                ),
              );
              c.enqueue(enc.encode('event: done\ndata: {"ok":true}\n\n'));
              c.close();
            }
          }, 5_000);
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const { result } = renderHook(() => useCouncilStream());
    let done!: Promise<void>;
    act(() => {
      done = result.current.start("q?", "tok");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await done;
    });

    expect(result.current.state.status).toBe("complete");
    expect(result.current.state.verdict?.takeMarkdown).toBe("Agreed.");
    expect(result.current.state.wizardTurns).toHaveLength(1);
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(["/api/council"]);
  });

  it("recovers the saved verdict on a cut connection without starting a second council", async () => {
    const wire =
      'event: council\ndata: {"id":"abc12xyz"}\n\n' +
      'event: wizard\ndata: {"wizardId":"grumbel","wizardName":"Grumbel","take":{"stance":"supports","takeMarkdown":"hi","oneLineSummary":"hi","confidence":0.8,"keyClaims":["a"]}}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(wire)); c.close(); },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/council") {
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          council: {
            id: "abc12xyz",
            question: "q?",
            status: "complete",
            verdictStance: "yes",
            verdictConfidence: 0.9,
            verdictMarkdown: "Recovered verdict.",
            verdictEvidenceQuality: "strong",
            dissents: [],
            verdictAgreements: ["All agree."],
            verdictSplits: null,
            verdictVerifyNote: "Verify.",
            createdAt: 1,
            completedAt: 2,
          },
          turns: [
            {
              wizardId: "grumbel",
              wizardName: "Grumbel",
              kind: "wizard",
              stance: "supports",
              takeMarkdown: "hi",
              oneLineSummary: "hi",
              confidence: 0.8,
              keyClaims: ["a"],
              citations: null,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { result } = renderHook(() => useCouncilStream());
    await act(async () => { await result.current.start("q?", "tok"); });

    expect(result.current.state.status).toBe("complete");
    expect(result.current.state.slug).toBe("abc12xyz");
    expect(result.current.state.verdict?.takeMarkdown).toBe("Recovered verdict.");
    expect(result.current.state.verdict?.agreements).toEqual(["All agree."]);
    expect(result.current.state.wizardTurns).toHaveLength(1);
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(["/api/council", "/c/abc12xyz.json"]);
  });

  it("stops waiting after 20 seconds of silence and recovers the saved verdict (never a second council)", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    let streamAborted = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/council") {
        init?.signal?.addEventListener("abort", () => { streamAborted = true; });
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('event: council\ndata: {"id":"silent99"}\n\n'));
            // Complete silence afterwards — not even ': waiting'.
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          council: {
            id: "silent99",
            question: "q?",
            status: "complete",
            verdictStance: "no",
            verdictConfidence: 0.7,
            verdictMarkdown: "Saved despite silence.",
            verdictEvidenceQuality: "thin",
            dissents: [],
            createdAt: 1,
            completedAt: 2,
          },
          turns: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { result } = renderHook(() => useCouncilStream());
    let done!: Promise<void>;
    act(() => {
      done = result.current.start("q?", "tok");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      await done;
    });

    expect(streamAborted).toBe(true);
    expect(result.current.state.status).toBe("complete");
    expect(result.current.state.verdict?.takeMarkdown).toBe("Saved despite silence.");
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(["/api/council", "/c/silent99.json"]);
  });

  it("polls the saved council every 5 seconds while still unfinished and recovers the verdict when it lands", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    let polls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/council") {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('event: council\ndata: {"id":"poll1234"}\n\n'));
            c.close(); // Cut connection right away while server is still writing verdict.
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      polls += 1;
      if (polls < 3) {
        return new Response(
          JSON.stringify({ council: { id: "poll1234", question: "q?", status: "partial", createdAt: 1 }, turns: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          council: {
            id: "poll1234",
            question: "q?",
            status: "complete",
            verdictStance: "yes",
            verdictConfidence: 0.85,
            verdictMarkdown: "Arrived on poll 3.",
            verdictEvidenceQuality: "mixed",
            dissents: [],
            createdAt: 1,
            completedAt: 2,
          },
          turns: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { result } = renderHook(() => useCouncilStream());
    let done!: Promise<void>;
    act(() => {
      done = result.current.start("q?", "tok");
    });

    // After initial poll returns partial, UI enters recovering state (still listening).
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.state.recovering).toBe(true);
    expect(result.current.state.status).toBe("streaming");

    // Advance 2 poll intervals (10s) -> poll #3 returns complete with verdict.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INTERVAL_MS);
      await done;
    });

    expect(polls).toBe(3);
    expect(result.current.state.recovering).toBe(false);
    expect(result.current.state.status).toBe("complete");
    expect(result.current.state.verdict?.takeMarkdown).toBe("Arrived on poll 3.");
    expect(fetchSpy.mock.calls.filter(([u]) => String(u) === "/api/council")).toHaveLength(1);
  });

  it("polls every 5 seconds for at most 60 seconds when silent and unfinished, then reports error and keeps slug for linking", async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/council") {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('event: council\ndata: {"id":"silent88"}\n\n'));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({ council: { id: "silent88", question: "q?", status: "partial", createdAt: 1 }, turns: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { result } = renderHook(() => useCouncilStream());
    let done!: Promise<void>;
    act(() => {
      done = result.current.start("q?", "tok");
    });
    // First 20s of silence triggers recovery; then up to 60s of 5s polling.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(result.current.state.recovering).toBe(true);

    await act(async () => {
      for (let t = 0; t < RECOVERY_MAX_WAIT_MS; t += RECOVERY_POLL_INTERVAL_MS) {
        await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INTERVAL_MS);
      }
      await done;
    });

    expect(result.current.state.recovering).toBe(false);
    expect(result.current.state.status).toBe("error");
    expect(result.current.state.slug).toBe("silent88");
    expect(result.current.state.errorMessage).toMatch(/quiet/i);
    // Exactly 1 POST /api/council (never a second council/payment) + multiple read-only GETs.
    expect(fetchSpy.mock.calls.filter(([u]) => String(u) === "/api/council")).toHaveLength(1);
    const polls = fetchSpy.mock.calls.filter(([u]) => String(u) === "/c/silent88.json");
    expect(polls.length).toBeGreaterThanOrEqual(12);
  });
});
