import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { SiteFooter } from "../../src/web/components/SiteFooter";

// The footer's two entries are native elements — an anchor and a
// <details>/<summary> disclosure — so keyboard operation comes from the
// platform; these tests pin the markup that makes that true.

describe("SiteFooter", () => {
  it("links to MetaObjects from the footer", () => {
    const { getByRole } = render(<SiteFooter />);
    const link = getByRole("link", { name: /built with metaobjects/i });
    expect(link.getAttribute("href")).toBe("https://metaobjects.dev");
    expect(link.closest("footer.site-footer")).not.toBeNull();
  });

  it("carries the privacy note in the footer, openable by keyboard", () => {
    const { container } = render(<SiteFooter />);
    const footer = container.querySelector("footer.site-footer");
    expect(footer).not.toBeNull();
    const summary = footer?.querySelector(".privacy-note summary");
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toMatch(/privacy/i);
    // A native <details> keeps its content in the DOM and toggles with Enter/Space.
    const details = footer?.querySelector<HTMLDetailsElement>("details.privacy-note");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
  });

  it("says what the site stores and sends, without over-promising", () => {
    const { container } = render(<SiteFooter />);
    const note = Array.from(container.querySelectorAll(".privacy-note p"))
      .map((p) => p.textContent)
      .join(" ");
    // The facts the Worker's code actually implements, in the note's own words.
    expect(note).toMatch(/question/i);
    expect(note).toMatch(/shortened hash/i); // the IP is kept as a hash a knowing party could test
    expect(note).toMatch(/cookie/i);
    expect(note).toMatch(/Anthropic/i);
    expect(note).toMatch(/repeated failed bot checks in one day/i); // the block threshold
    expect(note).toMatch(/seven days/i); // the block's TTL
    expect(note).toMatch(/its own page/i); // the /c/<slug> share pages
    expect(note).toMatch(/no automatic deletion/i);
  });
});