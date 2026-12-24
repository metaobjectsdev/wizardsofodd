import { useCallback, useState } from "react";
import { DEFAULT_MAX_WIZARDS_PER_COUNCIL as MAX_WIZARDS } from "../../config/council-limits";
import { WIZARDS } from "../../personas/generated/wizards";

export const SELECTION_STORAGE_KEY = "woo_wizard_selection";

function seedDefault(): Set<string> {
  return new Set(WIZARDS.filter((w) => w.defaultEnabled).map((w) => w.id));
}

/** Read persisted selection, dropping ids no longer in the roster and any past the most a council seats. */
function loadSelection(): Set<string> {
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY);
    if (!raw) return seedDefault();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return seedDefault();
    const stored = new Set(parsed);
    const kept = new Set(WIZARDS.map((w) => w.id).filter((id) => stored.has(id)).slice(0, MAX_WIZARDS));
    // An empty stored selection (all ids stale, or the user had toggled every
    // wizard off before reloading) is not a useful saved state — re-seed to the
    // default set, mirroring selectRegistry's "never empty" fallback on the server.
    return kept.size > 0 ? kept : seedDefault();
  } catch {
    return seedDefault();
  }
}

export function useWizardSelection() {
  const [enabledIds, setEnabledIds] = useState<Set<string>>(loadSelection);

  const toggle = useCallback((id: string) => {
    setEnabledIds((prev) => {
      if (!prev.has(id) && prev.size >= MAX_WIZARDS) return prev;
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // storage denied/full — selection still works in-memory for this session
      }
      return next;
    });
  }, []);

  return { enabledIds, toggle, count: enabledIds.size };
}
