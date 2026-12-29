// Made-up posts the guards' and the plugin's tests share.
// A post for each detail of the author's machine, and one with everything that isn't one.
export const MACHINE_POSTS: [string, string][] = [
  ["Flaky on a 12-core machine.", "12-core machine"],
  ["Timed on the author's 2019 iMac.", "2019 iMac"],
  ["Seen on my machine with macOS 14.2.", "macOS 14.2"],
  ["Stopped since my disk has 9 GB free.", "9 GB free"],
];
export const NO_MACHINE_DETAIL =
  "The target: an M2 Pro with 32 GB. Hangs on a multi-core machine, under load. Requires macOS 14 or later. " +
  "Needs 2 GB free. CI uses a 4-core runner.";
