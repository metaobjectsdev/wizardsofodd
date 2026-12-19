import { useEffect, useRef } from "react";
import { STREAM_STATUS, type StreamState } from "../hooks/useCouncilStream";
import { WizardCard } from "./WizardCard";
import { VerdictCard } from "./VerdictCard";
import { portraitSrc, onPortraitError } from "./portrait";
import { thinkingLine } from "../lib/thinking-lines";
import { WIZARDS } from "../../personas/generated/wizards";

interface Props {
  state: StreamState;
  /** The question that was asked, shown above the takes. */
  question?: string;
  /** Ids of the wizards asked to answer; those who have not spoken yet get a waiting seat. */
  roster?: readonly string[];
}

export function CouncilStream({ state, question, roster }: Props) {
  const sectionRef = useRef<HTMLElement>(null);
  const streaming = state.status === STREAM_STATUS.streaming;

  // Bring the debate into view when it starts: the form sits below a tall
  // gallery, so without this the first take can land off screen.
  useEffect(() => {
    if (streaming) sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, [streaming]);

  if (state.status === STREAM_STATUS.idle) return null;
  const nameOf = (id: string) => WIZARDS.find((w) => w.id === id)?.name ?? id;

  // The Worker answers in guild order, so the first wizard still to speak is
  // the one thinking now.
  const spoken = new Set(state.wizardTurns.map((t) => t.wizardId));
  const pending = streaming && roster ? WIZARDS.filter((w) => roster.includes(w.id) && !spoken.has(w.id)) : [];
  const [thinking, ...waiting] = pending;
  const clerkAtWork = streaming && state.verdict === null && pending.length === 0 && state.wizardTurns.length > 0;

  return (
    <section className={`council${streaming ? " council-live" : ""}`} aria-label="The Guild speaks" ref={sectionRef}>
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
        <WizardCard key={`r0-${turn.wizardId}-${i}`} turn={turn} />
      ))}

      {thinking ? (
        <article className="card card-thinking" aria-label={`${thinking.name} is thinking`}>
          <img className="portrait" src={portraitSrc(thinking.id)} alt="" onError={onPortraitError} />
          <p>
            <strong>{thinking.name}</strong> {thinkingLine(thinking.id)}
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
        <article className="card card-stream-error"><p>{state.errorMessage}</p></article>
      ) : null}
    </section>
  );
}

/** Three small stars that twinkle in turn: the "still thinking" mark. */
function Twinkle() {
  return <span className="twinkle" aria-hidden="true"><i /><i /><i /></span>;
}
