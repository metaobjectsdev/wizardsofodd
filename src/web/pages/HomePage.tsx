import { useState } from "react";
import { MeetTheGuild } from "../components/MeetTheGuild";
import { AskForm } from "../components/AskForm";
import { CouncilStream } from "../components/CouncilStream";
import { ShareAffordance } from "../components/ShareAffordance";
import { SiteFooter } from "../components/SiteFooter";
import { STREAM_STATUS, useCouncilStream } from "../hooks/useCouncilStream";
import { useWizardSelection } from "../hooks/useWizardSelection";

interface Props {
  /** Site key threaded from Vite env var (VITE_TURNSTILE_SITE_KEY). */
  turnstileSiteKey: string;
}

export function HomePage({ turnstileSiteKey }: Props) {
  const { state, start } = useCouncilStream();
  const { enabledIds, toggle, count } = useWizardSelection();
  const isBusy = state.status === STREAM_STATUS.streaming;
  const isComplete = state.status === STREAM_STATUS.complete && state.slug !== null;
  // What was last asked and of whom: the stream state carries neither.
  const [asked, setAsked] = useState<{ question: string; roster: string[] } | null>(null);

  return (
    <>
      <main className="homepage">
        <header className="masthead">
          <h1><span>The Wizards</span> <span>of Odd</span></h1>
          <div className="flourish" aria-hidden="true">
            <span className="flourish-line" />
            <span className="flourish-star" />
            <span className="flourish-line" />
          </div>
          <p className="tagline">A guild of odd minds, each with its own way of thinking. Ask, and see your question through many lenses.</p>
        </header>
        <MeetTheGuild enabledIds={enabledIds} onToggle={toggle} />
        <AskForm
          siteKey={turnstileSiteKey}
          onSubmit={(question, token) => {
            const roster = [...enabledIds];
            setAsked({ question, roster });
            void start(question, token, roster);
          }}
          busy={isBusy}
          blocked={count === 0}
          blockedMessage="Enable at least one wizard to ask the Guild."
        />
        <CouncilStream state={state} question={asked?.question} roster={asked?.roster} />
        {isComplete && state.slug !== null ? <ShareAffordance slug={state.slug} /> : null}
        {isComplete ? <p className="ask-again"><a href="#ask">Ask the Guild something else</a></p> : null}
      </main>
      <SiteFooter />
    </>
  );
}
