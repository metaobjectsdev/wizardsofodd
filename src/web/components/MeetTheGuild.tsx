import { useState } from "react";
import { WIZARDS } from "../../personas/generated/wizards";

interface Props {
  /** Set of wizard ids currently enabled. */
  enabledIds: ReadonlySet<string>;
  /** Toggle a wizard on/off by id. */
  onToggle: (id: string) => void;
}

/**
 * Interactive guild gallery. Each wizard is a toggle button: click to
 * enable/disable, disabled wizards grey out (.guild-member-off). The technique
 * blurb is shown on hover/focus (and in the aria-label for screen readers), and
 * the line under the grid describes the wizard last tapped or focused, which is
 * how a touch screen (no hover) reaches the blurb.
 * Iterates the codegen'd WIZARDS array — adding a wizard via metadata adds a
 * card here with no TS edit.
 */
export function MeetTheGuild({ enabledIds, onToggle }: Props) {
  const count = enabledIds.size;
  const [peekId, setPeekId] = useState<string | null>(null);
  const peek = WIZARDS.find((w) => w.id === peekId);
  return (
    <section className="guild" aria-label="Meet the Guild">
      <h2>Meet the Guild</h2>
      <p className="guild-count" aria-live="polite">{count} of {WIZARDS.length} wizards will answer</p>
      <ul className="guild-grid">
        {WIZARDS.map((w) => {
          const on = enabledIds.has(w.id);
          return (
            <li key={w.id}>
              <button
                type="button"
                className={`guild-member${on ? "" : " guild-member-off"}`}
                aria-pressed={on}
                aria-label={`${w.name}, ${w.title}. ${on ? "Enabled" : "Disabled"}. ${w.techniqueBlurb}`}
                onClick={() => {
                  setPeekId(w.id);
                  onToggle(w.id);
                }}
                onFocus={() => setPeekId(w.id)}
              >
                <img className="portrait portrait-small" src={`/portraits/${w.id}.webp`} alt="" />
                <strong>{w.name}</strong>
                <span className="title">{w.title}</span>
                <span className="technique">{w.technique.replace(/-/g, " ")}</span>
                <span className="technique-blurb">{w.techniqueBlurb}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="guild-lens">
        {peek ? (
          <>
            <strong>{peek.name} {peek.title}</strong> ({peek.technique.replace(/-/g, " ")}). {peek.techniqueBlurb}
          </>
        ) : (
          "Tap a portrait to seat a wizard at the table or send them home."
        )}
      </p>
    </section>
  );
}
