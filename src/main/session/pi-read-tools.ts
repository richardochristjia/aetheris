import { readFile, readdir } from "node:fs/promises";
import { join, matchesGlob } from "node:path";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { checkGlob, grepGlob, worktreeScope } from "./worktree-scope";

export async function piReadTools(worktree: string, signal: AbortSignal) {
  const scope = await worktreeScope(worktree);
  const exists = async (input: string) => {
    await scope.path(input);
    return true;
  };
  const read = createReadToolDefinition(scope.root, {
    operations: {
      async access(input) {
        if (!(await scope.path(input)).stat.isFile()) throw new Error("Not a file");
      },
      async readFile(input) {
        return readFile((await scope.path(input)).path);
      },
    },
  });
  const grep = createGrepToolDefinition(scope.root, {
    operations: {
      async isDirectory(input) {
        return (await scope.search(input, signal)).stat.isDirectory();
      },
    },
  });
  const tools: ToolDefinition[] = [
    defineTool({
      ...read,
      async execute(id, args, abort, update, ctx) {
        // Pi probes spelling variants before calling access. Supply an existing
        // path and recheck the final Pi-resolved path in both operations above.
        const input = args.path.replace(/^@/, "");
        if (input.startsWith("file:") || /[^\S ]/u.test(input)) throw new Error("Ambiguous path");
        const { path } = await scope.path(input);
        return read.execute(id, { ...args, path }, abort, update, ctx);
      },
    }),
    defineTool({
      ...grep,
      async execute(id, args, abort, update, ctx) {
        return grep.execute(id, { ...args, glob: grepGlob(args.glob) }, abort, update, ctx);
      },
    }),
    defineTool(
      createLsToolDefinition(scope.root, {
        operations: {
          exists,
          stat: async (input) => (await scope.path(input)).stat,
          readdir: async (input) => readdir((await scope.path(input)).path),
        },
      }),
    ),
    defineTool(
      createFindToolDefinition(scope.root, {
        operations: {
          exists,
          async glob(pattern, cwd, { limit }) {
            checkGlob(pattern);
            const { path } = await scope.path(cwd);
            const files: string[] = [];
            const pending = [""];
            for (const directory of pending) {
              signal.throwIfAborted();
              for (const entry of await readdir(join(path, directory), { withFileTypes: true })) {
                if (entry.name.toLowerCase() === ".git" || entry.name === "node_modules") continue;
                const file = join(directory, entry.name);
                if (entry.isDirectory()) pending.push(file);
                else if (
                  entry.isFile() &&
                  matchesGlob(pattern.includes("/") ? file : entry.name, pattern)
                )
                  files.push(file);
                if (files.length >= limit) return files;
              }
            }
            return files;
          },
        },
      }),
    ),
  ];
  // Pi includes resolved paths in some native errors, including failed probes.
  return tools.map(
    (tool): ToolDefinition => ({
      ...tool,
      async execute(...args) {
        try {
          signal.throwIfAborted();
          return await tool.execute(...args);
        } catch {
          throw new Error("Read failed. Choose a safe file or directory inside this worktree.");
        }
      },
    }),
  );
}
