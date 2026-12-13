import { HomePage } from "./pages/HomePage";

// The public Cloudflare Turnstile site key (safe to ship to clients — it pairs
// with the TURNSTILE_SECRET the Worker holds). vite.config.ts defines it at build
// time from wrangler.jsonc vars.TURNSTILE_SITE_KEY, and a production build fails
// when that key is missing or one of Cloudflare's test keys. There is no fallback
// here on purpose: a silent test-key default once shipped to production.
const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY;

export function App() {
  return <HomePage turnstileSiteKey={siteKey} />;
}
