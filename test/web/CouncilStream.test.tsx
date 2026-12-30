import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { CouncilStream } from "../../src/web/components/CouncilStream";
import type { StreamState } from "../../src/web/hooks/useCouncilStream";

const base: StreamState = {
  status: "complete", slug: "abc",
  wizardTurns: [{ kind: "wizard", wizardId: "grumbel", wizardName: "Grumbel", take: { stance: "supports", takeMarkdown: "a take", oneLineSummary: "t", confidence: 0.5, keyClaims: [] } }],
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

  it("shows the stream-error card on error", () => {
    const { container } = render(<CouncilStream state={{ ...base, status: "error", errorMessage: "boom" }} />);
    const err = container.querySelector(".card-stream-error");
    expect(err).toBeTruthy();
    expect(err?.textContent).toContain("boom");
  });
});
