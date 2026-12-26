// The footer: the quietest place the design has. Both entries are native
// keyboard-operable elements — an anchor and a <details>/<summary> disclosure —
// so the whole footer works without a pointer. The privacy note says only what
// the Worker's code actually stores and sends (see the PR body for the list
// with file and line); it promises nothing the code does not do.

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <details className="privacy-note">
        <summary>Privacy</summary>
        <p>
          When you ask the Guild, the site keeps your question, the wizards&rsquo; answers and the
          verdict, the time you asked, and a scrambled version of your IP address — a one-way hash,
          not the address itself — in its database. A random ID in a cookie on your browser, which
          lasts a year, counts your questions against the daily limits; it is tied to nothing else
          about you. If you fail the bot check over and over, the scrambled address is kept for
          seven days to keep you out. Your question and the conversation travel to Anthropic to
          produce the answers, and your IP address goes to Cloudflare&rsquo;s bot check; when the
          library search is switched on, your question may also go to a self-hosted search engine
          to find sources. Which wizards you have enabled is remembered only in your own browser.
          Nothing is deleted automatically — what the site stores stays until its keeper removes
          it.
        </p>
      </details>
      <p className="colophon">
        <a href="https://metaobjects.dev">Built with MetaObjects</a>
      </p>
    </footer>
  );
}