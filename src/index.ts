import type { Context } from "hono";
import { Hono } from "hono";
import { convene } from "./council/orchestrator";
import { selectRoster } from "./council/roster-selection";
import { GUILD } from "./personas/generated/guild";
import { search } from "./llm/web-search";
import { verifyTurnstile } from "./middleware/turnstile";
import { blockIp, closedState, hashIp, isBlocked } from "./spend/controls";
import { admitCouncil, countTurnstileFailure, releaseReservation, type Admission } from "./spend/ledger";
import { councilReserveMicroUsd, readLimits, type SpendLimits } from "./spend/limits";
import { CouncilMeter } from "./spend/meter";
import { getDb, type Db } from "./db/client";
import {
  insertCouncil,
  recordWizardTurn,
  recordErrorTurn,
  finalizeCouncil,
  setCouncilError,
} from "./db/queries";
import { registerShareRoutes } from "./handlers/share";
import { registerHealthRoutes } from "./handlers/health";
import { registerVersionRoutes } from "./handlers/version";
import { COUNCIL_EVENTS, encodeCouncilFrame, type CouncilFrame } from "./web/generated/council-frames";
import { CouncilRequestInsertSchema, type CouncilRequest } from "./db/generated/CouncilRequest";

/** How often (ms) the council SSE stream sends a `: waiting` comment line during silent waits. */
export const SSE_KEEPALIVE_MS = 5_000;

export interface Env {
  ASSETS: Fetcher;
  RATE_LIMIT: KVNamespace;
  DB: D1Database;
  ANTHROPIC_API_KEY: string;
  MAX_QUESTIONS_PER_DAY: string;
  GLOBAL_MAX_PER_DAY: string;
  KILL_SWITCH: string;
  IP_MAX_PER_DAY: string;
  MAX_WIZARDS_PER_COUNCIL: string;
  /** Dollar limits; src/spend/limits.ts holds the defaults and what each one covers. */
  DAILY_SPEND_CAP_USD: string;
  MONTHLY_SPEND_CAP_USD: string;
  DAILY_SPEND_WARN_USD: string;
  MONTHLY_SPEND_WARN_USD: string;
  SOURCE_DAILY_SPEND_CAP_USD: string;
  BURST_SPEND_CAP_USD: string;
  TURNSTILE_FAILURES_PER_DAY: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET: string;
  SEARCH_URL: string;
  /** Optional CF Access service-token credentials so the Worker can reach a CF-Access-protected search endpoint. */
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** Optional API token so the Worker can reach a search endpoint that uses Bearer authentication. */
  SEARCH_API_TOKEN?: string;
}

const app = new Hono<{ Bindings: Env }>();

registerHealthRoutes(app);
registerVersionRoutes(app);

// Pull the woo_vid value out of a Cookie header that may contain other cookies,
// e.g. "a=b; woo_vid=...; c=d". Only the shape we mint counts, so that a made-up
// value cannot become an arbitrarily long ledger key.
function readVisitorId(cookieHeader: string | undefined): string | null {
  return cookieHeader?.match(/(?:^|;\s*)woo_vid=([0-9a-f-]{36})(?:;|$)/)?.[1] ?? null;
}

const REFUSALS = {
  killed: "The Guild has closed its doors for now.",
  tripped: "The Guild has closed its doors for today; return tomorrow.",
  "no-address": "The Guild cannot tell where you are calling from.",
  blocked: "The Guild no longer answers this dwelling.",
  turnstile: "The Guild requires proof you are not a ghost.",
  global: "The Guild is overwhelmed today; return tomorrow.",
  spend: "The Guild has spent all its candles for now; return tomorrow.",
  visitor: "You have asked the Guild enough for one day. Return tomorrow.",
  "visitor-spend": "You have asked the Guild enough for one day. Return tomorrow.",
  ip: "This dwelling has consulted the Guild enough today.",
  "ip-spend": "This dwelling has consulted the Guild enough today.",
} as const;

// ---------------------------------------------------------------------------
// Gate helper for POST /api/council, cheapest check first: site closed → address
// known and not blocked → Turnstile → the ledger, which admits the council against
// every count and dollar limit in one step (src/spend/ledger.ts).
// Every gate fails closed: an error here ends the request before any LLM call.
// ---------------------------------------------------------------------------
type GateOk = { ok: true; visitorId: string; setCookie?: string; admission: Admission };
type GateFail = { ok: false; response: Response };

async function runGates(
  c: Context<{ Bindings: Env }>,
  db: Db,
  limits: SpendLimits,
  wizardCount: number,
  cfTurnstileToken: string | undefined,
): Promise<GateOk | GateFail> {
  const refuse = (reason: keyof typeof REFUSALS, setCookie?: string): GateFail => {
    const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
    if (setCookie) headers.set("set-cookie", setCookie);
    return { ok: false, response: new Response(JSON.stringify({ error: REFUSALS[reason] }), { status: 429, headers }) };
  };

  const closed = await closedState(c.env);
  if (closed) return refuse(closed);

  // Cloudflare always sets this header (and `wrangler dev` does too), so a request
  // without it came some other way and none of the per-address limits could hold it.
  const clientIp = c.req.header("cf-connecting-ip");
  if (!clientIp) return refuse("no-address");
  const ipHash = await hashIp(clientIp);
  if (await isBlocked(c.env.RATE_LIMIT, ipHash)) return refuse("blocked");

  const turnstile = await verifyTurnstile({
    token: cfTurnstileToken ?? "",
    secret: c.env.TURNSTILE_SECRET,
    remoteIp: clientIp,
  });
  if (turnstile !== "passed") {
    if (turnstile === "rejected" && (await countTurnstileFailure(db, ipHash)) >= limits.turnstileFailuresPerDay) {
      await blockIp(c.env.RATE_LIMIT, ipHash);
    }
    return refuse("turnstile");
  }

  // Identify the visitor by the woo_vid cookie; mint a fresh one when absent so
  // the per-visitor limits can track a person across requests.
  let visitorId = readVisitorId(c.req.header("cookie"));
  let setCookie: string | undefined;
  if (!visitorId) {
    visitorId = crypto.randomUUID();
    setCookie = `woo_vid=${visitorId}; Path=/; Max-Age=31536000; SameSite=Lax; Secure; HttpOnly`;
  }

  const admission = await admitCouncil(db, {
    ipHash,
    visitorId,
    reserveMicroUsd: councilReserveMicroUsd(wizardCount),
    limits,
  });
  if (typeof admission === "string") return refuse(admission, setCookie);
  return { ok: true, visitorId, setCookie, admission };
}

// The question cap is declared once, as CouncilRequest.question's maxLength.
const MAX_QUESTION_CHARS = CouncilRequestInsertSchema.shape.question.maxLength;
if (MAX_QUESTION_CHARS === null) throw new Error("CouncilRequest.question must declare a maxLength");

app.post("/api/council", async (c) => {
  const rawBody: unknown = await c.req.json().catch(() => null);
  const body: Partial<Record<keyof CouncilRequest, unknown>> =
    typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody)
      ? (rawBody as Partial<Record<keyof CouncilRequest, unknown>>)
      : {};
  const question = typeof body.question === "string" ? body.question.trim() : "";
  const wizardIds = Array.isArray(body.wizardIds)
    ? body.wizardIds.filter((x): x is string => typeof x === "string")
    : undefined;
  const cfTurnstileToken = typeof body.cfTurnstileToken === "string" ? body.cfTurnstileToken : undefined;
  if (!question) return c.json({ error: "Pose a question to the Guild." }, 400);
  if (question.length > MAX_QUESTION_CHARS) {
    return c.json({ error: `Brevity, mortal. Keep it under ${MAX_QUESTION_CHARS} characters.` }, 400);
  }

  const limits = readLimits(c.env);
  const roster = selectRoster(GUILD, wizardIds);
  if (roster.length > limits.wizardsPerCouncil) {
    return c.json({ error: `The council table seats ${limits.wizardsPerCouncil} wizards at most. Send some home.` }, 400);
  }

  const db = getDb(c.env);
  const gate = await runGates(c, db, limits, roster.length, cfTurnstileToken);
  if (!gate.ok) return gate.response;
  const { visitorId, setCookie, admission } = gate;

  const apiKey = c.env.ANTHROPIC_API_KEY;

  let slug: string;
  try {
    slug = await insertCouncil(db, { visitorId, question, ipHash: admission.ipHash });
  } catch (err) {
    await releaseReservation(db, admission, admission.reservedMicroUsd);
    throw err;
  }
  const budget = new CouncilMeter(c.env, db, slug, admission, limits);

  const encoder = new TextEncoder();
  const keepaliveBytes = encoder.encode(": waiting\n\n");
  let clientGone = c.req.raw.signal.aborted;
  const onAbort = () => {
    clientGone = true;
  };
  c.req.raw.signal.addEventListener("abort", onAbort, { once: true });
  const run = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    let lastWriteAt = Date.now();
    const enqueue = (bytes: Uint8Array) => {
      if (clientGone) return;
      try {
        controller.enqueue(bytes);
        lastWriteAt = Date.now();
      } catch {
        clientGone = true;
      }
    };
    // Every frame on the wire is a generated CouncilFrame (metaobjects/sse-frames/).
    const send = (frame: CouncilFrame) => {
      enqueue(encoder.encode(encodeCouncilFrame(frame)));
    };
    send({ event: COUNCIL_EVENTS.council, data: { id: slug } });
    // Send an SSE comment line (`: waiting`) every ~5s while waiting on search,
    // a wizard, or the Clerk's verdict so proxies and the page know the stream is alive.
    const keepalive = setInterval(() => {
      if (clientGone) return;
      if (Date.now() - lastWriteAt >= SSE_KEEPALIVE_MS) {
        enqueue(keepaliveBytes);
      }
    }, SSE_KEEPALIVE_MS);
    try {
      const searchClient = (q: string) => search({
        query: q,
        searchUrl: c.env.SEARCH_URL,
        cfAccessClientId: c.env.CF_ACCESS_CLIENT_ID,
        cfAccessClientSecret: c.env.CF_ACCESS_CLIENT_SECRET,
        searchApiToken: c.env.SEARCH_API_TOKEN,
      });
      let ordinal = 0;
      for await (const frame of convene({ question, apiKey, search: searchClient, wizards: roster, budget })) {
        // Persist finished turns and verdict first, then forward the same frame
        // to the client. `wizard_delta` frames are transient and never stored.
        if (frame.event === COUNCIL_EVENTS.wizard) {
          await recordWizardTurn(db, slug, { ordinal: ++ordinal, ...frame.data });
        } else if (frame.event === COUNCIL_EVENTS.error) {
          await recordErrorTurn(db, slug, { ordinal: ++ordinal, ...frame.data });
        } else if (frame.event === COUNCIL_EVENTS.verdict) {
          await finalizeCouncil(db, slug, frame.data.verdict);
        }
        send(frame);
        // Nobody is listening any more: let the current wizard call finish and
        // book its real tokens, then stop before paying for further answers.
        if (clientGone && frame.event !== COUNCIL_EVENTS.wizard_delta) {
          await setCouncilError(db, slug);
          break;
        }
      }
    } catch (err) {
      console.error("[council] stream error", err);
      await setCouncilError(db, slug);
      // ErrorFramePayload requires wizardId/wizardName/reason — the catastrophic
      // stream-level failure path uses sentinel values so the wire shape stays
      // consistent with per-wizard errors and the React reducer doesn't need a
      // separate code path.
      send({
        event: COUNCIL_EVENTS.error,
        data: { wizardId: "_stream", wizardName: "The Guild", reason: "The tower went dark unexpectedly." },
      });
    } finally {
      clearInterval(keepalive);
      c.req.raw.signal.removeEventListener("abort", onAbort);
      // If this fails the reservation stays held until the day ends, which errs
      // on the side of spending less.
      await budget.close().catch((err: unknown) => console.error("[spend] could not release a reservation", err));
      send({ event: COUNCIL_EVENTS.done, data: { ok: true } });
      if (!clientGone) {
        try {
          controller.close();
        } catch {
          clientGone = true;
        }
      }
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // waitUntil lets a council whose visitor left finish its current call and settle.
      c.executionCtx.waitUntil(run(controller));
    },
    cancel() {
      clientGone = true;
    },
  });

  const headers = new Headers({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  // Set the cookie directly on the raw streamed Response so it round-trips to the
  // browser; relying on c.header(...) here would not survive on this Response.
  if (setCookie) headers.set("set-cookie", setCookie);

  return new Response(stream, { headers });
});

registerShareRoutes(app);

export default app;
