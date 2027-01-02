// The footer: the quietest place the design has. It uses native keyboard-
// operable elements — an anchor and a <details>/<summary> disclosure — and the
// note may only say what the Worker's code stores and sends.

const NOTE_PARAGRAPHS = [
  "When you ask the Guild, the site stores your question, the wizards' answers, the verdict and the time. Next to them it stores a random ID and a fingerprint of your IP address, which count your questions against the daily limits. The ID comes from a cookie that stays in your browser for a year. The fingerprint is a shortened hash: the address itself is not stored, but someone who already knows an address could check whether it matches.",
  "Every question gets its own page. Anyone who has the link can read the question, the answers and the verdict there, but not the ID or the fingerprint.",
  "Your question and the conversation go to Anthropic, which produces the answers. When the library search is switched on, your question itself goes to a search engine we run ourselves. Cloudflare hosts the site and checks that you are not a bot, so it sees your IP address. After repeated failed bot checks in one day, the fingerprint is blocked for seven days.",
  "Your choice of wizards is remembered in your browser. The site has no automatic deletion of stored questions.",
] as const;

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <details className="privacy-note">
        <summary>Privacy</summary>
        {NOTE_PARAGRAPHS.map((text, i) => (
          <p key={i}>{text}</p>
        ))}
      </details>
      <p className="colophon">
        <a href="https://metaobjects.dev">Built with MetaObjects</a>
      </p>
    </footer>
  );
}