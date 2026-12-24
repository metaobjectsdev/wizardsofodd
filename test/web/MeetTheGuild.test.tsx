import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { MeetTheGuild } from "../../src/web/components/MeetTheGuild";
import { DEFAULT_MAX_WIZARDS_PER_COUNCIL as MAX } from "../../src/config/council-limits";
import { WIZARDS } from "../../src/personas/generated/wizards";

const allIds = new Set(WIZARDS.map((w) => w.id));

describe("MeetTheGuild (interactive)", () => {
  it("renders one toggle button per wizard", () => {
    const { container } = render(<MeetTheGuild enabledIds={allIds} onToggle={vi.fn()} />);
    expect(container.querySelectorAll("button.guild-member")).toHaveLength(WIZARDS.length);
  });

  it("marks disabled wizards with aria-pressed=false and the off class", () => {
    const someOff = new Set([...allIds].filter((id) => id !== "brik"));
    const { container } = render(<MeetTheGuild enabledIds={someOff} onToggle={vi.fn()} />);
    const brikBtn = container.querySelector('button[aria-label*="Brik"]') as HTMLButtonElement;
    expect(brikBtn.getAttribute("aria-pressed")).toBe("false");
    expect(brikBtn.className).toContain("guild-member-off");
  });

  it("fires onToggle with the wizard id on click", () => {
    const onToggle = vi.fn();
    const { container } = render(<MeetTheGuild enabledIds={allIds} onToggle={onToggle} />);
    const btn = container.querySelector('button[aria-label*="Grumbel"]') as HTMLButtonElement;
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledWith("grumbel");
  });

  it("explains the portraits, then describes the wizard last touched", () => {
    const { container } = render(<MeetTheGuild enabledIds={allIds} onToggle={vi.fn()} />);
    const lens = container.querySelector(".guild-lens") as HTMLElement;
    expect(lens.textContent).toMatch(/portrait/i);
    fireEvent.click(container.querySelector('button[aria-label*="Grumbel"]') as HTMLButtonElement);
    expect(lens.textContent).toContain("Grumbel the Overcaffeinated");
    expect(lens.textContent).toContain(WIZARDS[0].techniqueBlurb);
  });

  it("shows the technique blurb and a live count", () => {
    const twoOn = new Set(["grumbel", "pib"]);
    const { container, getByText } = render(<MeetTheGuild enabledIds={twoOn} onToggle={vi.fn()} />);
    expect(container.textContent).toContain(WIZARDS[0].techniqueBlurb);
    expect(getByText(`2 of ${WIZARDS.length} wizards will answer`)).toBeTruthy();
  });

  it("says so when the table is full", () => {
    const full = new Set(WIZARDS.slice(0, MAX).map((w) => w.id));
    const { container } = render(<MeetTheGuild enabledIds={full} onToggle={vi.fn()} />);
    expect(container.querySelector(".guild-count")?.textContent).toMatch(/table is full/);
    expect(container.querySelectorAll('button[aria-disabled="true"]')).toHaveLength(WIZARDS.length - MAX);
  });
});
