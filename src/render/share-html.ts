import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { SharePage } from "./share-page";
import type { CouncilWithTurns } from "../db/generated/Council.queries";
import { CouncilStatusEnum } from "../db/generated/Council";
import { escapeHtml } from "./markdown-lite";

const SITE_ORIGIN = "https://wizardsofodd.com";
const INTERRUPTED_WITH_TURNS_MSG =
  "The tower went dark during this council. The takes above are what made it through.";
const INTERRUPTED_WITHOUT_TURNS_MSG =
  "The tower went dark during this council before any wizard could answer.";
const INTERRUPTED_OG_DESCRIPTION =
  "This council was cut short before a verdict was reached; read the answers that made it through.";

export function renderShareHtml(data: CouncilWithTurns): string {
  const { council, turns } = data;
  const isComplete = council.status === CouncilStatusEnum.enum.complete && council.verdictMarkdown !== null;
  const isInterruptedWithTurns = council.status === CouncilStatusEnum.enum.error && turns.length > 0;
  if (!isComplete && !isInterruptedWithTurns) {
    return renderFallback(data);
  }
  const inner = renderToString(
    createElement(SharePage, isInterruptedWithTurns ? { data, notice: INTERRUPTED_WITH_TURNS_MSG } : { data }),
  );
  const titleQuestion = council.question.length > 80 ? council.question.slice(0, 80) + "…" : council.question;
  const description = isComplete
    ? (council.verdictMarkdown ?? "").replace(/[*#`]/g, "").slice(0, 160)
    : INTERRUPTED_OG_DESCRIPTION;
  const ogImage = isComplete
    ? `\n    <meta property="og:image" content="${SITE_ORIGIN}/portraits/verdict-seal.webp" />`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>The Wizards of Odd weigh in on: ${escapeHtml(titleQuestion)}</title>
    <meta name="robots" content="noindex" />
    <link rel="stylesheet" href="/styles.css" />
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />
    <meta property="og:title" content="${escapeHtml("The Wizards of Odd weigh in on: " + titleQuestion)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />${ogImage}
    <meta property="og:type" content="article" />
  </head>
  <body>
    <div id="root">${inner}</div>
  </body>
</html>
`;
}

function renderFallback(data: CouncilWithTurns): string {
  const { council } = data;
  const isError = council.status === CouncilStatusEnum.enum.error;
  const title = isError
    ? "The Wizards of Odd — council interrupted"
    : "The Wizards of Odd — council in session";
  const msg = isError
    ? INTERRUPTED_WITHOUT_TURNS_MSG
    : "This council is still in session — try again in a moment.";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeHtml(title)}</title>
    <meta name="robots" content="noindex" />
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <main class="homepage">
      <header class="masthead"><h1>The Wizards of Odd</h1></header>
      <p>${escapeHtml(msg)}</p>
      <p><a href="/">Pose a fresh question →</a></p>
    </main>
  </body>
</html>
`;
}
