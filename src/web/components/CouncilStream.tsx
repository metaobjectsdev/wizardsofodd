import { useEffect, useRef, useState } from "react";
import { STREAM_STATUS, type StreamState, type WizardTurn } from "../hooks/useCouncilStream";
import { COUNCIL_EVENTS } from "../generated/council-frames";
import { StreamingWizardCard, WizardCard } from "./WizardCard";
import { VerdictCard } from "./VerdictCard";
import { portraitSrc, onPortraitError } from "./portrait";
import { WIZARDS } from "../../personas/generated/wizards";

interface Props {
  state: StreamState;
  /** The question that was asked, shown above the takes. */
  question?: string;
  /** Ids of the wizards asked to answer; those who have not spoken yet get a waiting seat. */
  roster?: readonly string[];
}

function formatTurnAnnouncement(turn: WizardTurn): string {
  if (turn.kind === COUNCIL_EVENTS.error) {
    return `${turn.wizardName}: ${turn.reason}`;
  }
  const pct = Math.round(turn.take.confidence * 100);
  return `${turn.wizardName}, ${turn.take.stance}, ${pct}% sure. ${turn.take.oneLineSummary} ${turn.take.takeMarkdown}`;
}

export function CouncilStream({ state, question, roster }: Props) {
  const sectionRef = useRef<HTMLElement>(null);
  const streaming = state.status === STREAM_STATUS.streaming;

  // Remember which wizards streamed live words so their finished card replaces
  // the streaming card in place without re-running the entry bounce animation.
  const streamedIdsRef = useRef<Set<string>>(new Set());
  if (state.slug === null) {
    streamedIdsRef.current.clear();
  } else if (state.draft) {
    streamedIdsRef.current.add(state.draft.wizardId);
  }

  // Screen-reader polite announcer: stays completely silent during wizard_delta
  // updates and announces each finished wizard turn (or error) once.
  const prevTurnCountRef = useRef<number>(state.wizardTurns.length);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const count = state.wizardTurns.length;
    if (count === 0) {
      prevTurnCountRef.current = 0;
      setAnnouncement("");
      return;
    }
    if (count > prevTurnCountRef.current) {
      const latest = state.wizardTurns[count - 1];
      if (latest) setAnnouncement(formatTurnAnnouncement(latest));
    }
    prevTurnCountRef.current = count;
  }, [state.wizardTurns]);

  // Bring the debate into view ONCE when it starts: the form sits below a tall
  // gallery, so without this the first take can land off screen. Never re-runs
  // as words or turns arrive, so the reader's scroll position is preserved.
  useEffect(() => {
    if (streaming) sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, [streaming]);

  if (state.status === STREAM_STATUS.idle) return null;
  const nameOf = (id: string) => WIZARDS.find((w) => w.id === id)?.name ?? id;

  // The Worker answers in guild order, so the first wizard still to speak is
  // the one thinking now (unless they are already streaming words in `draft`).
  const spoken = new Set(state.wizardTurns.map((t) => t.wizardId));
  const activeId = state.draft?.wizardId ?? null;
  const pending =
    streaming && !state.recovering && roster
      ? WIZARDS.filter((w) => roster.includes(w.id) && !spoken.has(w.id) && w.id !== activeId)
      : [];
  const thinking = activeId === null ? pending[0] : undefined;
  const waiting = activeId === null ? pending.slice(1) : pending;
  const clerkAtWork =
    streaming && !state.recovering && state.verdict === null && activeId === null && pending.length === 0 && state.wizardTurns.length > 0;

  return (
    <section className={`council${streaming ? " council-live" : ""}`} aria-label="The Guild speaks" ref={sectionRef}>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {question ? (
        <div className="question-block">
          <h2>The question</h2>
          <blockquote>{question}</blockquote>
        </div>
      ) : null}
      {streaming && roster && roster.length > 0 ? (
        <div className="council-status">
          <p className="council-progress" role="status">
            {state.wizardTurns.length} of {roster.length} wizards have spoken
          </p>
          <Twinkle />
        </div>
      ) : null}

      {state.wizardTurns.map((turn, i) => (
        <WizardCard
          key={`r0-${turn.wizardId}-${i}`}
          turn={turn}
          settled={streamedIdsRef.current.has(turn.wizardId)}
        />
      ))}

      {state.draft ? <StreamingWizardCard draft={state.draft} /> : null}

      {state.recovering ? (
        <article className="card card-thinking card-recovering" role="status">
          <p>
            The stream paused — still listening for the saved council…
            <Twinkle />
          </p>
        </article>
      ) : null}

      {thinking ? (
        <article className="card card-thinking" aria-label={`${thinking.name} is thinking`}>
          <img className="portrait" src={portraitSrc(thinking.id)} alt="" onError={onPortraitError} />
          <p>
            <strong>{thinking.name}</strong> {thinking.thinkingLine}
            <Twinkle />
          </p>
        </article>
      ) : null}
      {waiting.length > 0 ? (
        <div className="waiting">
          <span>Waiting their turn:</span>
          <ul>
            {waiting.map((w) => (
              <li key={w.id}>
                <img className="portrait portrait-mini" src={portraitSrc(w.id)} alt="" onError={onPortraitError} />
                {w.name}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {clerkAtWork ? (
        <article className="card card-thinking card-clerk" aria-label="The Clerk is writing the verdict">
          <img className="portrait seal" src="/portraits/verdict-seal.webp" alt="" onError={onPortraitError} />
          <p>
            <strong>The Clerk</strong> is weighing every word and warming the wax…
            <Twinkle />
          </p>
        </article>
      ) : null}

      {state.verdict ? <VerdictCard verdict={state.verdict} nameOf={nameOf} turns={state.wizardTurns} /> : null}

      {state.status === STREAM_STATUS.error ? (
        <article className="card card-stream-error">
          <div className="body">
            <p>{state.errorMessage}</p>
            {state.slug ? (
              <p className="saved-council-link">
                <a href={`/c/${state.slug}`}>View the saved council</a>
              </p>
            ) : null}
          </div>
        </article>
      ) : null}
    </section>
  );
}

/** Three small stars that twinkle in turn: the "still thinking" mark. */
function Twinkle() {
  return <span className="twinkle" aria-hidden="true"><i /><i /><i /></span>;
}
