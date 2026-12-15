// Tool arguments may contain a quoted value inside a serialized command.
// Match its opening delimiter (", ' or \") and ignore escaped quotes until
// the same delimiter or the end of a truncated preview.
export function maskCredentialFields(text: string) {
  return text.replace(
    /((?:token|password|secret|api[_-]?key|authorization)(?:\\?["'])?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)(?:\\.|[^\\]))*(?:\2|\\?$)|[^"'\s,}]+)/gis,
    "$1[masked]",
  );
}
