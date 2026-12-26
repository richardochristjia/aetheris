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
