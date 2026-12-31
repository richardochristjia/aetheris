import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Offer } from "../../shared/session";
import { type SessionContext, SessionError } from "./manager";

// Finder launches usually lack the shell's user bin and Node version manager paths.
export async function findClient(name: "agy" | "claude" | "gh") {
  const home = homedir();
  const nvm = join(home, ".nvm/versions/node");
  const versions = await readdir(nvm).catch(() => []);
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute),
    join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...versions
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((v) => join(nvm, v, "bin")),
  ];
  for (const dir of new Set(dirs)) {
    const file = join(dir, name);
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch {
      // Try the next install location.
    }
  }
}

// Bound startup and discovery, never a turn waiting on a human.
export async function startup<T>(request: Promise<T>, message: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SessionError(message)), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function ask(context: SessionContext, signal: AbortSignal, offer: Offer) {
  if (context.signal.aborted || signal.aborted) return;
  const withdraw = () => context.withdraw(offer.id, offer.revision);
  signal.addEventListener("abort", withdraw, { once: true });
  try {
    const answer = await context.request(offer);
    if (!signal.aborted && !context.signal.aborted) return answer;
  } finally {
    signal.removeEventListener("abort", withdraw);
  }
}
