import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import { CouncilStream } from "../../src/web/components/CouncilStream";
import type { StreamState } from "../../src/web/hooks/useCouncilStream";

const base: StreamState = {
  status: "complete", slug: "abc",
  wizardTurns: [{ kind: "wizard", wizardId: "grumbel", wizardName: "Grumbel", take: { stance: "supports", takeMarkdown: "a take", oneLineSummary: "t", confidence: 0.5, keyClaims: [] } }],
  draft: null,
  recovering: false,
  verdict: { stance: "yes", confidence: 1, takeMarkdown: "the verdict", dissents: [], evidenceQuality: "thin" },
  errorMessage: null,
};

describe("CouncilStream", () => {
  it("renders the wizard turns and the verdict", () => {
    const { container } = render(<CouncilStream state={base} />);
    expect(container.textContent).toContain("Grumbel");
    expect(container.textContent).toContain("a take");
    expect(container.textContent).toContain("the verdict");
  });

  it("renders nothing while idle", () => {
    const { container } = render(<CouncilStream state={{ ...base, status: "idle" }} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows the asked question above the takes", () => {
    const { container } = render(<CouncilStream state={base} question="Should I quit?" />);
    expect(container.querySelector(".question-block blockquote")?.textContent).toBe("Should I quit?");
  });

  it("names who is thinking and who is still waiting while the Guild deliberates", () => {
    const { container } = render(
      <CouncilStream state={{ ...base, status: "streaming", verdict: null }} roster={["pib", "vexil", "grumbel"]} />,
    );
    // Roster order is the guild's order, not the order the ids were passed in.
    expect(container.querySelector(".card-thinking")?.textContent).toContain("Madame Vexil is turning the question inside out…");
    expect(container.querySelector(".waiting")?.textContent).toContain("Pib");
    expect(container.querySelector(".council-progress")?.textContent).toBe("1 of 3 wizards have spoken");
  });

  it("shows the Clerk at work once every wizard has spoken", () => {
    const { container } = render(
      <CouncilStream state={{ ...base, status: "streaming", verdict: null }} roster={["grumbel"]} />,
    );
    expect(container.querySelector(".card-thinking")?.textContent).toContain("The Clerk");
    expect(container.querySelector(".waiting")).toBeNull();
  });

  it("drops the waiting seats once the council is complete", () => {
    const { container } = render(<CouncilStream state={base} roster={["grumbel", "vexil"]} />);
    expect(container.querySelector(".card-thinking")).toBeNull();
    expect(container.querySelector(".waiting")).toBeNull();
    expect(container.querySelector(".council-progress")).toBeNull();
  });

  it("passes the wizards' leanings to the verdict", () => {
    const { container } = render(<CouncilStream state={base} />);
    expect(container.querySelectorAll(".leanings li")).toHaveLength(1);
  });

  it("shows the stream-error card on error and links to the saved council when slug is known", () => {
    const { container } = render(<CouncilStream state={{ ...base, status: "error", errorMessage: "boom" }} />);
    const err = container.querySelector(".card-stream-error");
    expect(err).toBeTruthy();
    expect(err?.textContent).toContain("boom");
    const link = err?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/c/abc");

    const { container: noSlug } = render(
      <CouncilStream state={{ ...base, slug: null, status: "error", errorMessage: "refused" }} />,
    );
    expect(noSlug.querySelector(".card-stream-error a")).toBeNull();
  });

  it("renders streaming words safely as data (no raw HTML), hides thinking for that wizard, and announces finished answer once", () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    const streamingStart: StreamState = {
      status: "streaming",
      slug: "abc",
      wizardTurns: [],
      draft: null,
      recovering: false,
      verdict: null,
      errorMessage: null,
    };
    const { container, rerender } = render(
      <CouncilStream state={streamingStart} roster={["grumbel", "vexil"]} />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".card-thinking")?.textContent).toContain("Grumbel");

    // First delta arrives (containing HTML/script payload — must stay plain text).
    const withDelta1: StreamState = {
      ...streamingStart,
      draft: { wizardId: "grumbel", wizardName: "Grumbel", text: 'Watch <img src=x onerror=alert(1)> **bold**' },
    };
    rerender(<CouncilStream state={withDelta1} roster={["grumbel", "vexil"]} />);
    const liveCard = container.querySelector(".card-streaming");
    expect(liveCard).toBeTruthy();
    expect(liveCard?.getAttribute("aria-live")).toBe("off");
    expect(liveCard?.querySelector("img.portrait")).toBeTruthy();
    // Raw <img> inside model text must NOT be parsed as an element.
    expect(liveCard?.querySelectorAll("img")).toHaveLength(1);
    expect(liveCard?.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(liveCard?.querySelector("strong")?.textContent).toBe("bold");
    // No duplicate thinking card while Grumbel is speaking; Vexil stays in waiting list.
    expect(container.querySelector(".card-thinking")).toBeNull();
    expect(container.querySelector(".waiting")?.textContent).toContain("Madame Vexil");
    // Screen reader polite announcer stays silent while deltas arrive; scroll is untouched.
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe("");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Second delta arrives — still silent to screen reader, still no scroll hijack.
    rerender(
      <CouncilStream
        state={{ ...withDelta1, draft: { ...withDelta1.draft!, text: withDelta1.draft!.text + " more." } }}
        roster={["grumbel", "vexil"]}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe("");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Finished wizard frame replaces the draft cleanly with card-settled and announces ONCE.
    rerender(
      <CouncilStream
        state={{
          ...streamingStart,
          draft: null,
          wizardTurns: [
            {
              kind: "wizard",
              wizardId: "grumbel",
              wizardName: "Grumbel",
              take: {
                stance: "opposes",
                takeMarkdown: "Finished validated take.",
                oneLineSummary: "Do not do it.",
                confidence: 0.85,
                keyClaims: ["Risk"],
              },
            },
          ],
        }}
        roster={["grumbel", "vexil"]}
      />,
    );
    expect(container.querySelector(".card-streaming")).toBeNull();
    expect(container.querySelector(".card-wizard.card-settled")).toBeTruthy();
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toContain("Finished validated take.");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("shows a 'still listening' card while polling the saved council after a pause", () => {
    const { container } = render(
      <CouncilStream
        state={{ ...base, status: "streaming", verdict: null, recovering: true }}
        roster={["grumbel"]}
      />,
    );
    expect(container.querySelector(".card-recovering")?.textContent).toMatch(/still listening/i);
    expect(container.querySelector(".card-clerk")).toBeNull();
  });
});
