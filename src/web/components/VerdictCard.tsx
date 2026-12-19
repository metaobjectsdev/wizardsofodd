import type { Verdict, WizardTurn } from "../hooks/useCouncilStream";
import { COUNCIL_EVENTS } from "../generated/council-frames";
import { Markdown } from "./Markdown";
import { portraitSrc, onPortraitError } from "./portrait";

interface Props {
  verdict: Verdict;
  /** Lookup helper: wizardId → wizardName, for rendering dissent portraits. */
  nameOf?: (wizardId: string) => string;
  /** The wizards' turns. When given, the card shows how each one leaned. */
  turns?: readonly WizardTurn[];
}

export function VerdictCard({ verdict, nameOf, turns }: Props) {
  const agreements = verdict.agreements ?? [];
  const splits = verdict.splits ?? [];
  // A wizard who failed to answer has no stance, so has no place in the row.
  const leanings = (turns ?? []).flatMap((t) => (t.kind === COUNCIL_EVENTS.wizard ? [t] : []));
  return (
    <article className="card card-verdict" data-stance={verdict.stance} aria-label="Verdict of the Guild">
      <header className="verdict-crest">
        <span className="seal-stamp">
          <img className="portrait seal" src="/portraits/verdict-seal.webp" alt="" onError={onPortraitError} />
          <span className="sparks" aria-hidden="true"><i /><i /><i /><i /><i /></span>
        </span>
        <h2>Verdict of the Guild</h2>
        <p className="verdict-stance">
          <span className={`stance stance-${verdict.stance}`}>{formatStance(verdict.stance)}</span>
        </p>
        <p className="verdict-meta">
          <span className="confidence" title={`confidence ${verdict.confidence}`}>
            {Math.round(verdict.confidence * 100)}% sure
          </span>
          {", "}
          <span className={`evidence evidence-${verdict.evidenceQuality}`}>
            evidence: {verdict.evidenceQuality}
          </span>
        </p>
      </header>
      <div className="body">
        <Markdown source={verdict.takeMarkdown} className="take" />
        {leanings.length > 0 ? (
          <ul className="leanings" aria-label="How each wizard leaned">
            {leanings.map((t) => (
              <li key={t.wizardId} data-stance={t.take.stance}>
                <img className="portrait portrait-mini" src={portraitSrc(t.wizardId)} alt="" onError={onPortraitError} />
                <span className="lean-name">{nameOf ? nameOf(t.wizardId) : t.wizardName}</span>
                <span className={`stance stance-${t.take.stance}`}>{t.take.stance}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {agreements.length > 0 || splits.length > 0 || verdict.dissents.length > 0 ? (
          <details className="agreement-map">
            <summary>How the Guild agreed &amp; split</summary>
            {agreements.length > 0 ? (
              <div className="agreements">
                <h3>Where the Guild agreed</h3>
                <ul>{agreements.map((a, i) => <li key={i}>{a}</li>)}</ul>
              </div>
            ) : null}
            {splits.length > 0 ? (
              <div className="splits">
                <h3>Where they split</h3>
                <ul>{splits.map((s, i) => <li key={i}>{s}</li>)}</ul>
              </div>
            ) : null}
            {verdict.dissents.length > 0 ? (
              <div className="dissents">
                <h3>Dissents</h3>
                <ul>
                  {verdict.dissents.map((d, i) => (
                    <li key={i}>
                      <img
                        className="portrait portrait-mini"
                        src={portraitSrc(d.wizardId)}
                        alt=""
                        onError={onPortraitError}
                      />
                      <strong>{nameOf ? nameOf(d.wizardId) : d.wizardId}</strong>: {d.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </details>
        ) : null}
        {verdict.verifyNote ? <p className="verify-note">{verdict.verifyNote}</p> : null}
      </div>
    </article>
  );
}

function formatStance(s: string): string {
  // Pretty-print "it_depends" → "It Depends" etc.
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
