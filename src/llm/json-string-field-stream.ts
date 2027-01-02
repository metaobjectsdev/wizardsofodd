// Incremental extractor for one top-level string field of a streaming JSON
// object (such as Anthropic's `input_json_delta` chunks for a forced tool call).
//
// Keeps a small state machine across arbitrary chunk boundaries so:
//   - JSON escape sequences (\", \\, \n, \t, \uXXXX) split across chunks decode cleanly
//   - UTF-16 surrogate pairs (\uD83D\uDE00 or split raw pairs) are never emitted half-formed
//   - Decoy keys inside earlier string values or nested objects/arrays (depth > 1) are ignored
//   - Any JSON property order works
//
// Output is plain text data; callers never treat it as HTML.

type RootState =
  | "beforeRoot"
  | "expectKeyOrEnd"
  | "inKey"
  | "afterKey"
  | "expectValue"
  | "inTargetValue"
  | "inOtherString"
  | "inOtherValue"
  | "done";

type EscapeMode = "none" | "backslash" | "unicode";

const SIMPLE_ESCAPES: Readonly<Record<string, number>> = {
  '"': 0x22,
  "\\": 0x5c,
  "/": 0x2f,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
};

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isHexDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

export class JsonStringFieldExtractor {
  private readonly targetField: string;
  private state: RootState = "beforeRoot";
  private depth = 0;

  // Nested skipping state when depth > 1 inside an unrelated field value.
  private nestedInString = false;
  private nestedEscape = false;
  private otherEscape = false;

  // Active string-decoding state (shared between key parsing and target value).
  private escMode: EscapeMode = "none";
  private unicodeHex = "";
  private pendingHighSurrogate: number | null = null;
  private keyBuf: string[] = [];
  private currentKey = "";

  constructor(targetField: string) {
    this.targetField = targetField;
  }

  /** Feed the next piece of partial JSON and return any newly decoded characters of the target field. */
  push(chunk: string): string {
    if (this.state === "done" || chunk.length === 0) return "";
    const out: string[] = [];

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      switch (this.state) {
        case "beforeRoot":
          if (isWhitespace(ch)) break;
          if (ch === "{") {
            this.depth = 1;
            this.state = "expectKeyOrEnd";
          } else {
            this.state = "done";
          }
          break;

        case "expectKeyOrEnd":
          if (isWhitespace(ch)) break;
          if (ch === '"') {
            this.resetStringDecoder();
            this.keyBuf = [];
            this.state = "inKey";
          } else if (ch === "}") {
            this.depth = 0;
            this.state = "done";
          } else {
            this.state = "done";
          }
          break;

        case "inKey":
          if (this.decodeStringChar(ch, this.keyBuf) === "closed") {
            this.currentKey = this.keyBuf.join("");
            this.keyBuf = [];
            this.state = "afterKey";
          }
          break;

        case "afterKey":
          if (isWhitespace(ch)) break;
          if (ch === ":") {
            this.state = "expectValue";
          } else {
            this.state = "done";
          }
          break;

        case "expectValue":
          if (isWhitespace(ch)) break;
          if (ch === '"') {
            if (this.currentKey === this.targetField) {
              this.resetStringDecoder();
              this.state = "inTargetValue";
            } else {
              this.otherEscape = false;
              this.state = "inOtherString";
            }
          } else if (ch === "{" || ch === "[") {
            this.depth += 1;
            this.nestedInString = false;
            this.nestedEscape = false;
            this.state = "inOtherValue";
          } else if (ch === "}") {
            this.depth = 0;
            this.state = "done";
          } else if (ch === ",") {
            this.state = "expectKeyOrEnd";
          } else {
            this.state = "inOtherValue";
          }
          break;

        case "inTargetValue": {
          const res = this.decodeStringChar(ch, out);
          if (res === "closed" || res === "invalid") {
            this.state = "done";
          }
          break;
        }

        case "inOtherString":
          if (this.otherEscape) {
            this.otherEscape = false;
          } else if (ch === "\\") {
            this.otherEscape = true;
          } else if (ch === '"') {
            this.state = "inOtherValue";
          }
          break;

        case "inOtherValue":
          if (this.depth > 1) {
            if (this.nestedInString) {
              if (this.nestedEscape) {
                this.nestedEscape = false;
              } else if (ch === "\\") {
                this.nestedEscape = true;
              } else if (ch === '"') {
                this.nestedInString = false;
              }
            } else if (ch === '"') {
              this.nestedInString = true;
              this.nestedEscape = false;
            } else if (ch === "{" || ch === "[") {
              this.depth += 1;
            } else if (ch === "}" || ch === "]") {
              this.depth -= 1;
            }
          } else if (ch === ",") {
            this.state = "expectKeyOrEnd";
          } else if (ch === "}") {
            this.depth = 0;
            this.state = "done";
          } else if (ch === "{" || ch === "[") {
            this.depth += 1;
            this.nestedInString = false;
            this.nestedEscape = false;
          } else if (ch === '"') {
            this.otherEscape = false;
            this.state = "inOtherString";
          }
          break;

        case "done":
          return out.join("");
      }
    }

    return out.join("");
  }

  private resetStringDecoder(): void {
    this.escMode = "none";
    this.unicodeHex = "";
    this.pendingHighSurrogate = null;
  }

  private emitCodeUnit(cu: number, buf: string[]): void {
    if (this.pendingHighSurrogate !== null) {
      if (cu >= 0xdc00 && cu <= 0xdfff) {
        buf.push(String.fromCharCode(this.pendingHighSurrogate, cu));
        this.pendingHighSurrogate = null;
        return;
      }
      buf.push(String.fromCharCode(this.pendingHighSurrogate));
      this.pendingHighSurrogate = null;
    }
    if (cu >= 0xd800 && cu <= 0xdbff) {
      this.pendingHighSurrogate = cu;
      return;
    }
    buf.push(String.fromCharCode(cu));
  }

  private flushPendingSurrogate(buf: string[]): void {
    if (this.pendingHighSurrogate !== null) {
      buf.push(String.fromCharCode(this.pendingHighSurrogate));
      this.pendingHighSurrogate = null;
    }
  }

  private decodeStringChar(ch: string, buf: string[]): "continue" | "closed" | "invalid" {
    if (this.escMode === "unicode") {
      if (!isHexDigit(ch)) return "invalid";
      this.unicodeHex += ch;
      if (this.unicodeHex.length === 4) {
        const cu = parseInt(this.unicodeHex, 16);
        this.escMode = "none";
        this.unicodeHex = "";
        this.emitCodeUnit(cu, buf);
      }
      return "continue";
    }

    if (this.escMode === "backslash") {
      if (ch === "u") {
        this.escMode = "unicode";
        this.unicodeHex = "";
        return "continue";
      }
      const mapped = SIMPLE_ESCAPES[ch];
      this.escMode = "none";
      if (mapped === undefined) return "invalid";
      this.emitCodeUnit(mapped, buf);
      return "continue";
    }

    if (ch === "\\") {
      this.escMode = "backslash";
      return "continue";
    }
    if (ch === '"') {
      this.flushPendingSurrogate(buf);
      return "closed";
    }
    this.emitCodeUnit(ch.charCodeAt(0), buf);
    return "continue";
  }
}
