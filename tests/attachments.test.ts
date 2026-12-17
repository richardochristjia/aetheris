import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { attachmentSource } from "../src/main/attachments";
import { attachmentLimits } from "../src/shared/session";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aetheris-attachment-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, "worktree");
  mkdirSync(worktree);
  const snapshot = attachmentSource(worktree);
  assert.ok(snapshot);
  return { root, worktree, snapshot };
}

const raster = (width = 16, height = 12) =>
  sharp({ create: { width, height, channels: 3, background: "#367499" } });

function chunk(type: string, payload: Buffer) {
  const buffer = Buffer.alloc(payload.length + 12);
  buffer.writeUInt32BE(payload.length);
  buffer.write(type, 4);
  payload.copy(buffer, 8);
  buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4);
  return buffer;
}

test("attachmentSource validates and snapshots PNG, JPEG and WebP without retaining source paths", async (t) => {
  const { worktree, snapshot } = fixture(t);
  mkdirSync(join(worktree, "shots"));
  for (const format of ["png", "jpeg", "webp"] as const) {
    const name = `preview.${format}`;
    const path = `shots/${name}`;
    const source = join(worktree, path);
    const bytes = await raster().toFormat(format).toBuffer();
    writeFileSync(source, bytes);
    const captured = await snapshot({ path, caption: "  A <plain> caption  " });
    rmSync(source);
    assert.deepEqual(captured.bytes, bytes);
    assert.deepEqual(captured.image, {
      kind: "image",
      id: captured.image.id,
      name,
      format,
      caption: "A <plain> caption",
      width: 16,
      height: 12,
    });
  }
});

test("attachmentSource rejects out-of-scope paths, directories, FIFO, hard links and linked parents", async (t) => {
  const { root, worktree, snapshot } = fixture(t);
  const bytes = await raster().png().toBuffer();
  const outside = join(root, "outside.png");
  writeFileSync(outside, bytes);
  writeFileSync(join(worktree, "inside.png"), bytes);
  mkdirSync(join(worktree, ".git"));
  writeFileSync(join(worktree, ".git", "hidden.png"), bytes);
  mkdirSync(join(worktree, "folder.png"));
  execFileSync("mkfifo", [join(worktree, "fifo.png")]);
  symlinkSync(outside, join(worktree, "link.png"));
  symlinkSync("inside.png", join(worktree, "local-link.png"));
  symlinkSync(root, join(worktree, "escape"));
  linkSync(outside, join(worktree, "hard.png"));
  for (const path of [
    outside,
    "../outside.png",
    "./inside.png",
    "file:///inside.png",
    "https://example.invalid/a.png",
    "escape/outside.png",
    "link.png",
    "local-link.png",
    "hard.png",
    ".git/hidden.png",
    ".GiT/hidden.png",
    "folder.png",
    "fifo.png",
    "gone.png",
    "inside.png\0",
  ]) {
    await assert.rejects(snapshot({ path }), /regular image/, path);
  }
  for (const path of ["x".repeat(1025), ""])
    await assert.rejects(snapshot({ path }), /relative image path/);
  await assert.rejects(
    snapshot({ path: "inside.png", caption: "x".repeat(241) }),
    /240 characters/,
  );
  await assert.rejects(snapshot({ path: "inside.png", root }), /relative image path/);
  renameSync(worktree, join(root, "moved"));
  mkdirSync(worktree);
  writeFileSync(join(worktree, "inside.png"), bytes);
  await assert.rejects(snapshot({ path: "inside.png" }), /regular image/);
});

test("attachmentSource rejects disguised, corrupt, truncated and animated raster data", async (t) => {
  const { worktree, snapshot } = fixture(t);
  const png = await raster().png().toBuffer();
  const jpeg = await raster().jpeg().toBuffer();
  const webp = await raster().webp().toBuffer();
  const corrupt = Buffer.from(png);
  corrupt[corrupt.indexOf("IDAT") + 5] ^= 255;
  for (const [name, bytes] of [
    ["html.png", Buffer.from('<img src="https://example.invalid/">')],
    ["fake.jpg", png],
    ["broken.png", corrupt],
    ["short.png", png.subarray(0, -12)],
    ["short.jpeg", jpeg.subarray(0, -10)],
    ["short.webp", webp.subarray(0, -2)],
    [
      "anim.png",
      Buffer.concat([
        png.subarray(0, 33),
        chunk("acTL", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])),
        png.subarray(33),
      ]),
    ],
  ] as const) {
    writeFileSync(join(worktree, name), bytes);
    await assert.rejects(snapshot({ path: name }), /valid, non-animated/);
  }
});

test("attachmentSource enforces exact encoded-byte and decoded-pixel limits", async (t) => {
  const { worktree, snapshot } = fixture(t);
  const png = await raster().png().toBuffer();
  const first = chunk("ruSt", Buffer.alloc(3 * 1024 * 1024));
  const last = chunk(
    "ruSt",
    Buffer.alloc(attachmentLimits.bytes - png.length - 3 * first.length - 12),
  );
  const exact = Buffer.concat([png.subarray(0, -12), first, first, first, last, png.subarray(-12)]);
  assert.equal(exact.length, attachmentLimits.bytes);
  writeFileSync(join(worktree, "max.png"), exact);
  assert.equal((await snapshot({ path: "max.png" })).bytes.byteLength, attachmentLimits.bytes);
  writeFileSync(join(worktree, "max.png"), Buffer.concat([exact, Buffer.alloc(1)]));
  await assert.rejects(snapshot({ path: "max.png" }), /exceeds 10 MiB/);

  const width = 6000;
  const height = attachmentLimits.pixels / width;
  writeFileSync(join(worktree, "max.png"), await raster(width, height).png().toBuffer());
  const { image } = await snapshot({ path: "max.png" });
  assert.equal(image.width * image.height, attachmentLimits.pixels);
  writeFileSync(
    join(worktree, "max.png"),
    await raster(width, height + 1)
      .png()
      .toBuffer(),
  );
  await assert.rejects(snapshot({ path: "max.png" }), /24 megapixels/);
});
