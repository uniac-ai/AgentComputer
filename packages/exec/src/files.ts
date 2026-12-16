// Reading, listing and editing files. An edit replaces exact text and answers with a diff.
import { randomBytes } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import { cut } from "./output.ts";
import { boundedText, publish, unchanged } from "./regular-file.ts";
import { ExecRefused } from "./sessions.ts";

const DEFAULT_LINES = 2_000;
const MAX_READ_CHARS = 28_000;
const MAX_LINE_CHARS = 2_000;
export const MAX_ENTRIES = 1_000;
const MAX_EDIT_BYTES = 8 * 1024 * 1024;
/**
 * The largest picture `read` answers. As base64 it is 4 MiB, under the 5 MB a model's API takes
 * for one picture.
 */
export const MAX_PICTURE_BYTES = 3 * 1024 * 1024;

/** A picture as `read` answers it. */
export interface Picture {
  mimeType: string;
  bytes: Buffer;
}

/** Which kind of picture a file is, by how it begins, of the kinds a model is shown. */
async function pictureKind(file: FileHandle): Promise<string | undefined> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(12), 0, 12, 0);
  const start = buffer.toString("latin1", 0, bytesRead);
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("GIF87a") || start.startsWith("GIF89a")) return "image/gif";
  if (start.startsWith("RIFF") && start.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

const reason = (error: unknown) => {
  const { code, path } = error as NodeJS.ErrnoException;
  if (code === "ENOENT") return `No such file or folder: ${path}`;
  if (code === "EISDIR") return `${path} is a folder.`;
  if (code === "ENOTDIR") return `${path} isn't a folder.`;
  if (code === "EACCES" || code === "EPERM") return `Not allowed: ${path}`;
  return error instanceof Error ? error.message : String(error);
};
export const refusing = async <T>(work: () => Promise<T>) => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ExecRefused) throw error;
    throw new ExecRefused(reason(error));
  }
};

/** A folder's entries in the order they are shown: folders, then files, each by name. */
export const foldersFirst = (a: Dirent, b: Dirent) =>
  Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name);

/** Where the file tools reach: the workspace, or the whole machine. */
export type Reach = "workspace" | "machine";

/** The real path to use for a path the model gave the file tools. */
export type Resolve = (path: string) => Promise<string>;

/** A path as a shell reads it: `~` and `~/…` are in the home of the account this runs as. */
const homed = (path: string) =>
  path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

/**
 * Paths for the file tools. Relative ones start at `root`, which must itself be a real path, and
 * links are followed. With `home`, as for the model's tools, `~` and `~/…` are in the account's
 * home, as the terminal has them; the host's own file window names paths in the workspace as they
 * are. At `workspace` a path must stay inside `root`: a check, not a boundary, as only the host
 * running this can make one. At `machine` it may be anywhere.
 */
export const resolver =
  (root: string, reach: Reach, home = false): Resolve =>
  async (path) => {
    const found = await real(resolve(root, home ? homed(path) : path));
    if (reach === "machine") {
      if (found === undefined) throw new ExecRefused(`${path} is a link to nothing.`);
      return found;
    }
    if (found === undefined || (found !== root && !found.startsWith(root + sep)))
      throw new ExecRefused(`${path} is outside the workspace.`);
    return found;
  };

/** Where `path` really is, following links, if that is inside `root`. */
export const inside = (root: string, path: string) => resolver(root, "workspace")(path);

/**
 * Where `at` really is, following links. One that doesn't exist yet is placed by the nearest
 * folder above it that does; one below a link that points nowhere has no place.
 */
async function real(at: string): Promise<string | undefined> {
  try {
    return await realpath(at);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    if (
      await lstat(at).then(
        () => true,
        () => false,
      )
    )
      return undefined;
    const above = dirname(at);
    if (above === at) return undefined;
    const placed = await real(above);
    return placed === undefined ? undefined : join(placed, basename(at));
  }
}

/**
 * What is at `path`, if it is a file, `given` being the path as it was asked for. Nothing else is
 * ever opened: a pipe, say, could wait for good.
 */
export async function aFile(path: string, given: string) {
  const found = await stat(path);
  if (found.isDirectory()) throw new ExecRefused(`${given} is a folder.`);
  if (!found.isFile()) throw new ExecRefused(`${given} isn't a file that can be read.`);
  return found;
}

/** Restricted work folders provide one last grant check before replacement. */
export interface FolderAccess {
  commit(): Promise<void>;
  regular(file: Stats): boolean;
  accepts(name: string): boolean;
}

export function createFiles(at: Resolve, folder?: FolderAccess) {
  async function contents(path: string, given: string, edit: boolean) {
    const initial = folder ? await lstat(path) : await aFile(path, given);
    if (folder && !folder.regular(initial)) throw new ExecRefused("Expected a regular file.");
    const file = await open(
      path,
      folder ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : "r",
    );
    try {
      const found = await file.stat();
      const generation = folder ? await file.stat({ bigint: true }) : undefined;
      if (
        folder &&
        (!folder.regular(found) || found.dev !== initial.dev || found.ino !== initial.ino)
      )
        throw new ExecRefused("The file changed.");
      if ((edit || folder) && found.size > MAX_EDIT_BYTES)
        throw new ExecRefused(`${given} is too large to ${edit ? "edit" : "read"} here.`);
      const mimeType = edit ? undefined : await pictureKind(file);
      if (mimeType && found.size > MAX_PICTURE_BYTES)
        throw new ExecRefused(
          `${given} is too large to read as a picture: ${found.size.toLocaleString("en-US")} bytes, and the most is ${MAX_PICTURE_BYTES.toLocaleString("en-US")}.`,
        );
      if (!folder || !generation) return { found, mimeType, bytes: await file.readFile() };
      if (generation.size !== BigInt(found.size) || generation.nlink !== 1n)
        throw new ExecRefused("The file changed.");
      const bytes = Buffer.alloc(found.size);
      let done = 0;
      while (done < bytes.length) {
        const { bytesRead } = await file.read(bytes, done, bytes.length - done, done);
        if (!bytesRead) throw new ExecRefused("The file changed.");
        done += bytesRead;
      }
      unchanged(generation, await file.stat({ bigint: true }));
      return { found, mimeType, bytes, generation };
    } finally {
      await file.close();
    }
  }
  const text = (bytes: Buffer, given: string) => {
    if (bytes.includes(0)) throw new ExecRefused(`${given} is a binary file.`);
    return bytes.toString("utf8");
  };

  return {
    /** Numbered lines of a file, or the file itself where it is a picture. */
    read: (input: { path: string; offset?: number | undefined; limit?: number | undefined }) =>
      refusing(async (): Promise<string | Picture> => {
        const path = await at(input.path);
        const { bytes, mimeType } = await contents(path, input.path, false);
        if (mimeType) return { mimeType, bytes };
        const value = text(bytes, input.path);
        if (folder) {
          let count = 0;
          for (let i = 0; i < value.length; i++)
            if (value.charCodeAt(i) === 10 && ++count > 65536)
              throw new ExecRefused("There are too many lines to read here.");
        }
        const lines = value.split("\n");
        const first = Math.max(input.offset ?? 1, 1);
        const shown = lines
          .slice(first - 1, first - 1 + (input.limit ?? DEFAULT_LINES))
          .map((line, i) => `${first + i}\t${cut(line, MAX_LINE_CHARS)}`);
        const last = first + shown.length - 1;
        return `lines ${first}-${last} of ${lines.length}\n${cut(shown.join("\n"), MAX_READ_CHARS)}`;
      }),

    /** A folder's entries, folders first, each folder ending in `/`. */
    list: (input: { path?: string | undefined }) =>
      refusing(async () => {
        const directory = await at(input.path ?? ".");
        const entries = await readdir(directory, { withFileTypes: true });
        entries.sort(foldersFirst);
        if (folder) {
          const lines: string[] = [];
          let more = 0;
          for (const entry of entries) {
            if (!entry.isFile() || !folder.accepts(entry.name)) continue;
            const file = await lstat(entry.name);
            if (!folder.regular(file)) continue;
            if (lines.length < MAX_ENTRIES) lines.push(`${entry.name}\t${file.size}`);
            else more++;
          }
          return lines.join("\n") + (more ? `\n… ${more} more` : "");
        }
        const lines = await Promise.all(
          entries.slice(0, MAX_ENTRIES).map(async (entry) => {
            if (entry.isDirectory()) return `${entry.name}/`;
            const { size } = await lstat(join(directory, entry.name));
            return `${entry.name}\t${size}`;
          }),
        );
        const more = entries.length - lines.length;
        return lines.join("\n") + (more > 0 ? `\n… ${more} more` : "");
      }),

    /**
     * Replace exact text. It must appear exactly once, unless `replace_all`. Empty `old_text`
     * creates a file that doesn't exist yet, or fills an empty one.
     */
    edit: (input: {
      path: string;
      old_text: string;
      new_text: string;
      replace_all?: boolean | undefined;
    }) =>
      refusing(async () => {
        const path = await at(input.path);
        const existing = await contents(path, input.path, true).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          },
        );
        const found = existing?.found;
        const before = existing ? text(existing.bytes, input.path) : "";
        let after: string;
        if (input.old_text === "") {
          if (before !== "")
            throw new ExecRefused(`${input.path} isn't empty: say which text to replace.`);
          after = input.new_text;
        } else {
          if (!found) throw new ExecRefused(`No such file: ${input.path}`);
          let count = 0;
          for (let index = 0; ; ) {
            const foundAt = before.indexOf(input.old_text, index);
            if (foundAt < 0) break;
            count++;
            index = foundAt + input.old_text.length;
          }
          if (count === 0) throw new ExecRefused(`That text isn't in ${input.path}.`);
          if (count > 1 && !input.replace_all)
            throw new ExecRefused(
              `That text is in ${input.path} ${count} times. Give more of it, or pass replace_all.`,
            );
          if (folder) boundedText(before, input.old_text, input.new_text, count);
          after = before.replaceAll(input.old_text, () => input.new_text);
        }
        if (after === before) throw new ExecRefused("That edit changes nothing.");
        if (folder) return publish(path, existing?.generation, before, after, folder.commit);
        // Written whole, keeping the file's permissions.
        const temporary = join(dirname(path), `.agentexec-${randomBytes(6).toString("hex")}`);
        const output = await open(temporary, "wx", found?.mode);
        try {
          try {
            await output.writeFile(after);
            if (found) await output.chmod(found.mode & 0o777);
          } finally {
            await output.close();
          }
          await rename(temporary, path);
        } catch (error) {
          await rm(temporary, { force: true });
          throw error;
        }
        return cut(createTwoFilesPatch(input.path, input.path, before, after), MAX_READ_CHARS);
      }),
  };
}
