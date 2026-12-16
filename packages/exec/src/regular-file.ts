// Private file grants use relative, single-component names in a pinned worker.
// Only this worker writes for the grant. Keep the prepared file private until
// the host confirms it can still publish the edit.
import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createTwoFilesPatch } from "diff";
import { cut } from "./output.ts";
import { ExecRefused } from "./sessions.ts";

const changed = () => new ExecRefused("The file changed.");
const tooLarge = () => new ExecRefused("This change is too large. Make a smaller edit.");
const maxBytes = 512 * 1024;

function sameFile(a: BigIntStats, b: BigIntStats | undefined) {
  return (
    !!b &&
    b.isFile() &&
    b.nlink === 1n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs
  );
}

export function unchanged(a: BigIntStats, b: BigIntStats | undefined) {
  if (
    !b ||
    !sameFile(a, b) ||
    a.size !== b.size ||
    a.mtimeNs !== b.mtimeNs ||
    a.ctimeNs !== b.ctimeNs
  )
    throw changed();
}

export function boundedText(before: string, oldText: string, newText: string, count: number) {
  if (
    Buffer.byteLength(before) > maxBytes ||
    Buffer.byteLength(before) + (Buffer.byteLength(newText) - Buffer.byteLength(oldText)) * count >
      maxBytes
  )
    throw tooLarge();
}

// Bound line tokenization as well as the edit search. An over-budget patch
// must fail before opening the temporary file.
function patch(name: string, before: string, after: string) {
  if (Buffer.byteLength(after) > maxBytes) throw tooLarge();
  for (const text of [before, after]) {
    let lines = 0;
    for (let i = 0; i < text.length; i++)
      if (text.charCodeAt(i) === 10 && ++lines > 8192) throw tooLarge();
  }
  const diff = createTwoFilesPatch(name, name, before, after, undefined, undefined, {
    maxEditLength: 512,
  });
  if (!diff) throw tooLarge();
  return cut(diff, 28000);
}

export async function publish(
  name: string,
  previous: BigIntStats | undefined,
  before: string,
  after: string,
  commit: () => Promise<void>,
) {
  const result = patch(name, before, after);
  const temp = `.agentexec-${randomBytes(16).toString("hex")}`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(temp, flags, 0o600);
  const created = fstatSync(fd, { bigint: true });
  try {
    writeFileSync(fd, after);
    const prepared = fstatSync(fd, { bigint: true });
    if (!sameFile(created, prepared) || prepared.size !== BigInt(Buffer.byteLength(after)))
      throw changed();
    await commit();
    // No yield between the final identity checks and publication. A new
    // name is installed exclusively, never by replacing an intervening file.
    unchanged(prepared, lstatSync(temp, { bigint: true, throwIfNoEntry: false }));
    if (previous) {
      unchanged(previous, lstatSync(name, { bigint: true, throwIfNoEntry: false }));
      renameSync(temp, name);
    } else {
      linkSync(temp, name);
      unlinkSync(temp);
    }
    return result;
  } finally {
    closeSync(fd);
    if (sameFile(created, lstatSync(temp, { bigint: true, throwIfNoEntry: false })))
      unlinkSync(temp);
  }
}
