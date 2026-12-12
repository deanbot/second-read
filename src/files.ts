import { constants as sizes } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";

export const TOO_LARGE = "it's too large to read";

// A regular file's text, or a link's to one. Anything else throws: a pipe or a device has no fixed content, and
// reading one may never end. The file is checked again once open, without waiting for a pipe's other end, since it may
// have been replaced.
export function readRegular(path: string): string {
  const regular = (stat: { isFile(): boolean; size: number }) => {
    if (!stat.isFile()) throw new Error("it isn't a regular file");
    if (stat.size > sizes.MAX_STRING_LENGTH) throw new Error(TOO_LARGE);
  };
  regular(statSync(path));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    regular(fstatSync(fd));
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
