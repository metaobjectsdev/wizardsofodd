import type { Wizard } from "../db/generated/Wizard";

/** The council that runs when the visitor hasn't chosen: every wizard whose data marks them defaultEnabled. */
export function defaultRoster(guild: readonly Wizard[]): readonly Wizard[] {
  return guild.filter((w) => w.defaultEnabled);
}

/**
 * The council roster for a request: the visitor's explicitly-selected wizard
 * ids (filtered to ones that exist, preserving guild order), or — when no
 * valid ids are supplied — the defaultEnabled set. Never returns empty: an
 * empty/unknown selection falls back to the default council.
 */
export function selectRoster(guild: readonly Wizard[], ids?: readonly string[]): readonly Wizard[] {
  if (ids && ids.length > 0) {
    const wanted = new Set(ids);
    const picked = guild.filter((w) => wanted.has(w.id));
    if (picked.length > 0) return picked;
  }
  return defaultRoster(guild);
}
