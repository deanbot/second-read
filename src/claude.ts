// What a Claude Code tool call would post: the text of gh and git commands run through Bash, and the text of a
// GitHub tool from an MCP server.
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { KIND_NAMES, type Kind } from "./checks.ts";
import { parseGh, postNames, type PostText, postTexts, shortFlag } from "./gh.ts";
import { LEADING_KEYWORDS, output, parseShell, type Stdin, UNKNOWN, UNKNOWN_END, unknown } from "./shell.ts";

export interface Post {
  where: string;
  // Where the text goes, for a text read from a file: `where` without the file's path, which stays on the machine.
  label?: string;
  kind: Kind;
  // Holds UNKNOWN where the shell fills the text in only when the command runs.
  text: string;
  // The folder the post is made from, whose repository's allowlist applies.
  cwd: string;
  // For a file's contents, its path in the repository, which may be exempt.
  file?: string;
  // A name the post gives, such as a repository's, checked as a branch name is.
  name?: boolean;
  // A message git commit or git tag makes in the repository at `cwd`, which a repository whose remotes never leave
  // the machine checks when it's pushed rather than now.
  message?: boolean;
  // For a command behind a wrapper option it can't read past, the wrapper and the option as written.
  unreadWrapper?: { wrapper: string; option: string };
  // For a command whose name the shell fills in, that word as written.
  unreadName?: string;
  // For a script sh -c or eval runs that the shell fills in, the command as written.
  unreadScript?: string;
  // For a shell that reads its script from input the parser doesn't know, the shell as written.
  unreadInput?: string;
}

// The texts each command in a Bash tool call would post, read against the folder each one runs in.
export function bashPosts(command: string, cwd: string, home: string): Post[] {
  const state = { steered: false };
  const posts = scriptPosts(command, cwd, home, new Map(), state);
  // The hook reads the repository's remotes before the command runs, so a command that could point git elsewhere
  // or change its remotes first has every message checked now.
  if (state.steered) for (const post of posts) delete post.message;
  return posts;
}

// The hook runs before the command does, so a file the command writes on its way to posting it is read from the
// command, never from disk, where it may not exist yet or may hold an older text.
type Written = Map<string, string>;

// git commands that set up or change a repository's remotes, or which repository a later command uses.
const GIT_SETUP = new Set(["remote", "config", "init", "clone", "submodule", "worktree"]);

function scriptPosts(script: string, cwd: string, home: string, written: Written, state: { steered: boolean }): Post[] {
  const posts: Post[] = [];
  let dir = cwd;
  for (const command of parseShell(script)) {
    const words = unwrap(command.words, () => (state.steered = true));
    const name = commandName(words[0] ?? "");
    const args = words.slice(1);
    const { stdin } = command;
    // A variable git reads, such as GIT_DIR, set for one command or for the rest.
    if (command.words.some((w) => /^GIT_\w*=/.test(w)) || (name === "export" && args.some((a) => a.startsWith("GIT_")))) {
      state.steered = true;
    }
    if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-") || a === "-");
      if (target === undefined) dir = home;
      else if (target !== "-" && !target.includes(UNKNOWN)) dir = resolve(dir, target.replace(/^~(?=\/|$)/, home));
      // The folder the rest runs in isn't known, so neither is the repository a message goes to.
      else state.steered = true;
    } else if (name === "popd") {
      state.steered = true;
    } else if (/^(ba|z|da|k)?sh$/.test(name)) {
      posts.push(...shellPosts(words[0]!, args, stdin, dir, home, written, state));
    } else if (name === "eval") {
      const script = args.join(" ");
      posts.push(...innerPosts(script, `eval ${shown(script)}`, dir, home, written, state));
    } else if (words[0] === UNREAD_POSTER) {
      const [, wrapper, option] = words as [string, string, string];
      posts.push({
        where: "this command",
        kind: "commit",
        text: unknown(`what ${wrapper} ${option} runs`),
        cwd: dir,
        unreadWrapper: { wrapper, option },
      });
    } else if (words[0] === UNREAD_NAME) {
      posts.push({
        where: "this command",
        kind: "commit",
        text: unknown("the command's name"),
        cwd: dir,
        unreadName: shown(words[1]!),
      });
    } else if (name === "gh") {
      posts.push(...ghPosts(args, stdin, dir, written));
    } else if (name === "git") {
      posts.push(...gitPosts(args, stdin, dir, written, state));
    }
    const printed = output({ ...command, words });
    const files = (command.writes ?? []).map((w) => ({ ...w, by: "this command" }));
    if (name === "tee") {
      const append = args.some((a) => /^-[^-]*a/.test(a) || a === "--append");
      for (const file of args.filter((a) => !a.startsWith("-"))) files.push({ file, append, by: "tee" });
    }
    for (const { file, append } of files) {
      if (file.includes(UNKNOWN)) continue;
      const path = resolve(dir, file);
      written.set(path, printed !== undefined && !append ? printed : unknown(`what ${words.join(" ")} writes to ${file}`));
    }
  }
  return posts;
}

// A shell's short options, from the bash, dash, zsh and ksh documentation together: `SHELL_FLAGS` take no value, and
// o, O and R take the next word (set's -o name, bash's -O shopt name, ksh's -R file). c and s are read on their own.
// Each may also be given with "+", which turns it off.
const SHELL_FLAGS = "abefhiklmnprtuvxBCDEGHIPTVq";
const SHELL_VALUED = "oOR";
// Their long options: bash's, with zsh's --emacs, --vi and --no-rcs. `SHELL_LONG_VALUED` take the next word.
const SHELL_LONG = [
  "debugger", "dump-po-strings", "dump-strings", "help", "login", "noediting", "noprofile", "norc", "posix",
  "pretty-print", "restricted", "verbose", "version", "emacs", "vi", "no-rcs",
];
const SHELL_LONG_VALUED = ["rcfile", "init-file"];

// The posts of a command bash, sh, zsh, dash or ksh runs: a script given with -c, as in bash -lc '…', or one it reads
// from its input, as in a here-document or echo '…' | bash, when no script file is named. A script file is left as
// it is. A login or interactive shell, or one given a startup file, runs that file first, which can change folder.
function shellPosts(
  shell: string,
  args: string[],
  stdin: Stdin | undefined,
  dir: string,
  home: string,
  written: Written,
  state: { steered: boolean },
): Post[] {
  let command = false;
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--" || word === "-") {
      i++;
      break;
    }
    if (word.startsWith("--")) {
      const long = word.slice(2);
      if (SHELL_LONG_VALUED.includes(long)) i++;
      else if (!SHELL_LONG.includes(long)) return [unreadShellOption(shell, word, dir)];
      if (long === "login" || SHELL_LONG_VALUED.includes(long)) state.steered = true;
      continue;
    }
    if (!/^[-+]./.test(word)) break;
    for (const flag of word.slice(1)) {
      if (flag === "c" && word.startsWith("-")) command = true;
      else if (SHELL_VALUED.includes(flag)) i++;
      else if (flag !== "s" && !SHELL_FLAGS.includes(flag)) return [unreadShellOption(shell, word, dir)];
      if ((flag === "l" || flag === "i") && word.startsWith("-")) state.steered = true;
    }
  }
  if (command) {
    const script = args[i];
    if (script === undefined) return [];
    return innerPosts(script, `${shell} -c ${shown(script)}`, dir, home, written, state);
  }
  if (args[i] !== undefined && !args.slice(0, i).some((a) => /^-[^-]*s/.test(a))) return [];
  // Input the parser knows, here-document, here-string or what echo or printf prints, is the script; input it knows
  // nothing of, such as another command's output, isn't.
  if (stdin !== undefined && "text" in stdin && !stdin.text.trimStart().startsWith(UNKNOWN)) {
    return innerPosts(stdin.text, `${shell}, reading its input`, dir, home, written, state);
  }
  state.steered = true;
  return [{ where: "this command", kind: "commit", text: unknown("the script it reads"), cwd: dir, unreadInput: shell }];
}

// A shell's option the parser doesn't know, read as a wrapper's is: where its script starts isn't known.
function unreadShellOption(shell: string, option: string, dir: string): Post {
  return {
    where: "this command",
    kind: "commit",
    text: unknown(`what ${shell} ${option} runs`),
    cwd: dir,
    unreadWrapper: { wrapper: shell, option },
  };
}

// The posts of a script that sh -c or eval runs. A part the outer shell fills in, anywhere in it, as in
// bash -c "echo $X", becomes script text the inner shell reads, so the script's commands aren't known and it's read as
// one it can't read. A single-quoted script has no such part: the inner shell's own expansions are read as unknown
// text, as they would be in the command itself.
function innerPosts(
  script: string,
  form: string,
  dir: string,
  home: string,
  written: Written,
  state: { steered: boolean },
): Post[] {
  if (script.includes(UNKNOWN)) {
    state.steered = true;
    return [{ where: "this command", kind: "commit", text: unknown("the script"), cwd: dir, unreadScript: form }];
  }
  return scriptPosts(script, dir, home, written, state);
}

// The options a command that runs another one takes, from its own documentation. Short options are letters:
// `flags` take no value, `valued` take one joined on or as the next word, and `joined` take one only when it's joined
// on, as in xargs -i{}. Long options are named without their dashes: `longValued` take one after "=" or as the next
// word, and `longOptional` only after "=".
interface Options {
  flags: string;
  valued: string;
  joined?: string;
  long: string[];
  longValued: string[];
  longOptional?: string[];
  // A lone "-" is an option, as env's is, rather than the command.
  dash?: boolean;
  // A word of a dash and digits is an option, as in nice -10.
  numeric?: boolean;
  // The words after the options that come before the command, as timeout's duration and flock's lock file.
  positionals?: number;
}

// GNU coreutils env and the BSDs' env, together.
const ENV: Options = {
  flags: "0iv",
  valued: "uCSPLUa",
  long: ["ignore-environment", "null", "debug", "list-signal-handling", "help", "version"],
  longValued: ["unset", "chdir", "split-string", "argv0"],
  longOptional: ["block-signal", "default-signal", "ignore-signal"],
  dash: true,
};

// sudo 1.9. -h is both --help and --host with a value, so it's read as neither: a call that uses it is unread.
const SUDO: Options = {
  flags: "ABbEeHiKklNnPSsVv",
  valued: "CDgpRrTtUu",
  long: [
    "askpass", "bell", "background", "edit", "set-home", "help", "login", "remove-timestamp", "reset-timestamp",
    "list", "no-update", "non-interactive", "preserve-groups", "stdin", "shell", "version", "validate",
  ],
  longValued: [
    "close-from", "chdir", "group", "host", "prompt", "chroot", "role", "command-timeout", "type", "other-user",
    "user",
  ],
  longOptional: ["preserve-env"],
};

// GNU findutils xargs and the BSDs' xargs, together.
const XARGS: Options = {
  flags: "0oprtx",
  valued: "adEILJnPRsS",
  joined: "eil",
  long: ["null", "open-tty", "interactive", "no-run-if-empty", "verbose", "exit", "show-limits", "help", "version"],
  longValued: ["arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var"],
  longOptional: ["eof", "replace", "max-lines"],
};

// util-linux flock, whose -c runs its value with sh -c.
const FLOCK: Options = {
  flags: "sxeunoFhV",
  valued: "wEc",
  long: ["shared", "exclusive", "unlock", "nonblock", "nb", "close", "no-fork", "verbose", "help", "version"],
  longValued: ["wait", "timeout", "conflict-exit-code", "command"],
  positionals: 1,
};

// util-linux script and the BSDs' script, together: its -c runs its value with sh -c, and the BSDs' runs the words
// after its file. -t takes a value only joined on in one and as the next word in the other, so it's read as neither.
const SCRIPT: Options = {
  flags: "aefqhVdFkpr",
  valued: "cEIOBTmo",
  long: ["append", "return", "flush", "quiet", "help", "version"],
  longValued: ["command", "echo", "log-in", "log-out", "log-io", "log-timing", "logging-format", "output-limit"],
  longOptional: ["timing"],
  positionals: 1,
};

// procps watch, which runs its words joined with sh -c, or as they are with -x.
const WATCH: Options = {
  flags: "bcCegprtwxhv",
  valued: "nq",
  joined: "d",
  long: [
    "beep", "color", "no-color", "errexit", "chgexit", "precise", "no-rerun", "no-title", "no-wrap", "exec", "help",
    "version",
  ],
  longValued: ["interval", "equexit"],
  longOptional: ["differences"],
};

// bash's builtins and keyword, with GNU and BSD time, and the wrappers coreutils, util-linux, moreutils, procps and
// the BSDs give, each from its own documentation.
const WRAPPERS: Record<string, Options> = {
  env: ENV,
  sudo: SUDO,
  xargs: XARGS,
  command: { flags: "pvV", valued: "", long: [], longValued: [] },
  builtin: { flags: "", valued: "", long: [], longValued: [] },
  exec: { flags: "cl", valued: "a", long: [], longValued: [] },
  nohup: { flags: "", valued: "", long: ["help", "version"], longValued: [] },
  time: {
    flags: "aplqvh",
    valued: "fo",
    long: ["append", "portability", "quiet", "verbose", "help", "version"],
    longValued: ["format", "output"],
  },
  nice: { flags: "", valued: "n", long: ["help", "version"], longValued: ["adjustment"], numeric: true },
  timeout: {
    flags: "fpv",
    valued: "ks",
    long: ["foreground", "preserve-status", "verbose", "help", "version"],
    longValued: ["kill-after", "signal"],
    positionals: 1,
  },
  stdbuf: { flags: "", valued: "ioe", long: ["help", "version"], longValued: ["input", "output", "error"] },
  caffeinate: { flags: "dimsu", valued: "tw", long: [], longValued: [] },
  doas: { flags: "nsL", valued: "uCa", long: [], longValued: [] },
  setsid: { flags: "cfwhV", valued: "", long: ["ctty", "fork", "wait", "help", "version"], longValued: [] },
  ionice: {
    flags: "thV",
    valued: "cnpPu",
    long: ["ignore", "help", "version"],
    longValued: ["class", "classdata", "pid", "pgid", "uid"],
  },
  flock: FLOCK,
  script: SCRIPT,
  chronic: { flags: "ev", valued: "", long: [], longValued: [] },
  watch: WATCH,
};

// The command itself, past variable assignments and commands that run the one after them. A wrapper's option it
// doesn't know leaves where the command starts unknown, so the command is returned as one it can't read. `moved` is
// called for an option, as the wrapper reads it, that runs the command in another folder or root: env -C, sudo -D,
// sudo -R, and sudo -i's login shell, which starts in the target's home.
function unwrap(words: string[], moved: () => void = () => {}): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
    if (words[i] !== undefined && hiddenName(words[i]!)) return [UNREAD_NAME, words[i]!];
    // A wrapper given by its path, such as /usr/bin/env, or in another case, is the same wrapper.
    const name = words[i] === undefined ? undefined : commandName(words[i]!);
    const options = name === undefined || !Object.hasOwn(WRAPPERS, name) ? undefined : WRAPPERS[name];
    if (options === undefined) return words.slice(i);
    let replace: string | undefined;
    let split = false;
    let shell: string | undefined;
    let exec = false;
    const past = pastOptions(words, i + 1, options, (flag, value) => {
      // env -S builds the command and its first arguments from its value, by env's own quoting and expansion.
      if (name === "env" && (flag === "S" || flag === "split-string")) split = true;
      if (name === "env" && (flag === "C" || flag === "chdir")) moved();
      if (name === "sudo" && ["D", "R", "i", "chdir", "chroot", "login"].includes(flag)) moved();
      if ((name === "flock" || name === "script") && (flag === "c" || flag === "command")) shell = value;
      if (name === "watch" && (flag === "x" || flag === "exec")) exec = true;
      if (name !== "xargs") return;
      if (flag === "I" || flag === "J") replace = value;
      if (flag === "i" || flag === "replace") replace = value || "{}";
    });
    if (typeof past === "string") return unreadCommand(name!, past);
    if (split) return unreadCommand(name!, "-S");
    if (shell !== undefined) return ["sh", "-c", shell];
    i = past + (options.positionals ?? 0);
    // bash's time keyword times a pipeline, which can start with a keyword of its own, as in time { …; } or time ! ….
    if (name === "time") while (i < words.length && LEADING_KEYWORDS.has(words[i]!)) i++;
    // flock's -c may also follow its lock file.
    if (name === "flock" && (words[i] === "-c" || words[i] === "--command")) return ["sh", "-c", words[i + 1] ?? ""];
    // watch runs its words joined, with sh -c, unless -x runs them as they are.
    if (name === "watch" && !exec) return i < words.length ? ["sh", "-c", words.slice(i).join(" ")] : [];
    if (name === "xargs") {
      // xargs adds arguments from its input, so the command's text is filled in only when it runs. The command it
      // runs is read on, as a wrapper's would be.
      const added = unknown("the arguments xargs adds");
      const rest = words.slice(i);
      words = replace === undefined ? [...rest, added] : rest.map((w) => w.split(replace!).join(added));
      i = 0;
    }
  }
}

// A command past an option that hides where it starts is read as one that posts what it can't read, so the call is
// refused unread, whatever words follow: a post can be anywhere in them, inside a script or a string. The words
// carry the wrapper as written and the option, for a refusal that names them.
function unreadCommand(wrapper: string, option: string): string[] {
  return [UNREAD_POSTER, wrapper, option];
}

// The name unreadCommand gives a command it can't read, read as one whose whole text is unknown.
const UNREAD_POSTER = unknown("a command second-read can't read");

// The name given a command whose name the shell fills in, followed by that word.
const UNREAD_NAME = unknown("a command name the shell fills in");

// A command's name, by its path's last part, without .exe, in lower case: a file system that ignores case runs
// GIT as git, and reading it so everywhere only means a name that wouldn't run is checked too.
function commandName(word: string): string {
  return basename(word).replace(/\.exe$/i, "").toLowerCase();
}

// A word as written, with the shell's parts shown as their source.
function shown(word: string): string {
  return word.replaceAll(UNKNOWN, "").replaceAll(UNKNOWN_END, "");
}

// Whether the shell fills in the last part of a command word's path, as in $G or ${G} or $(which git), so which
// command runs isn't known. A word whose last part is written out, as in "$HOME"/bin/tool, names that command.
function hiddenName(word: string): boolean {
  if (!word.includes(UNKNOWN)) return false;
  let inside = false;
  let last = -1;
  for (let k = 0; k < word.length; k++) {
    const c = word[k]!;
    if (c === UNKNOWN) inside = true;
    else if (c === UNKNOWN_END) inside = false;
    else if (!inside && (c === "/" || c === "\\")) last = k;
  }
  const tail = word.slice(last + 1);
  return tail === "" || tail.includes(UNKNOWN);
}

// The index past a command's options, as in `sudo -u someone`, or the option it doesn't know, as written.
function pastOptions(
  words: string[],
  start: number,
  options: Options,
  seen: (flag: string, value: string) => void = () => {},
): number | string {
  let i = start;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const word = words[i]!;
    if (word === "--") return i + 1;
    if (word === "-") {
      if (options.dash) continue;
      return i;
    }
    if (options.numeric && /^-\d+$/.test(word)) continue;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const given = word.slice(2, eq < 0 ? undefined : eq);
      const name = longName(given, options);
      if (name === undefined) return word;
      if (options.longValued.includes(name)) {
        seen(name, eq < 0 ? (words[++i] ?? "") : word.slice(eq + 1));
      } else if (options.longOptional?.includes(name)) {
        seen(name, eq < 0 ? "" : word.slice(eq + 1));
      } else if (eq >= 0) {
        return word;
      } else {
        seen(name, "");
      }
      continue;
    }
    for (let j = 1; j < word.length; j++) {
      const flag = word[j]!;
      if (options.valued.includes(flag)) {
        seen(flag, j + 1 < word.length ? word.slice(j + 1) : (words[++i] ?? ""));
        break;
      }
      if (options.joined?.includes(flag)) {
        seen(flag, word.slice(j + 1));
        break;
      }
      if (!options.flags.includes(flag)) return word;
      seen(flag, "");
    }
  }
  return i;
}

// A long option by its name or, as getopt_long takes them, by a prefix that names only one.
function longName(given: string, options: Options): string | undefined {
  const all = [...options.long, ...options.longValued, ...(options.longOptional ?? [])];
  if (all.includes(given)) return given;
  const matches = all.filter((name) => given !== "" && name.startsWith(given));
  return matches.length === 1 ? matches[0] : undefined;
}

// A file's text, or stdin's for "-". A name the shell fills in is kept as the text, so it's refused unread.
function reader(stdin: Stdin | undefined, dir: string, written: Written): (file: string) => string {
  const load = (file: string) => {
    if (file.includes(UNKNOWN)) return file;
    const path = resolve(dir, file);
    return written.get(path) ?? readFileSync(path, "utf8");
  };
  return (file) => {
    if (file !== "-") return load(file);
    if (stdin === undefined) return "";
    return "text" in stdin ? stdin.text : load(stdin.file);
  };
}

function ghPosts(args: string[], stdin: Stdin | undefined, dir: string, written: Written): Post[] {
  if (args[0] === "api") return ghApiPosts(args.slice(1), reader(stdin, dir, written), dir);
  const post = parseGh(args);
  if (!post) return [];
  // gh expands a glob among a release's assets only when it runs, past files the command may make first.
  return [
    ...postNames(post, (pattern) => [unknown(pattern)]).map(([where, text]) => ({
      where,
      kind: post.kind,
      text,
      cwd: dir,
      name: true,
    })),
    ...postTexts(post, reader(stdin, dir, written)).map(([where, text, label]) => ({
      where,
      ...(label === undefined ? {} : { label }),
      kind: post.kind,
      text,
      cwd: dir,
    })),
  ];
}

// gh api's flags that take a value, as gh 2.92 has them. The rest are switches, -i among them.
const GH_API_VALUE_FLAGS = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "-q",
  "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache", "--input"]);

// gh api sends its fields, or the --input file, and switches to POST when it has either. A GraphQL query that
// isn't a mutation only reads.
function ghApiPosts(args: string[], read: (file: string) => string, dir: string): Post[] {
  let endpoint: string | undefined;
  let method: string | undefined;
  let input: string | undefined;
  const fields: { field: string; typed: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let name: string;
    let value: string | undefined;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      name = eq < 0 ? arg : arg.slice(0, eq);
      if (eq >= 0) value = arg.slice(eq + 1);
    } else if (arg.startsWith("-") && arg.length > 1) {
      const flag = shortFlag(arg, (f) => GH_API_VALUE_FLAGS.has(f));
      if (flag === undefined) continue;
      ({ name, value } = flag);
    } else {
      endpoint ??= arg;
      continue;
    }
    if (!GH_API_VALUE_FLAGS.has(name)) continue;
    if (value === undefined) value = args[++i];
    if (value === undefined) continue;
    if (name === "-X" || name === "--method") method = value.toUpperCase();
    else if (name === "--input") input = value;
    else if (name === "-f" || name === "--raw-field") fields.push({ field: value, typed: false });
    else if (name === "-F" || name === "--field") fields.push({ field: value, typed: true });
  }
  method ??= fields.length > 0 || input !== undefined ? "POST" : "GET";
  if (method === "GET" || method === "HEAD") return [];
  // The endpoint names where the request goes, as --repo does, and an --input file's path stays on the machine, so
  // the label the model check reads has neither.
  const target = `gh api ${endpoint ?? ""}`.trim();
  const kind = apiKind(endpoint ?? "");
  const texts: [where: string, text: string, label: string][] = [];
  for (const { field, typed } of fields) {
    const eq = field.indexOf("=");
    const key = eq < 0 ? field : field.slice(0, eq);
    if (eq < 0 || DESTINATION_KEYS.has(key)) continue;
    const value = field.slice(eq + 1);
    const text = typed && value.startsWith("@") ? read(value.slice(1)) : value;
    texts.push([`the ${key} field of ${target}`, text, `the ${key} field of this gh api request`]);
  }
  if (endpoint === "graphql") {
    const query = texts.find(([where]) => where.startsWith("the query field"))?.[1];
    if (query !== undefined && !query.includes(UNKNOWN) && !/\bmutation\b/.test(query)) return [];
  }
  if (input !== undefined) {
    const text = read(input);
    const from = input === "-" ? "" : `, from ${input}`;
    const entry = (at: string, value: string) => {
      texts.push([`${at}the body of ${target}${from}`, value, `${at}the body of this gh api request`]);
    };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      entry("", text);
    }
    if (json !== undefined) for (const [path, leaf] of leaves(json)) entry(`${path} in `, leaf);
  }
  return texts.map(([where, text, label]) => ({ where, label, kind, text, cwd: dir }));
}

function apiKind(endpoint: string): Kind {
  if (/comments/.test(endpoint)) return "comment";
  if (/reviews/.test(endpoint)) return "review";
  if (/pulls/.test(endpoint)) return "pr";
  if (/issues/.test(endpoint)) return "issue";
  if (/commits|git\/|contents/.test(endpoint)) return "commit";
  return "comment";
}

interface MessageOptions {
  where: string;
  // Short options that take a value, and those that take one only when it's joined on, as in -S<key>.
  short: string;
  joined: string;
  long: Record<string, "message" | "file" | "trailer" | "value">;
}

const COMMIT: MessageOptions = {
  where: KIND_NAMES.commit,
  short: "mFCct",
  joined: "Su",
  long: {
    "--message": "message",
    "--file": "file",
    "--trailer": "trailer",
    "--author": "value",
    "--date": "value",
    "--reuse-message": "value",
    "--reedit-message": "value",
    "--fixup": "value",
    "--squash": "value",
    "--template": "value",
    "--cleanup": "value",
    "--pathspec-from-file": "value",
  },
};

const TAG: MessageOptions = {
  where: "this tag message",
  short: "mFu",
  joined: "n",
  long: {
    "--message": "message",
    "--file": "file",
    "--trailer": "trailer",
    "--local-user": "value",
    "--cleanup": "value",
    "--sort": "value",
    "--format": "value",
    "--contains": "value",
    "--no-contains": "value",
    "--merged": "value",
    "--no-merged": "value",
    "--points-at": "value",
  },
};

const GIT_VALUE_OPTIONS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);

// The messages git commit and git tag are given. A push is the pre-push hook's to check, since only git knows
// what it sends.
function gitPosts(
  args: string[],
  stdin: Stdin | undefined,
  cwd: string,
  written: Written,
  state: { steered: boolean },
): Post[] {
  let dir = cwd;
  // Whether the repository the message goes to is surely the one at `dir`: no option before the command but a
  // -C the hook can follow.
  let plain = true;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-C") {
      const to = args[++i];
      if (to !== undefined && !to.includes(UNKNOWN)) dir = resolve(dir, to);
      else plain = false;
    } else if (GIT_VALUE_OPTIONS.has(arg)) {
      i++;
      plain = false;
    } else if (!arg.startsWith("-")) break;
    else plain = false;
  }
  const command = args[i];
  if (command !== undefined && GIT_SETUP.has(command)) state.steered = true;
  const options = command === "commit" ? COMMIT : command === "tag" ? TAG : undefined;
  if (options === undefined) return [];
  return messages(args.slice(i + 1), options, reader(stdin, dir, written)).map(([where, text, label]) => ({
    where,
    ...(label === undefined ? {} : { label }),
    kind: "commit",
    text,
    cwd: dir,
    ...(plain ? { message: true } : {}),
  }));
}

// Each -m is a paragraph of the one message.
function messages(args: string[], options: MessageOptions, read: (file: string) => string): PostText[] {
  const paragraphs: string[] = [];
  const texts: PostText[] = [];
  const take = (kind: string, value: string) => {
    if (kind === "message") paragraphs.push(value);
    else if (kind === "trailer") texts.push([`a trailer of ${options.where}`, value]);
    else if (kind === "file") {
      texts.push(value === "-" ? [options.where, read(value)] : [`${options.where}, from ${value}`, read(value), options.where]);
    }
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const kind = options.long[eq < 0 ? arg : arg.slice(0, eq)];
      if (kind === undefined) continue;
      const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
      if (value !== undefined) take(kind, value);
    } else if (arg.startsWith("-")) {
      // Short options cluster, as in -am "message".
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (options.joined.includes(flag)) break;
        if (!options.short.includes(flag)) continue;
        const value = j + 1 < arg.length ? arg.slice(j + 1) : args[++i];
        if (value !== undefined) take(flag === "m" ? "message" : flag === "F" ? "file" : "value", value);
        break;
      }
    }
  }
  if (paragraphs.length > 0) texts.unshift([options.where, paragraphs.join("\n\n")]);
  return texts;
}

// Keys that name where a post goes, such as the account a repository belongs to, not what it says.
const DESTINATION_KEYS = new Set(["owner", "repo"]);

// An MCP tool whose server or name says GitHub, in any case, including one a plugin bundles.
export function isGithubTool(name: string): boolean {
  return name.startsWith("mcp__") && /github/i.test(name);
}

// Every string a GitHub tool is given, but for tools that only read. A file's contents are checked as the lines a
// push would add to it.
export function mcpPosts(toolName: string, input: unknown, cwd: string): Post[] {
  const tool = toolName.slice(toolName.lastIndexOf("__") + 2);
  if (/^(get|list|search|read)_|_read$/.test(tool)) return [];
  const kind = toolKind(tool);
  const posts: Post[] = [];
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") {
      posts.push({ where: `${path || "the input"} of ${tool}`, kind, text: value, cwd });
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value);
      const record = value as Record<string, unknown>;
      const isFile = typeof record.path === "string" && typeof record.content === "string";
      if (isFile) {
        const file = record.path as string;
        posts.push({ where: `${file}, as ${tool} writes it`, kind: "commit", text: record.content as string, cwd, file });
      }
      for (const [key, v] of entries) {
        if (DESTINATION_KEYS.has(key) || (isFile && key === "content")) continue;
        walk(v, path ? `${path}.${key}` : key);
      }
    }
  };
  walk(input, "");
  return posts;
}

function toolKind(tool: string): Kind {
  if (/comment/.test(tool)) return "comment";
  if (/review/.test(tool)) return "review";
  if (/pull/.test(tool)) return "pr";
  if (/issue/.test(tool)) return "issue";
  if (/commit|file|push|branch|tag/.test(tool)) return "commit";
  return "comment";
}

// The JSON string values in a request body, each with its path.
function leaves(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return [[path || "the text", value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${path}[${i}]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) =>
    DESTINATION_KEYS.has(key) ? [] : leaves(v, path ? `${path}.${key}` : key),
  );
}

// The shell source of the first thing in a text that the shell fills in.
export function firstUnknown(text: string): string {
  const start = text.indexOf(UNKNOWN);
  const end = text.indexOf(UNKNOWN_END, start);
  return text.slice(start + 1, end < 0 ? undefined : end);
}
