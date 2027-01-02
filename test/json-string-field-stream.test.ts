import { describe, it, expect } from "vitest";
import { JsonStringFieldExtractor } from "../src/llm/json-string-field-stream";

function feedInChunks(json: string, field: string, chunkSize: number): { joined: string; pieces: string[] } {
  const ex = new JsonStringFieldExtractor(field);
  const pieces: string[] = [];
  for (let i = 0; i < json.length; i += chunkSize) {
    const out = ex.push(json.slice(i, i + chunkSize));
    if (out.length > 0) pieces.push(out);
  }
  return { joined: pieces.join(""), pieces };
}

describe("JsonStringFieldExtractor", () => {
  it("extracts takeMarkdown identically for 1-char, 3-char, 7-char, and whole-string chunks", () => {
    const payload = {
      stance: "complicates",
      takeMarkdown:
        'Wait — **"don\'t"** touch\\slash / path\nLine 2\tindented\r\nDone.',
      oneLineSummary: "Hold off.",
      confidence: 0.72,
      keyClaims: ["A", "B"],
    };
    const json = JSON.stringify(payload);
    for (const size of [1, 2, 3, 7, 19, json.length]) {
      const { joined } = feedInChunks(json, "takeMarkdown", size);
      expect(joined, `chunkSize=${size}`).toBe(payload.takeMarkdown);
    }
  });

  it("handles \\uXXXX escapes and UTF-16 surrogate pairs split across chunk boundaries", () => {
    // Raw JSON with explicit \uXXXX escapes, including a surrogate pair for 🧙 (\uD83E\uDDD9)
    // and accented é (\u00e9).
    const json =
      '{"stance":"supports","takeMarkdown":"Caf\\u00e9 \\uD83E\\uDDD9 wizard\\n\\u2014done","oneLineSummary":"ok"}';
    const expected = (JSON.parse(json) as { takeMarkdown: string }).takeMarkdown;
    expect(expected).toBe("Café 🧙 wizard\n—done");

    for (const size of [1, 2, 3, 5]) {
      const { joined, pieces } = feedInChunks(json, "takeMarkdown", size);
      expect(joined, `chunkSize=${size}`).toBe(expected);
      // No emitted piece may contain a lone UTF-16 surrogate code unit.
      for (const p of pieces) {
        for (let i = 0; i < p.length; i += 1) {
          const cu = p.charCodeAt(i);
          if (cu >= 0xd800 && cu <= 0xdbff) {
            const next = p.charCodeAt(i + 1);
            expect(next, `lone high surrogate in piece ${JSON.stringify(p)}`).toBeGreaterThanOrEqual(0xdc00);
            expect(next).toBeLessThanOrEqual(0xdfff);
            i += 1;
          } else {
            expect(cu < 0xdc00 || cu > 0xdfff, `lone low surrogate in piece ${JSON.stringify(p)}`).toBe(true);
          }
        }
      }
    }
  });

  it("buffers a raw UTF-16 surrogate pair split between chunks", () => {
    const emoji = "🧙"; // 2 UTF-16 code units: 0xD83E, 0xDDD9
    const ex = new JsonStringFieldExtractor("takeMarkdown");
    const a = ex.push('{"takeMarkdown":"Hi ' + emoji[0]);
    const b = ex.push(emoji[1] + '!"}');
    expect(a).toBe("Hi ");
    expect(b).toBe("🧙!");
  });

  it("ignores decoy keys inside earlier string values and nested objects/arrays", () => {
    const payload = {
      oneLineSummary: 'He said {"takeMarkdown":"decoy in string"} and left',
      citations: [
        { title: "t", url: "https://example.com", takeMarkdown: "decoy in array object" },
      ],
      nested: { takeMarkdown: "decoy in nested object", arr: [{ takeMarkdown: "deep decoy" }] },
      takeMarkdown: "The real take.",
      confidence: 0.9,
    };
    const json = JSON.stringify(payload);
    for (const size of [1, 4, 13, json.length]) {
      expect(feedInChunks(json, "takeMarkdown", size).joined).toBe("The real take.");
    }
  });

  it("works regardless of property order and stops after the target string closes", () => {
    const first = JSON.stringify({ takeMarkdown: "First field!", stance: "supports" });
    const last = JSON.stringify({ confidence: 0.5, keyClaims: ["a", "b"], takeMarkdown: "Last field!" });
    expect(feedInChunks(first, "takeMarkdown", 2).joined).toBe("First field!");
    expect(feedInChunks(last, "takeMarkdown", 2).joined).toBe("Last field!");
  });

  it("preserves raw HTML/script text as plain data without interpreting it", () => {
    const html = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const json = JSON.stringify({ stance: "opposes", takeMarkdown: html });
    expect(feedInChunks(json, "takeMarkdown", 3).joined).toBe(html);
  });

  it("holds incomplete escapes safely when a piece never ends", () => {
    const ex = new JsonStringFieldExtractor("takeMarkdown");
    expect(ex.push('{"takeMarkdown":"Hello\\')).toBe("Hello");
    expect(ex.push("u00")).toBe("");
    // Stream ends without finishing \u00XX or closing quote — no crash, no garbage emitted.
  });
});
