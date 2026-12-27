// Tool arguments may contain a quoted value inside a serialized command.
// Match its opening delimiter (", ' or \") and ignore escaped quotes until
// the same delimiter or the end of a truncated preview.
export function maskCredentialFields(text: string) {
  return text.replace(
    /((?:token|password|secret|api[_-]?key|authorization)(?:\\?["'])?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)(?:\\.|[^\\]))*(?:\2|\\?$)|[^"'\s,}]+)/gis,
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
    .replace(
      /(?:^|[\s"'=])(?:~?\/[^\s"'\\]*)?\/(?:\.ssh|\.aws|\.claude\.json|auth\.json|\.env)(?:\/[^\s"'\\]*)?/g,
      "[private path]",
    );
  return maskCredentialFields(safe);
}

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
