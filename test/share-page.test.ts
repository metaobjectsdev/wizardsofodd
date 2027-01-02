import { describe, it, expect } from "vitest";
import { renderShareHtml } from "../src/render/share-html";
import { escapeHtml } from "../src/render/markdown-lite";
import type { CouncilWithTurns } from "../src/db/generated/Council.queries";

function fakeCouncil(overrides?: Partial<CouncilWithTurns>): CouncilWithTurns {
  return {
    council: {
      id: "abc12xyz",
      visitorId: "v",
      question: "What now?",
      status: "complete",
      verdictStance: "yes",
      verdictConfidence: 0.5,
      verdictMarkdown: "**Yes.**",
      verdictEvidenceQuality: "mixed",
      dissents: [],
      createdAt: 0,
      completedAt: 1,
    },
    turns: [
      {
        councilId: "abc12xyz",
        ordinal: 1,
        wizardId: "grumbel",
        wizardName: "Grumbel the Overcaffeinated",
        kind: "wizard",
        stance: "supports",
        takeMarkdown: "**Ship it.**",
        oneLineSummary: "Ship.",
        confidence: 0.7,
        keyClaims: ["A", "B"],
        citations: null,
      },
    ],
    ...overrides,
  } as unknown as CouncilWithTurns;
}

describe("renderShareHtml", () => {
  it("returns a full HTML document with OG meta + noindex", () => {
    const html = renderShareHtml(fakeCouncil());
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('property="og:title"');
    expect(html).toContain('property="og:description"');
    expect(html).toContain('property="og:image" content="https://wizardsofodd.com/portraits/verdict-seal.webp"');
    expect(html).toContain('name="robots" content="noindex"');
  });

  it("uses escapeHtml to escape HTML metacharacters in title and OG attributes", () => {
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
    const data = fakeCouncil();
    const html = renderShareHtml({
      ...data,
      council: {
        ...data.council,
        question: `Is <script>"a" & 'b'</script> safe?`,
        verdictMarkdown: `Use <tag> & "quotes"`,
      },
    });
    expect(html).toContain("&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('property="og:description" content="Use &lt;tag&gt; &amp; &quot;quotes&quot;"');
  });

  it("renders the question", () => {
    const html = renderShareHtml(fakeCouncil());
    expect(html).toContain("What now?");
  });

  it("renders each wizard turn", () => {
    const html = renderShareHtml(fakeCouncil());
    expect(html).toContain("Grumbel the Overcaffeinated");
    expect(html).toContain("Ship it");
  });

  it("renders the verdict markdown + stance", () => {
    const html = renderShareHtml(fakeCouncil());
    expect(html).toContain("Verdict of the Guild");
    expect(html).toMatch(/<strong>Yes\.?<\/strong>/);
  });

  it("emits a fallback page for partial/pending councils still in session", () => {
    const partial = fakeCouncil();
    const partialPatched = {
      ...partial,
      council: { ...partial.council, status: "partial", verdictStance: null, verdictMarkdown: null },
    } as unknown as CouncilWithTurns;
    const html = renderShareHtml(partialPatched);
    expect(html).toContain("still in session");
    expect(html).not.toContain('property="og:image"');
  });

  it("renders SharePage with question, kept turns, interruption notice, and ask-again link for an error council with turns", () => {
    const base = fakeCouncil();
    const interrupted = {
      ...base,
      council: { ...base.council, status: "error", verdictStance: null, verdictMarkdown: null },
    } as unknown as CouncilWithTurns;
    const html = renderShareHtml(interrupted);
    expect(html).toContain("<title>The Wizards of Odd weigh in on: What now?</title>");
    expect(html).toContain('property="og:title" content="The Wizards of Odd weigh in on: What now?"');
    expect(html).toMatch(/property="og:description" content="[^"]*cut short[^"]*"/i);
    expect(html).not.toContain('property="og:image"');
    expect(html).not.toContain("Verdict of the Guild");

    const qIdx = html.indexOf("What now?");
    const takeIdx = html.indexOf("Ship it.");
    const noticeIdx = html.indexOf("The tower went dark during this council. The takes above are what made it through.");
    const askIdx = html.indexOf('class="ask-again"');
    expect(qIdx).toBeGreaterThan(-1);
    expect(takeIdx).toBeGreaterThan(qIdx);
    expect(noticeIdx).toBeGreaterThan(takeIdx);
    expect(askIdx).toBeGreaterThan(noticeIdx);
  });

  it("renders a plain interruption page without mentioning takes above when an error council has no turns", () => {
    const base = fakeCouncil();
    const emptyError = {
      ...base,
      council: { ...base.council, status: "error", verdictStance: null, verdictMarkdown: null },
      turns: [],
    } as unknown as CouncilWithTurns;
    const html = renderShareHtml(emptyError);
    expect(html).toContain("The tower went dark during this council");
    expect(html).not.toMatch(/takes above/i);
    expect(html).not.toContain("still in session");
    expect(html).not.toContain('property="og:image"');
  });

  it("escapes HTML in the question on an interrupted council with kept turns", () => {
    const base = fakeCouncil();
    const xss = {
      ...base,
      council: {
        ...base.council,
        status: "error",
        question: `Try <img onerror=alert(1) src=x> now`,
        verdictStance: null,
        verdictMarkdown: null,
      },
    } as unknown as CouncilWithTurns;
    const html = renderShareHtml(xss);
    expect(html).not.toContain("<img onerror");
    expect(html).toContain("&lt;img onerror=alert(1) src=x&gt;");
    expect(html).toContain("Ship it.");
  });

  it("shows how each wizard leaned and a way to ask a question of your own", () => {
    const html = renderShareHtml(fakeCouncil());
    expect(html).toContain('class="leanings"');
    expect(html).toMatch(/<a href="\/">[^<]*question[^<]*<\/a>/);
  });
});
