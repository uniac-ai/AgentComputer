// Only the desktop pack supplies a directory per enrolled root and agent.
// These records identify directories. They cannot grant or restore access.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const denied = () => new Error("Unverified work folder.");
interface Identity {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}
const key = (stat: Identity) => [stat.dev, stat.ino, stat.birthtimeNs].join("-");

export function privateDirectory(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    realpathSync.native(path) !== path ||
    !process.getuid ||
    stat.uid !== BigInt(process.getuid()) ||
    stat.mode & 0o077n
  )
    throw denied();
  return key(stat);
}

export function workFolder(parent: string, subject: string) {
  if (!/^[0-9a-f]{64}$/.test(subject)) throw denied();
  const anchor = privateDirectory(parent);
  const base = join(parent, "workspaces");
  if (!lstatSync(base, { throwIfNoEntry: false })) mkdirSync(base, { mode: 0o700 });
  const container = privateDirectory(base);
  const path = join(base, subject);
  const marker = `${path}.identity`;
  function identity() {
    if (anchor !== privateDirectory(parent) || container !== privateDirectory(base)) throw denied();
    return [anchor, container, subject, privateDirectory(path)].join(":");
  }
  const kept = lstatSync(marker, { throwIfNoEntry: false });
  if (!kept) {
    // Exclusive on both sides. An incomplete pair is never repaired by adopting either side.
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(marker, identity(), { mode: 0o600, flag: "wx", flush: true });
  }
  const expected = identity();
  const reference = lstatSync(marker, { bigint: true });
  let valid = true;
  function verify(pin?: Identity) {
    if (
      !valid ||
      identity() !== expected ||
      (pin && [anchor, container, subject, key(pin)].join(":") !== expected)
    )
      throw denied();
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        !process.getuid ||
        stat.uid !== BigInt(process.getuid()) ||
        stat.dev !== reference.dev ||
        stat.ino !== reference.ino ||
        stat.ctimeNs !== reference.ctimeNs ||
        stat.birthtimeNs !== reference.birthtimeNs ||
        stat.mode & 0o077n ||
        stat.size !== BigInt(expected.length) ||
        readFileSync(fd, "utf8") !== expected
      )
        throw denied();
    } finally {
      closeSync(fd);
    }
  }
  function check(pin?: Identity) {
    try {
      verify(pin);
    } catch {
      valid = false;
      throw denied();
    }
  }
  check();
  return { path, check };
}
