import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync } from "node:fs";
import { extname, join } from "node:path";
import koffi from "koffi";
import sharp from "sharp";
import { attachmentInput, attachmentLimits, type ImageAttachment } from "../shared/session";

export interface ImageSnapshot {
  image: ImageAttachment;
  bytes: Uint8Array;
}

export class AttachmentError extends Error {}

const insideWorktree =
  "Choose an existing regular image inside this task's worktree, without links.";
const invalidImage =
  "Choose a valid, non-animated PNG, JPEG or WebP with a matching extension (up to 24 megapixels).";
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;

function descriptorAccess() {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw new AttachmentError(insideWorktree);
  const libc = koffi.load(mac ? "/usr/lib/libSystem.B.dylib" : null);
  const openAt = libc.func("int openat(int fd, const char *path, int flags, ...)");
  const fcntl = mac ? libc.func("int fcntl(int fd, int cmd, ...)") : undefined;
  return {
    open(parent: number, name: string, flags: number): number {
      const closeOnExec = mac ? 0x01000000 : 0x80000; // O_CLOEXEC
      return openAt(parent, name, flags | closeOnExec);
    },
    path(fd: number) {
      if (!fcntl) return readlinkSync(`/proc/self/fd/${fd}`);
      const path = Buffer.alloc(1024); // Darwin F_GETPATH writes at most MAXPATHLEN bytes.
      if (fcntl(fd, 50, "void *", path) !== 0) throw new AttachmentError(insideWorktree);
      return path.toString("utf8", 0, path.indexOf(0));
    },
  };
}
let access: ReturnType<typeof descriptorAccess> | undefined;

function rootDescriptor(worktree: string) {
  return openSync(worktree, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
}

// Pin the worktree identity before the worker starts. A replacement directory at
// the same path is not the task's worktree.
export function attachmentSource(worktree: string) {
  try {
    access ??= descriptorAccess();
    const descriptors = access;
    const fd = rootDescriptor(worktree);
    try {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      if (descriptors.path(fd) !== worktree) return;
      return async (input: unknown): Promise<ImageSnapshot> => {
        const request = attachmentInput.safeParse(input);
        if (!request.success)
          throw new AttachmentError(
            "Provide a relative image path and optional caption of up to 240 characters.",
          );
        const { path, caption } = request.data;
        const parts = path.split("/");
        if (
          /[:\\\p{Cc}]/u.test(path) ||
          parts.some(
            (part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git",
          )
        )
          throw new AttachmentError(insideWorktree);
        const name = parts[parts.length - 1];
        const format = imageFormat(name);
        if (!format) throw new AttachmentError(invalidImage);
        const bytes = readSnapshot(descriptors, worktree, { dev, ino }, parts);
        return {
          bytes,
          image: {
            kind: "image",
            id: randomUUID(),
            name,
            caption,
            format,
            ...(await validateImage(bytes, format)),
          },
        };
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    // No path-based fallback on an unsupported or unverifiable worktree.
    return;
  }
}

function readSnapshot(
  descriptors: ReturnType<typeof descriptorAccess>,
  worktree: string,
  identity: { dev: bigint; ino: bigint },
  parts: string[],
) {
  const opened: number[] = [];
  try {
    let fd = rootDescriptor(worktree);
    opened.push(fd);
    const root = fstatSync(fd, { bigint: true });
    if (root.dev !== identity.dev || root.ino !== identity.ino || descriptors.path(fd) !== worktree)
      throw new AttachmentError(insideWorktree);
    for (const [index, part] of parts.entries()) {
      const flag = index === parts.length - 1 ? O_NONBLOCK : O_DIRECTORY;
      fd = descriptors.open(fd, part, O_RDONLY | O_NOFOLLOW | flag);
      if (fd < 0) throw new AttachmentError(insideWorktree);
      opened.push(fd);
    }
    const expected = join(worktree, ...parts);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || descriptors.path(fd) !== expected)
      throw new AttachmentError(insideWorktree);
    if (before.size > BigInt(attachmentLimits.bytes))
      throw new AttachmentError("Image exceeds 10 MiB. Choose a smaller image.");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) break;
      offset += size;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      offset !== bytes.length ||
      after.size !== before.size ||
      after.nlink !== 1n ||
      after.ctimeNs !== before.ctimeNs ||
      after.mtimeNs !== before.mtimeNs ||
      descriptors.path(fd) !== expected ||
      descriptors.path(opened[0]) !== worktree
    )
      throw new AttachmentError("Image changed while being read. Save it and try again.");
    return bytes;
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError(insideWorktree);
  } finally {
    for (const fd of opened.reverse()) closeSync(fd);
  }
}

function imageFormat(name: string): ImageAttachment["format"] | undefined {
  switch (extname(name).toLowerCase()) {
    case ".png":
      return "png";
    case ".jpg":
    case ".jpeg":
      return "jpeg";
    case ".webp":
      return "webp";
  }
}

function isStillRaster(bytes: Buffer, format: ImageAttachment["format"]) {
  if (format === "jpeg")
    return (
      bytes.subarray(0, 3).toString("hex") === "ffd8ff" &&
      bytes.subarray(-2).toString("hex") === "ffd9"
    );
  if (format === "png") {
    if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
    // Some PNG decoders silently ignore APNG chunks or a missing IEND.
    for (let pos = 8; pos + 12 <= bytes.length; ) {
      const size = bytes.readUInt32BE(pos);
      const kind = bytes.toString("latin1", pos + 4, pos + 8);
      pos += size + 12;
      if (kind === "IEND") return size === 0 && pos === bytes.length;
      if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") return false;
    }
    return false;
  }
  if (
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP" ||
    bytes.readUInt32LE(4) + 8 !== bytes.length
  )
    return false;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const kind = bytes.toString("latin1", pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    if (kind === "ANIM" || kind === "ANMF" || (kind === "VP8X" && bytes[pos + 8] & 2)) return false;
    pos += 8 + size + (size % 2);
  }
  return pos === bytes.length;
}

async function validateImage(bytes: Buffer, format: ImageAttachment["format"]) {
  try {
    // Don't invoke loaders for other image formats. Fully decode, not just headers.
    if (!isStillRaster(bytes, format)) throw new Error();
    const raster = sharp(bytes, { failOn: "warning", limitInputPixels: attachmentLimits.pixels });
    const { format: decoded, width, height, pages } = await raster.metadata();
    if (decoded !== format || width * height > attachmentLimits.pixels || (pages ?? 1) !== 1)
      throw new Error();
    await raster.raw().toBuffer();
    return { width, height };
  } catch {
    throw new AttachmentError(invalidImage);
  }
}
