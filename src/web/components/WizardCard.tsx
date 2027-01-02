import type { StreamingDraft, WizardTurn } from "../hooks/useCouncilStream";
import { COUNCIL_EVENTS } from "../generated/council-frames";
import { Markdown } from "./Markdown";
import { portraitSrc, onPortraitError } from "./portrait";

interface Props {
  turn: WizardTurn;
  /** True when this card replaces a live streaming card for the same wizard (suppresses re-entry animation jump). */
  settled?: boolean;
}

// One wizard's contribution. Portrait is derived by convention
// (/portraits/<id>.webp) so adding/removing a wizard doesn't need a UI edit.
// On unknown wizard id (historical share page after a wizard was removed),
// the broken portrait is hidden via onError; the wizardName carries through.
export function WizardCard({ turn, settled }: Props) {
  const portrait = portraitSrc(turn.wizardId);
  const settledClass = settled ? " card-settled" : "";
  if (turn.kind === COUNCIL_EVENTS.error) {
    return (
      <article className={`card card-error${settledClass}`} aria-label={`${turn.wizardName} error`}>
        <img className="portrait" src={portrait} alt="" onError={onPortraitError} />
        <div className="body">
          <header>
            <h2>{turn.wizardName}</h2>
            <span className="stance stance-error">unable</span>
          </header>
          <p className="reason">{turn.reason ?? "(unknown error)"}</p>
        </div>
      </article>
    );
  }
  const { take } = turn;
  return (
    <article className={`card card-wizard${settledClass}`} data-stance={take.stance} aria-label={turn.wizardName}>
      <img className="portrait" src={portrait} alt="" onError={onPortraitError} />
      <div className="body">
        <header>
          <h2>{turn.wizardName}</h2>
          <span className={`stance stance-${take.stance}`}>{take.stance}</span>
          <span className="confidence" title={`confidence ${take.confidence}`}>
            {Math.round(take.confidence * 100)}% sure
          </span>
        </header>
        <p className="summary">{take.oneLineSummary}</p>
        <Markdown source={take.takeMarkdown} className="take" />
        {take.keyClaims.length > 0 ? (
          <details className="key-claims">
            <summary>Key claims</summary>
            <ul>
              {take.keyClaims.map((c, i) => <li key={i}>{c}</li>)}
            </ul>
          </details>
        ) : null}
        {take.citations && take.citations.length > 0 ? (
          <details className="citations">
            <summary>Sources</summary>
            <ol>
              {take.citations.map((c, i) => (
                <li key={i}>
                  <a href={c.url} target="_blank" rel="noopener noreferrer">{c.title}</a>
                </li>
              ))}
            </ol>
          </details>
        ) : null}
      </div>
    </article>
  );
}

/**
 * In-flight wizard card showing unvalidated words as they arrive. Uses the same
 * layout and escape-first Markdown renderer as WizardCard, and marks itself
 * aria-live="off" so screen readers wait for the finished checked answer.
 */
export function StreamingWizardCard({ draft }: { draft: StreamingDraft }) {
  const portrait = portraitSrc(draft.wizardId);
  return (
    <article
      className="card card-wizard card-streaming"
      aria-label={`${draft.wizardName} is speaking`}
      aria-busy="true"
      aria-live="off"
    >
      <img className="portrait" src={portrait} alt="" onError={onPortraitError} />
      <div className="body">
        <header>
          <h2>{draft.wizardName}</h2>
          <span className="stance stance-speaking">speaking</span>
        </header>
        <div className="take-live">
          <Markdown source={draft.text} className="take" />
          <span className="streaming-caret" aria-hidden="true" />
        </div>
      </div>
    </article>
  );
}
