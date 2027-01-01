import { fileURLToPath } from "node:url";

// Tool arguments may contain a quoted value inside a serialized command.
// Match its opening delimiter (", ' or \") and ignore escaped quotes until
// the same delimiter or the end of a truncated preview.
export function maskCredentialFields(text: string) {
  return text.replace(
    /((?:token|password|secret(?:[_-]?(?:access[_-]?)?key)?|api[_-]?key|authorization)(?:\\?["'])?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)(?:\\.|[^\\]))*(?:\2|\\?$)|[^"'\s,}]+)/gis,
    "$1[masked]",
  );
}

/** Text safe to show and to store: keys, tokens and credential paths are masked. */
export function displayText(text: string) {
  const safe = text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      "[private key]",
    )
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_\w+|github_pat_\w+|Bearer\s+[\w.=-]+)/gi, "[credential]")
    // AWS access key ids, and the password of a URL. That password and the header value below end at
    // a shell operator: a permission card must show every command that Allow runs.
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[credential]")
    .replace(/(:\/\/[^\s/:@"'\\]*:)[^\s/"'\\;|&<>()$`]+@/g, "$1[credential]@")
    // A header's scheme is a word of its own, so the value after it needs its own rule.
    .replace(
      /(authorization\\?["']?\s*[:=]\s*\\?["']?(?:basic|token|digest|apikey)\s+)[^\s"'\\,};|&<>()$`]+/gi,
      "$1[credential]",
    )
    // Each path is taken whole first: tried from every mark in it, a long run would take seconds.
    .replace(/(?<=^|[\s"'=])~?\/[^\s"'\\]*/g, (path) =>
      path.replace(
        /^.*\/(?:\.ssh|\.aws|\.claude\.json|auth\.json|\.env)(?:\/.*)?/,
        "[private path]",
      ),
    );
  return maskCredentialFields(safe);
}

/**
 * A patch with credentials masked, or undefined when masking moved a line. A value can wrap onto
 * the line after its key, so each side of the change is masked as the file text it is.
 */
export function displayPatch(patch: string) {
  const lines = patch.split("\n");
  // The mark of each line of file text; a hunk header or a note of the diff has none.
  const marks = lines.map((line) =>
    /^(?:@@|\\)/.test(line) ? undefined : (/^[+ -]/.exec(line)?.[0] ?? ""),
  );
  const result = [...lines];
  for (const other of ["-", "+"]) {
    const at = lines.flatMap((_, i) => (marks[i] === undefined || marks[i] === other ? [] : [i]));
    // A one-sided patch has nothing on the other side, and "" splits into one line.
    if (!at.length) continue;
    // From the result: the second side must not bring back what the first one masked.
    const text = at.map((i) => result[i].slice(marks[i]?.length));
    const safe = displayText(text.join("\n")).split("\n");
    if (safe.length !== at.length) return;
    for (const [n, i] of at.entries()) if (safe[n] !== text[n]) result[i] = marks[i] + safe[n];
  }
  return result.join("\n");
}

/** A tool's path as the tool opens it: Pi drops a leading `@` and reads odd spaces as spaces. */
export function openedPath(path: string) {
  const plain = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (!plain.startsWith("file://")) return plain;
  try {
    return fileURLToPath(plain);
  } catch {
    return plain;
  }
}

const PRIVATE =
  /(?:^|\/)(?:\.(?:ssh|aws|gnupg)(?:\/|$)|(?:\.env(?:\.[^/]*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.claude\.json|auth\.json|credentials(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx|jks|keystore))\/*$)/i;
/** A file whose contents are never shown. */
export const privatePath = (path: string) => PRIVATE.test(openedPath(path));

/**
 * Text safe to send to First Mate's model: links, paths, mail addresses and long names go too.
 * Every pattern starts where it can only be tried once per run, so a long paste stays fast.
 */
export function mask(text: string) {
  return maskCredentialFields(text.replace(/-----BEGIN [^-]+-----[\s\S]*/gi, "[masked]"))
    .replace(
      /(?<![\w.-])([.-]*)(?=\w)[\w.-]*(?:password|token|api[_-]?key|secret)\s*[:=]\s*[^\n]*|\bauthorization\s*[:=]\s*[^\n]*/gi,
      "$1[masked]",
    )
    .replace(
      /\b(?:bearer\s+\S+|sk-[\w-]+|gh[pousr]_\w+|github_pat_\w+|AKIA[A-Z0-9]+|[\w-]{32,})/gi,
      "[masked]",
    )
    .replace(
      /(?<![\w+.-])([\d_+.-]*)[a-z][\w+.-]*:\/\/\S+|(?:www\.|(?:^|\s)[~/])\S+/gi,
      "$1[masked]",
    )
    .replace(/\S+/g, (word) => {
      const at = word.indexOf("@", 1);
      const dot = at < 0 ? -1 : word.indexOf(".", at + 2);
      return dot > 0 && dot < word.length - 1 ? "[masked]" : word;
    });
}
