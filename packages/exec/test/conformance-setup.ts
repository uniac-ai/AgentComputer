// What the two files of the conformance tests share: an answer's text in its four fixed fields.
import assert from "node:assert/strict";
import type { Called } from "./clients.ts";

export interface Answer {
  exit_code: string;
  seconds: number;
  session_id: string;
  text: string;
}
/** An answer's text in its four fixed fields, or a failure if it isn't in that shape. */
export function fields({ text, isError }: Called): Answer {
  assert.equal(isError, false, text);
  const match = /^exit_code: (\S+)\nseconds: ([\d.]+)\nsession_id: (\S+)\ntext:\n([\s\S]*)$/.exec(
    text,
  );
  assert.ok(match, `Not the fixed shape: ${text.slice(0, 200)}`);
  return {
    exit_code: match[1] as string,
    seconds: Number(match[2]),
    session_id: match[3] as string,
    text: match[4] as string,
  };
}
