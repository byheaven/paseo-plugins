const REDACTED = "[REDACTED]";
const MIN_SCRUB_LEN = 4;
const ANSI_CSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

function htmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildSecretVariants(raw: string): string[] {
  if (typeof raw !== "string" || raw.length < MIN_SCRUB_LEN) return [];
  const variants = new Set<string>();
  const push = (value: string) => {
    if (typeof value === "string" && value.length >= MIN_SCRUB_LEN) {
      variants.add(value);
    }
  };
  const pushPercentCases = (value: string) => {
    push(value);
    push(value.replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase()));
  };

  push(raw);

  const uriComp = encodeURIComponent(raw);
  pushPercentCases(uriComp);
  pushPercentCases(uriComp.replace(/%20/g, "+"));

  const rfc3986 = encodeRfc3986(raw);
  pushPercentCases(rfc3986);
  pushPercentCases(rfc3986.replace(/%20/g, "+"));

  const formEnc = new URLSearchParams({ k: raw }).toString().slice(2);
  pushPercentCases(formEnc);

  try {
    pushPercentCases(encodeURI(raw));
  } catch {
    // Ignore lone surrogate edge cases.
  }

  const jsonEsc = JSON.stringify(raw).slice(1, -1);
  push(jsonEsc);
  const doubleJsonEsc = JSON.stringify(jsonEsc).slice(1, -1);
  push(doubleJsonEsc);

  push(htmlEscape(raw));

  const buf = Buffer.from(raw, "utf8");
  const b64 = buf.toString("base64");
  push(b64);
  push(b64.replace(/=+$/, ""));
  push(buf.toString("base64url"));

  const hex = buf.toString("hex");
  push(hex);
  push(hex.toUpperCase());

  return [...variants];
}

export function isLikelyBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  let controlBytes = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i]!;
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      controlBytes += 1;
    }
  }
  if (controlBytes / buf.length > 0.1) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

export class SecretScrubber {
  private readonly rawSecrets = new Set<string>();
  private readonly variants = new Set<string>();
  private sorted: string[] = [];
  private dirty = false;
  private shortSecretSeen = false;
  private maxVariantLen = 0;
  private maxVariantBytes = 0;

  add(secret: string): void {
    if (typeof secret !== "string" || secret.length === 0) return;
    if (secret.length < MIN_SCRUB_LEN) {
      this.shortSecretSeen = true;
      return;
    }
    if (this.rawSecrets.has(secret)) return;
    this.rawSecrets.add(secret);
    for (const variant of buildSecretVariants(secret)) {
      if (!this.variants.has(variant)) {
        this.variants.add(variant);
        if (variant.length > this.maxVariantLen) {
          this.maxVariantLen = variant.length;
        }
        const byteLen = Buffer.byteLength(variant, "utf8");
        if (byteLen > this.maxVariantBytes) {
          this.maxVariantBytes = byteLen;
        }
        this.dirty = true;
      }
    }
  }

  addBuffer(buf: Buffer): void {
    if (!buf || buf.length === 0) return;
    this.add(buf.toString("utf8"));
  }

  get hasShortSecret(): boolean {
    return this.shortSecretSeen;
  }

  get variantCount(): number {
    return this.variants.size;
  }

  get maxVariantLength(): number {
    return this.maxVariantLen;
  }

  get maxVariantByteLength(): number {
    return this.maxVariantBytes;
  }

  private getSortedVariants(): readonly string[] {
    if (this.dirty) {
      this.sorted = [...this.variants].sort((a, b) => b.length - a.length);
      this.dirty = false;
    }
    return this.sorted;
  }

  scrubString(input: string): { text: string; matches: number } {
    if (typeof input !== "string" || input.length === 0) {
      return { text: input, matches: 0 };
    }
    const variants = this.getSortedVariants();
    if (variants.length === 0) {
      return { text: input, matches: 0 };
    }
    let out = input;
    let matches = 0;
    for (const needle of variants) {
      if (out.includes(needle)) {
        const parts = out.split(needle);
        matches += parts.length - 1;
        out = parts.join(REDACTED);
      }
    }
    // If ANSI color escapes were inserted mid-secret, catch the stripped form conservatively.
    if (out.includes("\x1B[")) {
      const stripped = out.replace(ANSI_CSI_RE, "");
      for (const needle of variants) {
        if (stripped.includes(needle)) {
          const strippedResult = this.scrubString(stripped);
          return { text: strippedResult.text, matches: matches + strippedResult.matches };
        }
      }
    }
    return { text: out, matches };
  }

  /**
   * Scrubs `input` using full lookahead past `safePrefixChars` so variants crossing
   * `safePrefixChars` are redacted while the unverified tail beyond `safePrefixChars`
   * is discarded even if earlier replacements shrink the prefix.
   */
  scrubPrefix(input: string, safePrefixChars: number): { text: string; matches: number } {
    if (typeof input !== "string" || input.length === 0 || safePrefixChars <= 0) {
      return { text: "", matches: 0 };
    }
    let cutPos = Math.min(input.length, safePrefixChars);
    const variants = this.getSortedVariants();
    if (variants.length === 0) {
      if (cutPos > 0 && cutPos < input.length) {
        const prev = input.charCodeAt(cutPos - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) cutPos -= 1;
      }
      return { text: input.slice(0, cutPos), matches: 0 };
    }

    let out = input;
    let matches = 0;
    for (const needle of variants) {
      const firstIdx = out.indexOf(needle);
      if (firstIdx === -1 || firstIdx >= cutPos) continue;
      const parts: string[] = [];
      let cursor = 0;
      let idx = firstIdx;
      let delta = 0;
      let crossed = false;
      let nextCutPos = cutPos;
      while (idx !== -1 && idx < cutPos) {
        parts.push(out.slice(cursor, idx), REDACTED);
        matches += 1;
        const matchEnd = idx + needle.length;
        cursor = matchEnd;
        if (matchEnd <= cutPos) {
          delta += REDACTED.length - needle.length;
          idx = out.indexOf(needle, matchEnd);
        } else {
          crossed = true;
          nextCutPos = idx + delta + REDACTED.length;
          break;
        }
      }
      if (!crossed) {
        nextCutPos = cutPos + delta;
      }
      parts.push(out.slice(cursor));
      out = parts.join("");
      cutPos = nextCutPos;
    }

    if (out.includes("\x1B[")) {
      const stripped = out.replace(ANSI_CSI_RE, "");
      const strippedCutPos = out
        .slice(0, cutPos)
        .replace(ANSI_CSI_RE, "")
        .replace(/\x1B(?:\[[0-?]*[ -/]*)?$/, "").length;
      for (const needle of variants) {
        const idx = stripped.indexOf(needle);
        if (idx !== -1 && idx < strippedCutPos) {
          const strippedResult = this.scrubPrefix(stripped, strippedCutPos);
          return { text: strippedResult.text, matches: matches + strippedResult.matches };
        }
      }
    }

    if (cutPos > 0 && cutPos < out.length) {
      const prev = out.charCodeAt(cutPos - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) cutPos -= 1;
    }
    return { text: out.slice(0, cutPos), matches };
  }

  scrubError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err ?? "");
    if (this.shortSecretSeen) {
      return "Command failed while handling a short secret (error output withheld).";
    }
    return this.scrubString(raw).text;
  }

  clear(): void {
    this.rawSecrets.clear();
    this.variants.clear();
    this.sorted = [];
    this.dirty = false;
    this.shortSecretSeen = false;
    this.maxVariantLen = 0;
    this.maxVariantBytes = 0;
  }
}
