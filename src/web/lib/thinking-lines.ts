// What each wizard is seen doing while the Guild waits on them, one line per
// wizard, written from their technique. An unknown id (a wizard added to the
// guild before a line is written for them) falls back to a plain line.
const THINKING_LINES: Readonly<Record<string, string>> = {
  grumbel: "is pouring another coffee and picturing how this goes wrong…",
  vexil: "is turning the question inside out…",
  lorekeeper: "is checking the footnotes…",
  ozzimandias: "is recalling how this ended last time…",
  pib: "is cutting the question into small pieces…",
  brik: "is digging down to the bedrock…",
  domino: "is watching what falls over next…",
  tally: "is working out who profits…",
  fabula: "is reaching for a far-fetched comparison…",
  nix: "is crossing things out…",
};

export function thinkingLine(wizardId: string): string {
  return THINKING_LINES[wizardId] ?? "is thinking it over…";
}
