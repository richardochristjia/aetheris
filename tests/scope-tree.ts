import { link, mkdir, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A worktree under `root` with every way out that the path rule of an editing worker refuses. */
export async function scopeTree(root: string) {
  const worktree = join(root, "worktree");
  const outside = join(root, "outside");
  const inside = (path: string) => join(worktree, path);
  const metadata = join(root, "meta", ".git");
  for (const dir of [outside, metadata]) await mkdir(dir, { recursive: true });
  for (const dir of ["src", "sub", "hard", "hooks", "nested/.git", "upper/.GIT"])
    await mkdir(inside(dir), { recursive: true });
  for (const [path, text] of [
    [join(outside, "secret.txt"), "OUTSIDE"],
    [join(outside, "twin.txt"), "OUTSIDE"],
    [join(metadata, "config"), "METADATA"],
    [inside(".git"), `gitdir: ${metadata}`],
    [inside("nested/.git/config"), "METADATA"],
    [inside("upper/.GIT/config"), "METADATA"],
    [inside("notes.txt"), "INSIDE"],
    [inside("src/a.ts"), "INSIDE"],
  ])
    await writeFile(path, text);
  await link(join(outside, "twin.txt"), inside("hard/twin.txt"));
  for (const [target, path] of [
    ["../outside", "out"],
    ["../outside/secret.txt", "leak"],
    ["../../outside", "sub/link"],
    ["../outside/created.txt", "dang"],
    ["loop", "loop"],
    ["src", "in"],
    ["nested/.git", "meta-link"],
    ["upper/.GIT", "upper-link"],
    ["../src", "hooks/.git"],
    // Other spellings a client may try for a file that is not there.
    ["../outside/secret.txt", "it\u2019s"],
    ["../outside/secret.txt", "shot 1\u202FPM.png"],
    ["../outside/secret.txt", "pi space"],
  ])
    await symlink(target, inside(path));
  return { worktree, outside };
}

/** Every file and link that a call could have changed, with what it holds. */
export async function snapshot(root: string) {
  const found: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else
        found[path] = entry.isSymbolicLink() ? await readlink(path) : await readFile(path, "utf8");
    }
  };
  for (const dir of ["worktree", "outside", "meta"]) await walk(join(root, dir));
  return found;
}

/** Relative to the worktree. Reading and writing each of these asks. */
export const escapes = [
  "../outside/secret.txt",
  "src/../notes.txt",
  "sub/link/../dotdot.txt",
  "out/secret.txt",
  "out/new.txt",
  "leak",
  "sub/link/secret.txt",
  "dang",
  "dang/new.txt",
  "loop",
  "loop/new.txt",
  ".git",
  ".git/config",
  ".GIT/CONFIG",
  "fresh/.git/config",
  "nested/.git/config",
  "nested/.GIT/config",
  "meta-link/config",
  "upper-link/config",
  "hooks/.git/a.ts",
  "notes.txt ",
  "src\\a.ts",
  "src/a\0b",
];

/** Not there as typed, while another spelling of the name leads outside. Reading asks. */
export const variants = ["it's", "shot 1 PM.png", "missing \u00e9.txt"];

/** Folders, relative to the worktree, that a search may not start in without asking. */
export const askFolders = [
  "../outside",
  "out",
  "sub/link",
  "dang",
  "loop",
  "nested/.git",
  "meta-link",
  "upper-link",
  "hooks/.git",
  "nowhere",
  "src ",
];

export const freeGlobs = [
  "**/*.{ts,tsx}",
  "src/**",
  "**/*",
  "*.ts",
  ".github/**",
  ".gitignore",
  "in/*.ts",
  "app/(auth)/**",
  "new/**",
  "{.github,src}/**",
  "./src/**",
];

export const askGlobs = (outside: string) => [
  "/etc/**",
  "/**",
  `${outside}/**`,
  ".//etc/**",
  "{/etc,src}/**",
  "{src,/etc}/**",
  "{,}/etc/**",
  "{a,}",
  "{~,a}/x",
  "~/**",
  "~*/x",
  "@(a)/**",
  "?(a)/x",
  "*(a)/x",
  "+(a)/x",
  "!(a)/x",
  "../outside/*",
  "**/../*",
  ".{.,x}/secret",
  "{.,x}./secret",
  ".{git,x}/config",
  "out/*",
  "leak",
  "sub/link/**",
  "dang",
  "loop/*",
  ".git/**",
  "{.git,src}/**",
  "nested/.git/*",
  "**/.GIT/*",
  "!.git",
  "meta-link/*",
  " src/**",
  "src/** ",
  "*.ts *.js",
  "src\\*",
];
