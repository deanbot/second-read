// What a Claude Code tool call would post: the text of gh and git commands run through Bash, and the text of a
// GitHub tool from an MCP server, or one the config lists.
import { realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { KIND_NAMES, type Kind } from "./checks.ts";
import { readRegular, TOO_LARGE } from "./files.ts";
import { ghValueFlags, parseGh, POSTING_GROUPS, postNames, type PostText, postTexts, shortFlag } from "./gh.ts";
import { type Destination, isHostless } from "./remotes.ts";
import {
  around, type Block, equalsName, isGlob, LEADING_KEYWORDS, output, parseShell, type Pattern, type Stdin, UNKNOWN,
  UNKNOWN_END, unknown,
} from "./shell.ts";

export interface Post {
  where: string;
  // Where the text goes, for a text read from a file: `where` without the file's path, which stays on the machine.
  label?: string;
  kind: Kind;
  // Holds UNKNOWN where the shell fills the text in only when the command runs.
  text: string;
  // The folder the post is made from, whose repository's allowlist applies.
  cwd: string;
  // Whether `cwd` isn't surely that folder, as after a cd in a group, so no repository's allowlist applies.
  unsure?: boolean;
  // For a file's contents, its path in the repository, which may be exempt.
  file?: string;
  // A name the post gives, such as a repository's, checked as a branch name is.
  name?: boolean;
  // A message git commit or git tag makes in the repository at `cwd`, which a repository whose remotes never leave
  // the machine checks when it's pushed rather than now.
  message?: boolean;
  // The repository the post goes to, when the call says so beyond doubt: for an entry scoped to named repositories.
  to?: Destination;
  // For a command behind a wrapper option it can't read past, the wrapper and the option as written.
  unreadWrapper?: { wrapper: string; option: string };
  // For a command whose name the shell fills in, that word as written.
  unreadName?: string;
  // For a git or gh call with a word that the shell fills in from a glob or brace expansion, that word as written.
  unreadWord?: string;
  // Whether double quotes around that word make it one the parser reads.
  quotable?: boolean;
  // For a git call with a long option whose name fits none of the command's, or several, that name.
  unreadOption?: string;
  // For shell syntax the parser doesn't read, such as a case statement it can't read to its end, that text as written.
  unreadSyntax?: string;
  // For a script sh -c or eval runs that the shell fills in, the command as written.
  unreadScript?: string;
  // For a shell that reads its script from input the parser doesn't know, the shell as written.
  unreadInput?: string;
  // For a shell whose script the parser can't find, the shell and the word it can't read past, as written.
  unreadShell?: string;
  // For a command the parser doesn't read, whose words name git, gh or a shell, the command as written.
  unreadRunner?: string;
}

// The texts each command in a Bash tool call would post, read against the folder each one runs in.
export function bashPosts(command: string, cwd: string, home: string): Post[] {
  const state: State = { steered: false, defined: new Set(), arrays: new Set(), moves: 0, runs: false };
  const posts = scriptPosts(command, cwd, home, { texts: new Map() }, state);
  // The hook reads the repository's remotes before the command runs, so a command that could point git elsewhere
  // or change its remotes first has every message checked now.
  if (state.steered) for (const post of posts) delete post.message;
  // Anything beside the one command could change where it posts, so then no post's destination is taken as known.
  if (!LITERAL_COMMAND.test(command)) for (const post of posts) delete post.to;
  return posts;
}

// A call that's one gh or git command and nothing else, its words written out: bare characters no shell reads as
// syntax, '…', or "…" with nothing in it for the shell to fill in.
const LITERAL_COMMAND =
  /^\s*(?:gh|git)(?:[ \t]+(?!=)(?:[\w@%+=:,./-]|'[^']*'|"(?:[^"$`\\]|\\["$`\\])*")+)+\s*$/;

// The hook runs before the command does, so a file the command writes on its way to posting it is read from the
// command, never from disk, where it may not exist yet or may hold an older text.
interface Written {
  texts: Map<string, string>;
  // Whether the folder a relative path is in isn't known, so neither is the file's text.
  unsure?: boolean;
  // Whether the script runs later, as a trap's does, when a file may hold another text.
  later?: boolean;
}

// What the commands read so far may have changed for the ones after them.
interface State {
  // Whether git may be pointed at another repository, or a repository's remotes changed.
  steered: boolean;
  // The names the script defines as functions or aliases.
  defined: Set<string>;
  // The variables it sets to an array.
  arrays: Set<string>;
  // How many times it changed folder.
  moves: number;
  // Whether it calls git, gh or a shell.
  runs: boolean;
}

// An assignment to a variable git reads, or to one that names the startup file bash, sh, ksh or zsh runs first.
const STEERING = /^(GIT_\w*|BASH_ENV|ENV|ZDOTDIR)\+?=/;

// Builtins that export or set a variable for the rest of the script.
const EXPORTS = new Set(["export", "declare", "typeset", "local", "readonly"]);

// git commands that set up or change a repository's remotes, or which repository a later command uses.
const GIT_SETUP = new Set(["remote", "config", "init", "clone", "submodule", "worktree"]);

function scriptPosts(script: string, cwd: string, home: string, written: Written, state: State): Post[] {
  const posts: Post[] = [];
  // The folder in effect in the script, and in each compound command that changes it, with whether it's surely the one
  // the shell is in. After a subshell or a substitution the folder is the one before it. After a cd in a group, a case
  // item or a function's body, it isn't sure.
  const folders = new Map<Block | undefined, { dir: string; sure: boolean }>();
  folders.set(undefined, { dir: cwd, sure: !written.unsure });
  const folderOf = (block: Block | undefined) => {
    let from = block;
    while (!folders.has(from)) from = from?.parent;
    return folders.get(from)!;
  };
  // Whether a command is in a function's body, which runs in the folder its call is made from, before any cd of its
  // own.
  const called = (block: Block | undefined) => {
    for (let b = block; b !== undefined && !folders.has(b); b = b.parent) if (b.body) return true;
    return false;
  };
  let bodies = false;
  const commands = parseShell(script, state.defined);
  for (const [, name] of script.matchAll(/\b(\w{1,100})\+?=\(/g)) state.arrays.add(name!);
  for (const { words } of commands) for (const name of arraysRead(words)) state.arrays.add(name);
  for (let n = 0; n < commands.length; n++) {
    const command = commands[n]!;
    const { block } = command;
    const { dir, sure } = folderOf(block);
    // A function's body runs in the folder its call is made from.
    if (around(block, (b) => b.body)) bodies = true;
    const moves = (folder?: string, absolute = false) => {
      state.moves++;
      const known = folder !== undefined && ((sure && !called(block)) || absolute);
      folders.set(block, { dir: folder ?? dir, sure: known });
      if (folder === undefined || bodies) state.steered = true;
      for (let b = block; b !== undefined && !b.isolated; ) {
        let outer = b.parent;
        while (outer !== undefined && !outer.scoped) outer = outer.parent;
        folders.set(outer, { ...folderOf(outer), sure: false });
        state.steered = true;
        b = outer;
      }
    };
    if (command.unread !== undefined) {
      const syntax = shown(command.unread);
      posts.push({ where: "this command", kind: "commit", text: unknown(syntax), cwd: dir, unreadSyntax: syntax });
      continue;
    }
    const out: Unwrapped = { patterns: [] };
    // Whether a wrapper runs it in another folder.
    let elsewhere = false;
    const moved = () => (state.steered = elsewhere = true);
    const words = unwrap(command.words, moved, command.patterns, out);
    const files: Written = { ...written, unsure: !sure || called(block) || elsewhere };
    const name = commandName(words[0] ?? "");
    const args = words.slice(1);
    // Beside args, whether each is a glob or a brace expansion.
    const argPatterns = out.patterns.slice(1);
    const { stdin } = command;
    // A variable git reads, such as GIT_DIR, or one that names a shell's startup file, set for one command or for the
    // rest.
    if (
      command.words.some((w) => STEERING.test(w)) ||
      (EXPORTS.has(name) && args.some((a) => a.startsWith("GIT_") || /^(BASH_ENV|ENV|ZDOTDIR)(=|$)/.test(a)))
    ) {
      state.steered = true;
    }
    const shell = shellOf(name, args);
    if (shell !== undefined || name === "git" || name === "gh") state.runs = true;
    if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-") || a === "-");
      // In a pipe or before a &, whether it moves the folder of what follows isn't known.
      if (command.apart) moves();
      else if (target === undefined) moves(home, true);
      else if (target !== "-" && !target.includes(UNKNOWN)) {
        const to = target.replace(/^~(?=\/|$)/, home);
        moves(resolve(dir, to), isAbsolute(to));
      }
      // The folder the rest runs in isn't known, so neither is the repository a message goes to.
      else moves();
    } else if (name === "popd" || name === "chdir") {
      // chdir is zsh's: bash stays in the folder it's in.
      moves();
    } else if (shell !== undefined) {
      const called = shell.args === args ? words[0]! : `${words[0]} ${words[1]}`;
      const expands = !!command.expands;
      posts.push(...shellPosts(called, shell.options, shell.args, stdin, expands, dir, home, files, state));
    } else if (name === "source" || name === ".") {
      const before = state.moves;
      posts.push(...sourcePosts(words[0]!, args, stdin, !!command.expands, dir, home, files, state));
      if (state.moves > before) moves();
    } else if (name === "eval") {
      const script = args.join(" ");
      const before = state.moves;
      posts.push(...innerPosts(script, `eval ${shown(script)}`, dir, home, files, state));
      // A cd in it moves the shell itself.
      if (state.moves > before) moves();
    } else if (name === "trap") {
      posts.push(...trapPosts(args, dir, home, files, state));
    } else if (name === "emulate") {
      // zsh's emulate runs the string its -c gives.
      const runs = args.find((a) => /^[-+]\w*c/.test(a) || a.includes(UNKNOWN));
      if (runs !== undefined) posts.push(unreadShell(words[0]!, args.join(" "), dir));
    } else if (name === "find") {
      const found = findCommands(args);
      commands.splice(n + 1, 0, ...found.map(({ at, words, moved }) => {
        if (moved) state.steered = true;
        const inner: Block = { parent: block, scoped: true, isolated: true };
        if (moved || elsewhere) folders.set(inner, { dir, sure: false });
        return { ...command, words, patterns: argPatterns.slice(at), block: inner, writes: [] };
      }));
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
      posts.push(unreadName(words[1]!, dir));
    } else if (name === "gh") {
      const found = ghPosts(args, stdin, dir, files).map((post) => (sure && !elsewhere ? post : { ...post, unsure: true }));
      // A glob among any of gh's words can match a file whose name reads as an option.
      const word = args.find((_, k) => isGlob(argPatterns[k])) ?? filledIn(name, args, state.arrays);
      const filled = word === undefined ? filledWord(name, args, argPatterns, found.length > 0, out.split) : undefined;
      if (filled !== undefined) posts.push({ ...unreadWord(filled.word, dir), quotable: filled.quotable });
      else posts.push(...(word === undefined ? found : [unreadWord(word, dir)]));
    } else if (name === "git") {
      const word = gitPattern(args, argPatterns) ?? filledIn(name, args, state.arrays);
      const full = writtenOut(args);
      const filled = word === undefined ? filledWord(name, args, argPatterns, false, out.split) : undefined;
      if (word !== undefined) posts.push(unreadWord(word, dir));
      else if (filled !== undefined) posts.push({ ...unreadWord(filled.word, dir), quotable: filled.quotable });
      else if (full.unread !== undefined) posts.push(unreadOption(full.unread, dir));
      else posts.push(...gitPosts(full.args, stdin, dir, files, state));
    } else if (runsUnread(words, dir, home, state)) {
      const form = shown(words[0]!);
      const text = unknown(`what ${form} runs`);
      posts.push({ where: "this command", kind: "commit", text, cwd: dir, unreadRunner: form });
    }
    const printed = output({ ...command, words }, state.defined);
    const writes = (command.writes ?? []).map((w) => ({ ...w, by: "this command" }));
    if (name === "tee") {
      const append = args.some((a) => /^-[^-]*a/.test(a) || a === "--append");
      for (const file of args.filter((a) => !a.startsWith("-"))) writes.push({ file, append, by: "tee" });
    }
    for (const { file, append } of writes) {
      if (file.includes(UNKNOWN)) continue;
      const path = resolve(dir, file);
      const known = printed !== undefined && !append && (!files.unsure || isAbsolute(file));
      const by = words.join(" ") || "a compound command";
      written.texts.set(path, known ? printed : unknown(`what ${by} writes to ${file}`));
    }
  }
  return posts;
}

// The names a command may give an array: zsh's and ksh's set -A, read with -a or -A, and bash's mapfile.
function arraysRead(words: string[]): string[] {
  const at = words.findIndex((w) => ["set", "read", "mapfile", "readarray"].includes(w));
  const args = words.slice(at + 1);
  if (at < 0 || (words[at] === "set" && !/^[-+]A/.test(args[0] ?? ""))) return [];
  if (words[at] === "read" && !args.some((a) => /^-\w*[aA]/.test(a))) return [];
  return args.map((a) => a.replace(/^[-+]\w*?[aA]/, "")).filter((a) => /^\w+$/.test(a));
}

// Commands that don't run their arguments, so a name among them is only text. Code given to an interpreter such as
// node -e isn't read.
const NON_RUNNERS = new Set([
  "echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "cat", "bat", "head", "tail", "less", "more", "wc",
  "sort", "uniq", "cut", "tr", "tee", "diff", "cmp", "comm", "paste", "column", "nl", "fold", "fmt", "jq", "yq", "sed",
  "awk", "gawk",
  "man", "which", "type", "whence", "where", "whereis", "apropos", "help",
  "ls", "tree", "stat", "file", "du", "basename", "dirname", "realpath", "readlink", "mkdir", "touch", "cp", "mv", "rm",
  "rmdir", "ln", "chmod", "chown", "tar", "zip", "unzip",
  "pwd", "test", "[", "[[", "true", "false", ":", "export", "declare", "typeset", "local", "readonly", "unset", "set",
  "shift", "read", "return", "exit", "break", "continue", "wait", "kill", "unalias", "for", "select",
  "pkill", "pgrep", "ps", "sleep", "date", "id", "whoami", "uname", "curl", "wget", "open", "code", "brew", "apt",
  "apt-get", "port", "node", "python", "python3", "perl", "ruby", "tsc",
  "shellcheck", "shfmt", "killall", "lsof", "pacman",
]);

// Package managers, which don't run the packages they install or remove, named after the verb, but may run a command
// given to another verb, as npm exec does.
const PACKAGERS = new Set(["npm", "yarn", "pnpm", "pip", "pip3", "dnf", "yum", "apk", "cargo", "gem", "uv", "conda", "go"]);
const PACKAGE_VERBS = new Set(["install", "i", "add", "uninstall", "remove", "rm", "un", "del", "erase"]);
// Options that take no value, which may come before the verb.
const PACKAGE_FLAGS = new Set(["-g", "--global", "-y", "--yes", "-q", "--quiet", "--no-cache"]);

// The names that mark a word as a command the parser would read. Rarer shells' names, such as rc, are ordinary words.
const RUN_NAMES = new Set(["git", "gh", "sh", "bash", "zsh", "dash", "ksh", "fish"]);

// Whether a word is a command's name alone or its full path. A relative path, as in src/gh, is a file's.
function namesCommand(word: string): boolean {
  return !word.includes("/") || isAbsolute(word);
}

// The words a brace expansion gives, with a range, as in {a..z}, as any text. None when there are too many to list.
function braced(word: string): string[] | undefined {
  const done: string[] = [];
  const left = [word];
  for (let steps = 0; left.length > 0; steps++) {
    if (steps > 100) return undefined;
    const next = left.pop()!;
    // The innermost braces first, so that what's in them has none. With no comma or range they're plain text.
    const [all, inside = ""] = /\{([^{}]*)\}/.exec(next) ?? [];
    const parts = inside.includes(",") ? inside.split(",", 102) : [inside.includes("..") ? "*" : `\0${inside}\0`];
    if (all === undefined) done.push(next);
    else for (const part of parts) left.push(next.replace(all, () => part));
  }
  return done;
}

// A glob's parts: "*" for any text, "?" for any one character, as a […] is, and a character for itself. A group in
// parentheses, and what follows it, is any text.
function* globParts(glob: string): Generator<{ wild?: "*" | "?"; char?: string }> {
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "(" || ("?*+@!".includes(c) && glob[i + 1] === "(")) return yield { wild: "*" };
    if (c === "[") {
      // A ] that comes first, or in a name such as [:alpha:], doesn't end it.
      let end = i + 1;
      if (/[!^]/.test(glob[end] ?? "")) end++;
      if (glob[end] === "]") end++;
      while (end < glob.length && glob[end] !== "]") {
        end += /^\[([:.=])[^\]]{0,30}\1\]/.exec(glob.slice(end, end + 40))?.[0].length ?? 1;
      }
      yield end < glob.length ? { wild: "?" } : { char: c };
      if (end < glob.length) i = end;
    } else yield c === "*" || c === "?" ? { wild: c } : { char: c.toLowerCase() };
  }
}

// Whether a glob or a brace expansion can give a run name. What the shell around it fills in, as …, is any text.
// The work is bounded, and a word past the bound is taken as one that can.
function globsRunName(word: string): boolean {
  if (!/[*?[{(]/.test(word)) return false;
  if (word.length > 5000) return true;
  const words = braced(word.replaceAll("…", "*"));
  if (words === undefined) return true;
  return words.some((w) => {
    const last = w.slice(w.lastIndexOf("/") + 1);
    return [...RUN_NAMES].some((run) => {
      // How many of the name's characters the parts so far can have matched.
      let matched = [0];
      for (const { wild, char } of globParts(last)) {
        if (wild === "*") matched = [...run.slice(matched[0]), ""].map((_, k) => matched[0]! + k);
        else matched = matched.filter((k) => wild === "?" || run[k] === char).map((k) => k + 1);
        // A [ that's never closed stops here too, so no more than one is looked for to the end.
        if (matched.length === 0) return false;
      }
      return matched.includes(run.length);
    });
  });
}

// Whether a command the parser doesn't read may run git, gh or a shell: one of its words is one's name, or a script
// that calls one or that the parser can't read, alone or as an option's value. An alias's value is one too. A name the
// script defines isn't the command it's known as.
function runsUnread(words: string[], dir: string, home: string, { defined }: State): boolean {
  const [command, ...args] = words;
  if (command === undefined) return false;
  const name = commandName(command);
  if (namesCommand(command) && NON_RUNNERS.has(name) && !defined.has(command)) return false;
  if (name === "fd" && !args.some((a) => /^(-[a-zA-Z]*[xX]|--exec)/.test(a))) return false;
  const verb = args.find((a) => !PACKAGE_FLAGS.has(a)) ?? "";
  if (PACKAGERS.has(name) && namesCommand(command) && !defined.has(command) && PACKAGE_VERBS.has(verb)) return false;
  // A path under ~ or under a folder the shell fills in is a full one.
  const named = (word: string) => (namesCommand(word) || /^[\u{E000}~]/u.test(word)) && RUN_NAMES.has(commandName(word));
  // Read as a command line is, with no file read. What the shell around it fills in, shown as …, is text with no
  // commands, and a command's name with nothing else filled in says nothing of which, as a lone $X among the words.
  const runs = (words: string) => {
    const state: State = { steered: false, defined, arrays: new Set(), moves: 0, runs: false };
    const text = words.replace(/\u{E000}[^\u{E001}]*\u{E001}/gu, unknown("…"));
    const posts = scriptPosts(text, dir, home, { texts: new Map(), unsure: true, later: true }, state);
    if (state.runs) return true;
    // Prose or a query, as in "renders (a) list" or "items[*].{a, b}", can read as syntax the parser doesn't or as a
    // glob: only text that names what could run, or has the shell fill a part in, is taken for a script then.
    const plain = text.replace(/['"\\]/g, "");
    if (posts.length > 0 && /[$`]|\b(?:git|gh|eval|source|\w*sh)\b/i.test(plain)) {
      return posts.some((p) => !/^[^$`*?[{(=…]*…[^$`*?[{(=]*$/.test(p.unreadName ?? ""));
    }
    return posts.some(({ unreadSyntax, unreadName }) => {
      // Any word may be a command's name in syntax the parser doesn't read. A lone * there is a query's.
      if (unreadSyntax !== undefined) {
        const tokens = plain.split(/[\s;&|<>]+/).map((w) => w.replace(/^\(+|\)+$/g, ""));
        return tokens.some((w) => w !== "*" && globsRunName(w));
      }
      return unreadName === undefined || globsRunName(unreadName);
    });
  };
  return args.some((arg) => {
    if (named(arg)) return true;
    const value = /^(?:--?[\w-]+|[^\s=]+)=(.*)$/s.exec(arg)?.[1];
    if (name === "alias" && value !== undefined) return runs(value);
    if (!/\s/.test(arg)) return false;
    return runs(arg) || (value !== undefined && runs(value)) || (/^-\w/.test(arg) && runs(arg.slice(2)));
  });
}

// The commands find runs, with -exec and its like: the words up to a ; or to a + after {}. The file found is text
// filled in when it runs. `at` is where each starts among find's arguments, and `moved` whether it runs in the folder
// of the file found.
function findCommands(args: string[]): { at: number; words: string[]; moved: boolean }[] {
  const found: { at: number; words: string[]; moved: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    const action = /^-(?:exec|ok)(dir)?$/.exec(args[i]!);
    if (!action) continue;
    const at = ++i;
    while (i < args.length && args[i] !== ";" && !(args[i] === "+" && args[i - 1] === "{}")) i++;
    const words = args.slice(at, i).map((w) => w.split("{}").join(unknown("the file find gives")));
    found.push({ at, words, moved: action[1] !== undefined });
  }
  return found;
}

// The posts of the script a trap runs, at exit or on a signal, whichever folder the shell is in by then. An option or a
// lone signal in its place reads as a script with no post.
function trapPosts(args: string[], dir: string, home: string, files: Written, state: State): Post[] {
  const script = args[0] === "--" ? args[1] : args[0];
  if (script === undefined) return [];
  state.steered = true;
  return innerPosts(script, `trap ${shown(script)}`, dir, home, { ...files, unsure: true, later: true }, state);
}

// How a shell reads the options before its script, from its own documentation. -c and -s are read for every shell.
// A letter may also be given with "+", which turns it off.
interface ShellOptions {
  // Letters that take no value.
  flags: string;
  // Letters that take a value: the next word, while the rest of the word is still read as letters (bash, dash); or,
  // when `joined`, the rest of the word if there is any (zsh).
  valued: string;
  joined?: boolean;
  // A value-taking letter is read only last in its word, where the shell's documentation doesn't say how it takes a
  // value joined on (ksh).
  lastOnly?: boolean;
  // Value-taking letters that take none when the next word is an option (ksh's -o).
  optional?: string;
  // Letters that end the options, as "--" does, while the rest of their word is still read (zsh's -b, and "-" in a
  // word such as -x-).
  ends?: string;
  // Long options, without their dashes: `long` take no value, `longValued` the next word. "any" takes every name as an
  // option with no value, as zsh does with its option names.
  long: string[] | "any";
  longValued: string[];
  // Letters and long options that run a startup file first.
  startup: string;
  longStartup: string[];
  // Whether the shell runs a startup file at every start (zsh's .zshenv).
  always?: boolean;
  // An option name, given with -o or as a long option, that the parser can't read past: one that changes what the
  // letters mean, as zsh's sh_option_letters does.
  refuses?: (name: string) => boolean;
}

// bash 3.2 and 5.x together: 5.x adds -E, -T and -l, and 3.2 has --debug, --protected and --wordexp.
const BASH: ShellOptions = {
  flags: "abefhkmnptuvxBCEHPTilrD",
  valued: "oO",
  long: [
    "debug", "debugger", "dump-po-strings", "dump-strings", "help", "login", "noediting", "noprofile", "norc", "posix",
    "pretty-print", "protected", "restricted", "verbose", "version", "wordexp",
  ],
  longValued: ["rcfile", "init-file"],
  startup: "il",
  longStartup: ["login", "rcfile", "init-file"],
};

const DASH: ShellOptions = {
  flags: "aCefnuvxIimqVEblp",
  valued: "o",
  long: [],
  longValued: [],
  startup: "il",
  longStartup: [],
};

// zsh's letters from its default set. Any long option is an option name, but --emulate, which changes the letters.
const zshRefuses = (name: string) => /^(no)?shoptionletters$/.test(name.toLowerCase().replace(/[-_]/g, ""));
const ZSH: ShellOptions = {
  flags: "0123456789BCDEFGHIJKLMNOPQRSTUVWXYZaefghiklmnprtuvwxy",
  valued: "o",
  joined: true,
  ends: "b-",
  long: "any",
  longValued: [],
  startup: "il",
  longStartup: [],
  always: true,
  refuses: (name) => name === "emulate" || zshRefuses(name),
};

// zsh's letters when it's run as sh, its sh and ksh emulation set.
const ZSH_AS_SH: ShellOptions = {
  flags: "CTXabefilmnprtuvx",
  valued: "o",
  joined: true,
  ends: "-",
  long: [],
  longValued: [],
  startup: "il",
  longStartup: [],
  refuses: zshRefuses,
};

// ksh93: its set letters with the ones it reads only when it starts. -R takes a file, -T a number, and -o an option
// name unless the next word is an option. -E reads the file $ENV names.
const KSH: ShellOptions = {
  flags: "BCGabefhkmnprtuvxDEiPl",
  valued: "oRT",
  lastOnly: true,
  optional: "o",
  long: [],
  longValued: [],
  startup: "ilE",
  longStartup: [],
};

// sh is any of these, depending on the system, so its options are read only where they all read them alike.
const SH = [BASH, DASH, ZSH_AS_SH, KSH];

// A shell by its name, as a versioned binary such as ksh93 or zsh-5.9 is named too. rbash and rzsh are bash and zsh
// restricted.
const SHELLS: Record<string, ShellOptions[]> = {
  bash: [BASH], rbash: [BASH], dash: [DASH], zsh: [ZSH], rzsh: [ZSH], ksh: [KSH], sh: SH,
};

// Shells whose options and startup the parser doesn't read: one given an option or its input is one it can't read.
const OTHER_SHELLS = new Set([
  "csh", "tcsh", "mksh", "lksh", "oksh", "pdksh", "loksh", "rksh", "pfksh", "ash", "yash", "posh", "hush", "fish",
  "rc", "es", "elvish", "nu", "xonsh", "pwsh", "powershell", "osh", "ysh",
]);

// Multi-call binaries whose first word is a shell, as in busybox sh -c '…'.
const MULTI_CALL = new Set(["busybox", "toybox"]);

// The shell a command runs, by its name, or undefined for a command that isn't one.
function shellOf(name: string, args: string[]): { options: ShellOptions[] | undefined; args: string[] } | undefined {
  if (MULTI_CALL.has(name) && args[0] !== undefined && /^(a|ba|h|da|z|k)?sh$/.test(commandName(args[0]))) {
    return { options: undefined, args: args.slice(1) };
  }
  const base = name.replace(/-static$/, "").replace(/-?\d+(\.\d+)*$/, "");
  if (Object.hasOwn(SHELLS, base)) return { options: SHELLS[base], args };
  if (OTHER_SHELLS.has(base)) return { options: undefined, args };
  return undefined;
}

// How a shell read the words before its script, or the word it can't read past. `trace` holds what each word was
// read as, to tell whether the shells sh may be read them alike.
type ShellScan =
  | { unread: string }
  | { unread?: undefined; at: number; command: boolean; input: boolean; startup: boolean; trace: string[] };

function scanShell(options: ShellOptions, args: string[], expands: boolean): ShellScan {
  const trace: string[] = [];
  let command = false;
  let input = false;
  let startup = !!options.always;
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i]!;
    // Brace expansion or a glob can turn one word into several, options among them, the script after -c too.
    if (expands && EXPANDS.test(word)) return { unread: word };
    // A word with a part the shell fills in may split into an option, or several, wherever that part is. After -c, one
    // that doesn't start as an option is read as the script, which is read as one the shell fills in.
    if (word.includes(UNKNOWN)) {
      if (command && !/^[-+]/.test(word)) break;
      return { unread: word };
    }
    if (word === "--" || word === "-") {
      trace[i] = "end";
      i++;
      break;
    }
    if (word.startsWith("--")) {
      const name = word.slice(2);
      if (options.longValued.includes(name)) {
        const value = args[i + 1];
        if (value === undefined || value.includes(UNKNOWN)) return { unread: word };
        trace[i] = word;
        trace[++i] = "value";
      } else if (options.long === "any" ? /^[A-Za-z0-9_-]+$/.test(name) : options.long.includes(name)) {
        trace[i] = word;
      } else {
        return { unread: word };
      }
      if (options.refuses?.(name)) return { unread: word };
      if (options.longStartup.includes(name)) startup = true;
      continue;
    }
    if (!/^[-+]./.test(word)) break;
    const at = i;
    const on = word[0] === "-";
    let read = word[0]!;
    let end = false;
    for (let j = 1; j < word.length; j++) {
      const flag = word[j]!;
      if (options.ends?.includes(flag)) {
        end = true;
        read += `${flag}:end`;
        if (flag === "-") break;
      } else if ((flag === "c" || flag === "s") && on) {
        if (flag === "c") command = true;
        else input = true;
        read += flag;
      } else if (options.valued.includes(flag)) {
        const rest = word.slice(j + 1);
        if (options.lastOnly && rest !== "") return { unread: word };
        let value: string;
        if (options.joined && rest !== "") {
          value = rest;
          j = word.length;
        } else if (options.optional?.includes(flag) && (args[i + 1] === undefined || /^[-+]/.test(args[i + 1]!))) {
          value = "";
        } else {
          if (args[i + 1] === undefined) return { unread: word };
          value = args[++i]!;
          trace[i] = "value";
        }
        if (value.includes(UNKNOWN) || options.refuses?.(value)) return { unread: word };
        read += `${flag}=${value === "" ? "none" : "value"}`;
      } else if (options.flags.includes(flag)) {
        if (on && options.startup.includes(flag)) startup = true;
        read += flag;
      } else {
        return { unread: word };
      }
    }
    trace[at] = read;
    if (end) {
      i++;
      break;
    }
  }
  return { at: i, command, input, startup, trace };
}

// How the shells a name may be read its words, or the first word they read differently or can't read past.
function scanShells(candidates: ShellOptions[], args: string[], expands: boolean): ShellScan {
  const scans = candidates.map((options) => scanShell(options, args, expands));
  const unread = scans.find((s) => s.unread !== undefined);
  if (unread !== undefined) return unread;
  const read = scans as Exclude<ShellScan, { unread: string }>[];
  const first = read[0]!;
  for (const scan of read.slice(1)) {
    const length = Math.max(first.trace.length, scan.trace.length);
    for (let k = 0; k < length; k++) {
      if (first.trace[k] !== scan.trace[k]) return { unread: args[k] ?? args[length - 1] ?? "" };
    }
    if (scan.at !== first.at) return { unread: args[Math.min(scan.at, first.at)] ?? "" };
  }
  return { ...first, startup: read.some((s) => s.startup) };
}

// Characters that start brace expansion or a glob, when they're not quoted.
const EXPANDS = /[*?[{]/;

// A script file's path that names the shell's own input, or another of its open files, which the shell reads as the
// script: "input" for standard input, "other" for another file descriptor.
function inputPath(file: string, dir: string): "input" | "other" | undefined {
  const path = resolve(dir, file);
  const fd = /^\/dev\/fd\/(\d+)$/.exec(path) ?? /^\/proc\/.+\/fd\/(\d+)$/.exec(path);
  if (path === "/dev/stdin" || (fd !== null && Number(fd[1]) === 0)) return "input";
  if (fd !== null) return "other";
  return undefined;
}

// The posts of a command a shell runs: a script given with -c, as in bash -lc '…', or one it reads from its input, as
// in a here-document or echo '…' | bash, when no script file is named. A script file is left as it is. A login or
// interactive shell, or one given a startup file, runs that file first, which can change folder.
function shellPosts(
  shell: string,
  candidates: ShellOptions[] | undefined,
  args: string[],
  stdin: Stdin | undefined,
  expands: boolean,
  dir: string,
  home: string,
  written: Written,
  state: State,
): Post[] {
  if (candidates === undefined) {
    // A shell the parser doesn't read is left alone only when it's given a script file, and nothing else.
    const file = args[0];
    if (
      file === undefined || /^[-+]/.test(file) || file.includes(UNKNOWN) || (expands && EXPANDS.test(file)) ||
      inputPath(file, dir) !== undefined
    ) {
      return [unreadShell(shell, args[0] ?? "", dir)];
    }
    return [];
  }
  const scan = scanShells(candidates, args, expands);
  if (scan.unread !== undefined) return [unreadShell(shell, scan.unread, dir)];
  if (scan.startup) state.steered = true;
  const i = scan.at;
  if (scan.command) {
    const script = args[i];
    if (script === undefined) return [];
    return innerPosts(script, `${shell} -c ${shown(script)}`, dir, home, written, state);
  }
  if (args[i] !== undefined && !scan.input) {
    const file = args[i]!;
    const named = inputPath(file, dir);
    if (named === "other") return [unreadInput(shell, dir, state)];
    if (named === undefined) return [];
  }
  // Input the parser knows, here-document, here-string or what echo or printf prints, is the script; input it knows
  // nothing of, such as another command's output, isn't.
  if (stdin !== undefined && "text" in stdin && !stdin.text.trimStart().startsWith(UNKNOWN)) {
    return innerPosts(stdin.text, `${shell}, reading its input`, dir, home, written, state);
  }
  return [unreadInput(shell, dir, state)];
}

// The posts of a script `source` or `.` runs in the shell itself, read as a shell's script file is: a file's path
// written out is left as it is, one that names the shell's input reads that input, and an option or a word with a
// part the shell fills in, such as =(…), is one whose script the parser can't find. The script can change folder or
// set a variable git reads for the rest of the command.
function sourcePosts(
  called: string,
  args: string[],
  stdin: Stdin | undefined,
  expands: boolean,
  dir: string,
  home: string,
  written: Written,
  state: State,
): Post[] {
  const file = args[0];
  if (file === undefined) return [];
  state.steered = true;
  if (/^[-+]/.test(file) || file.includes(UNKNOWN) || (expands && EXPANDS.test(file))) {
    return [unreadShell(called, file, dir)];
  }
  const named = inputPath(file, dir);
  if (named === undefined) return [];
  if (named === "other") return [unreadInput(called, dir, state)];
  if (stdin !== undefined && "text" in stdin && !stdin.text.trimStart().startsWith(UNKNOWN)) {
    return innerPosts(stdin.text, `${called}, reading its input`, dir, home, written, state);
  }
  return [unreadInput(called, dir, state)];
}

function unreadInput(shell: string, dir: string, state: State): Post {
  state.steered = true;
  return { where: "this command", kind: "commit", text: unknown("the script it reads"), cwd: dir, unreadInput: shell };
}

// A shell whose script the parser can't find: past an option it doesn't know or one the shell fills in, or a shell
// whose options it doesn't read.
function unreadShell(shell: string, word: string, dir: string): Post {
  const form = `${shell} ${shown(word)}`.trim();
  return { where: "this command", kind: "commit", text: unknown(`what ${form} runs`), cwd: dir, unreadShell: form };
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
  state: State,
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
  // zsh's precommand modifiers.
  noglob: { flags: "", valued: "", long: [], longValued: [] },
  nocorrect: { flags: "", valued: "", long: [], longValued: [] },
  "-": { flags: "", valued: "", long: [], longValued: [] },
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

interface Unwrapped {
  patterns: Pattern[];
  split?: string;
}

// The command itself, past variable assignments and commands that run the one after them. A wrapper's option it
// doesn't know leaves where the command starts unknown, so the command is returned as one it can't read. `moved` is
// called for an option, as the wrapper reads it, that runs the command in another folder or root: env -C, sudo -D,
// sudo -R, and sudo -i's login shell, which starts in the target's home. `patterns` says, beside words, which are a
// glob or a brace expansion: the shell turns one into the names it matches, so a command word, or a word between a
// wrapper and its command, that is one is read as a name the shell fills in.
// `out.patterns` is set to those of the words returned, for a command read past its wrappers, and `out.split` to a
// word of a wrapper's options that bash can split.
function unwrap(
  words: string[],
  moved: () => void = () => {},
  patterns: Pattern[] = [],
  out: Unwrapped = { patterns: [] },
): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[i]!)) i++;
    const equals = words[i] === undefined ? undefined : equalsName(words[i]!);
    if (equals !== undefined) words = [...words.slice(0, i), equals, ...words.slice(i + 1)];
    if (words[i] !== undefined && (hiddenName(words[i]!) || isGlob(patterns[i]))) return [UNREAD_NAME, words[i]!];
    // A wrapper given by its path, such as /usr/bin/env, or in another case, is the same wrapper.
    const name = words[i] === undefined ? undefined : commandName(words[i]!);
    // busybox and toybox run the command their first word names. A shell's is read with the shells.
    if (name !== undefined && MULTI_CALL.has(name)) {
      if (isGlob(patterns[i + 1])) return [UNREAD_NAME, words[i + 1]!];
      const applet = words[i + 1];
      if (applet !== undefined && shellOf(name, [applet]) === undefined) {
        i++;
        continue;
      }
    }
    const options = name === undefined || !Object.hasOwn(WRAPPERS, name) ? undefined : WRAPPERS[name];
    if (options === undefined) {
      out.patterns = patterns.slice(i);
      return words.slice(i);
    }
    let replace: string | undefined;
    let split = false;
    let shell: string | undefined;
    let exec = false;
    // Whether xargs adds one word at a time, and whether it adds words after the command's own though it has -I too.
    let single = false;
    let counted = false;
    const past = pastOptions(words, i + 1, options, (flag, value) => {
      // env -S builds the command and its first arguments from its value, by env's own quoting and expansion.
      if (name === "env" && (flag === "S" || flag === "split-string")) split = true;
      if (name === "env" && (flag === "C" || flag === "chdir")) moved();
      if (name === "sudo" && ["D", "R", "i", "chdir", "chroot", "login"].includes(flag)) moved();
      // A login shell, which runs its profile first: exec -l, or a name that starts with "-", as exec -a and env -a
      // give one.
      if (name === "exec" && flag === "l") moved();
      if ((name === "exec" || name === "env") && (flag === "a" || flag === "argv0")) {
        if (value.startsWith("-") || value.includes(UNKNOWN)) moved();
      }
      if ((name === "flock" || name === "script") && (flag === "c" || flag === "command")) shell = value;
      if (name === "watch" && (flag === "x" || flag === "exec")) exec = true;
      if (name !== "xargs") return;
      if (["n", "max-args", "L", "l", "max-lines"].includes(flag)) {
        single = value === "1" && (flag === "n" || flag === "max-args");
        counted = replace !== undefined && !single;
      }
      if (!["I", "J", "i", "replace"].includes(flag)) return;
      replace = flag === "I" || flag === "J" ? value : value || "{}";
      single = flag !== "J";
      counted = false;
    });
    if (typeof past === "string") return unreadCommand(name!, past);
    if (split) return unreadCommand(name!, "-S");
    const start = i;
    i = past + (options.positionals ?? 0);
    // A glob among the wrapper's options or arguments may become several words, or none, and move where the command
    // starts.
    for (let k = start + 1; k < Math.min(i, words.length); k++) {
      if (isGlob(patterns[k])) return [UNREAD_NAME, words[k]!];
      if (patterns[k] === "split") out.split ??= words[k]!;
    }
    if (shell !== undefined) return ["sh", "-c", shell];
    // bash's time keyword times a pipeline, which can start with a keyword of its own, as in time { …; } or time ! ….
    if (name === "time") while (i < words.length && LEADING_KEYWORDS.has(words[i]!)) i++;
    // flock's -c may also follow its lock file.
    if (name === "flock" && (words[i] === "-c" || words[i] === "--command")) return ["sh", "-c", words[i + 1] ?? ""];
    // watch runs its words joined, with sh -c, unless -x runs them as they are.
    if (name === "watch" && !exec) return i < words.length ? ["sh", "-c", words.slice(i).join(" ")] : [];
    if (name === "xargs") {
      // xargs adds arguments from its input, so the command's text is filled in only when it runs. The command it
      // runs is read on, as a wrapper's would be.
      const added = single ? ADDED_WORD : ADDED_WORDS;
      const rest = words.slice(i);
      words = replace === undefined ? rest : rest.map((w) => w.split(replace!).join(added));
      // A word it adds, or one that starts with what it puts in, can be an option.
      patterns = words.map((w, k) => patterns[i + k] || (w !== rest[k] && w.startsWith(UNKNOWN) ? "split" : false));
      if (replace === undefined || counted) {
        words = [...words, added];
        patterns.push("split");
      }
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

// The one word xargs adds at a time, with -n 1 or -I.
const ADDED_WORD = unknown("the argument xargs adds");

// The words it adds otherwise.
const ADDED_WORDS = unknown("the arguments xargs adds");

// The name given a command whose name the shell fills in, followed by that word.
const UNREAD_NAME = unknown("a command name the shell fills in");

// A call refused for a word that names what runs, which the shell fills in.
function unreadName(word: string, dir: string): Post {
  return { where: "this command", kind: "commit", text: unknown("the command's name"), cwd: dir, unreadName: shown(word) };
}

// A git or gh call refused for a word that the shell fills in from a glob or brace expansion.
function unreadWord(word: string, dir: string): Post {
  return { where: "this command", kind: "commit", text: unknown(word), cwd: dir, unreadWord: shown(word) };
}

// A git call refused for a long option whose name is none of the command's, nor short for only one.
function unreadOption(option: string, dir: string): Post {
  return { where: "this command", kind: "commit", text: unknown(option), cwd: dir, unreadOption: option };
}

// A command's name, by its path's last part, without .exe, in lower case: a file system that ignores case runs
// GIT as git, and reading it so everywhere only means a name that wouldn't run is checked too.
function commandName(word: string): string {
  return basename(equalsName(word) ?? word).replace(/\.exe$/i, "").toLowerCase();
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

// A body file's text, or unknown text that says why it isn't read.
function bodyText(file: string, path: string): string {
  if (file.startsWith("~")) return unknown(`${file}, whose ~ the shell may fill in: write the folder out`);
  try {
    return readRegular(path);
  } catch (e) {
    const large = (e as Error).message === TOO_LARGE;
    return unknown(`${file}, which ${large ? "is too large to read" : "isn't a regular file it can open"}`);
  }
}

// A file's text, or stdin's for "-" or a path that names it. A name the shell fills in is kept as the text, so it's
// refused unread, and input the parser doesn't know is unknown text.
function reader(stdin: Stdin | undefined, dir: string, written: Written): (file: string) => string {
  const load = (file: string) => {
    if (file.includes(UNKNOWN)) return file;
    if (written.later) return unknown(file);
    if (written.unsure && !isAbsolute(file)) return unknown(file);
    const path = resolve(dir, file);
    return written.texts.get(path) ?? bodyText(file, path);
  };
  return (file) => {
    const named = file.includes(UNKNOWN) ? undefined : inputPath(file, dir);
    if (named === "other") return unknown(file);
    if (file !== "-" && named === undefined) return load(file);
    if (stdin === undefined) return unknown("the command's input");
    return "text" in stdin ? stdin.text : load(stdin.file);
  };
}

function ghPosts(args: string[], stdin: Stdin | undefined, dir: string, written: Written): Post[] {
  if (args[0] === "api") return ghApiPosts(args.slice(1), reader(stdin, dir, written), dir);
  const post = parseGh(args);
  if (!post) return [];
  // Only a repository the command names once, with its host, is sure: gh could take any other from its environment.
  const repos = post.to !== undefined && "repos" in post.to ? post.to.repos : [];
  const to = repos.length === 1 && !isHostless(repos[0]!) ? { to: { repos } } : {};
  // gh expands a glob among a release's assets only when it runs, past files the command may make first.
  return [
    ...postNames(post, (pattern) => [unknown(pattern)]).map(([where, text]) => ({
      where,
      kind: post.kind,
      text,
      cwd: dir,
      name: true,
      ...to,
    })),
    ...postTexts(post, reader(stdin, dir, written)).map(([where, text, label]) => ({
      where,
      ...(label === undefined ? {} : { label }),
      kind: post.kind,
      text,
      cwd: dir,
      ...to,
    })),
  ];
}

// gh api's flags that take a value, as gh 2.92 has them. The rest are switches, -i among them.
const GH_API_VALUE_FLAGS = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "-q",
  "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache", "--input"]);

// Where a gh api request goes, for the endpoints whose text stays in the repository they name, when --hostname gives
// the host: gh takes any other from its environment or its own config. An endpoint the server could read as another
// one isn't clear.
const API_REPO =
  /^\/?repos\/([^/]+\/[^/]+)\/(?:issues|pulls|comments|commits|releases|labels|milestones|git|contents)(?:[/?]|$)/;

function apiDestination(endpoint: string, hostname: string | undefined): { to?: Destination } {
  const repo = API_REPO.exec(endpoint)?.[1];
  if (hostname === undefined || repo === undefined || /\.\.|\/\/|[%#\\]/.test(endpoint)) return {};
  return { to: { repos: [`${hostname}/${repo}`] } };
}

// gh api sends its fields, or the --input file, and switches to POST when it has either. A GraphQL query that
// isn't a mutation only reads.
function ghApiPosts(args: string[], read: (file: string) => string, dir: string): Post[] {
  let endpoint: string | undefined;
  let method: string | undefined;
  let input: string | undefined;
  let hostname: string | undefined;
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
    else if (name === "--hostname") hostname = value;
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
  let hidden = false;
  for (const { field, typed } of fields) {
    const eq = field.indexOf("=");
    const key = eq < 0 ? field : field.slice(0, eq);
    if (key.includes(UNKNOWN)) {
      // Which field it is, and where its value starts, isn't known.
      hidden = true;
      texts.push([`a field of ${target}`, unknown(shown(field)), "a field of this gh api request"]);
      continue;
    }
    if (eq < 0 || DESTINATION_KEYS.has(key)) continue;
    const value = field.slice(eq + 1);
    const text = typed && value.startsWith("@") ? read(value.slice(1)) : value;
    texts.push([`the ${key} field of ${target}`, text, `the ${key} field of this gh api request`]);
  }
  if (endpoint === "graphql") {
    const query = texts.find(([where]) => where.startsWith("the query field"))?.[1];
    if (!hidden && query !== undefined && !query.includes(UNKNOWN) && !/\bmutation\b/.test(query)) return [];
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
  const to = apiDestination(endpoint ?? "", hostname);
  return texts.map(([where, text, label]) => ({ where, label, kind, text, cwd: dir, ...to }));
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
  // Options that take no value, or only one joined on.
  flags: string;
  switches: string[];
  long: Record<string, MessageKind>;
}

type MessageKind = "message" | "file" | "trailer" | "value";

// Each long option by its full name, with what it takes. git also takes --no- before an option that has none, and
// leaves it out of one that has.
const longOptions = new Map<MessageOptions, Map<string, MessageKind | "switch">>();
function longOptionsOf(options: MessageOptions): Map<string, MessageKind | "switch"> {
  let names = longOptions.get(options);
  if (names === undefined) {
    names = new Map([
      ...options.switches.map((name) => [name, "switch"] as const),
      ...Object.entries(options.long),
    ]);
    for (const name of [...names.keys()]) {
      const other = name.startsWith("--no-") ? `--${name.slice(5)}` : `--no-${name.slice(2)}`;
      if (!names.has(other)) names.set(other, "switch");
    }
    longOptions.set(options, names);
  }
  return names;
}

// A git call's words with each shortened long option written out: git takes a name that starts only one option's.
// `unread` is the first that starts none, or several. An option's value, and what follows --, is left as it is.
function writtenOut(args: string[]): { args: string[]; unread?: string } {
  const options = gitOptions(args);
  if (options === undefined) return { args };
  const names = longOptionsOf(options);
  const out = [...args];
  let unread: string | undefined;
  for (let i = gitCommandAt(args) + 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("--")) {
      if (takesNext(arg, options)) i++;
      continue;
    }
    const eq = arg.indexOf("=");
    const given = eq < 0 ? arg : arg.slice(0, eq);
    const fits = names.has(given) ? [given] : [...names.keys()].filter((name) => name.startsWith(given));
    const name = fits[0];
    if (name === undefined || fits.length > 1) {
      unread ??= given;
      continue;
    }
    out[i] = name + arg.slice(given.length);
    if (eq < 0 && names.get(name) !== "switch") i++;
  }
  return { args: out, ...(unread === undefined ? {} : { unread }) };
}

// Whether a word of short options, as in -am, takes the next word as its last one's value.
function takesNext(arg: string, options: MessageOptions): boolean {
  if (!arg.startsWith("-")) return false;
  for (let j = 1; j < arg.length; j++) {
    if (options.joined.includes(arg[j]!)) return false;
    if (options.short.includes(arg[j]!)) return j + 1 === arg.length;
  }
  return false;
}

function gitOptions(args: string[]): MessageOptions | undefined {
  const command = args[gitCommandAt(args)];
  return command === "commit" ? COMMIT : command === "tag" ? TAG : undefined;
}

const COMMIT: MessageOptions = {
  where: KIND_NAMES.commit,
  short: "mFCctU",
  joined: "Su",
  flags: "aeinopqsvz",
  switches: [
    "--ahead-behind", "--all", "--allow-empty", "--allow-empty-message", "--amend", "--branch", "--dry-run", "--edit",
    "--end-of-options", "--gpg-sign", "--help", "--include", "--interactive", "--long", "--no-no-post-rewrite",
    "--no-no-verify", "--no-post-rewrite", "--no-verify", "--null", "--only", "--patch", "--pathspec-file-nul",
    "--porcelain", "--quiet", "--reset-author", "--short", "--signoff", "--status", "--untracked-files", "--verbose",
  ],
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
    "--unified": "value",
    "--inter-hunk-context": "value",
  },
};

const TAG: MessageOptions = {
  where: "this tag message",
  short: "mFu",
  joined: "n",
  flags: "adefilsv",
  switches: [
    "--annotate", "--color", "--column", "--create-reflog", "--delete", "--edit", "--end-of-options", "--force",
    "--help", "--ignore-case", "--list", "--omit-empty", "--sign", "--verify",
  ],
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
    "--with": "value",
    "--without": "value",
    "--merged": "value",
    "--no-merged": "value",
    "--points-at": "value",
  },
};

const GIT_VALUE_OPTIONS = new Set([
  "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source", "--shallow-file",
]);

// The messages git commit and git tag are given. A push is the pre-push hook's to check, since only git knows
// what it sends.
function gitPosts(
  args: string[],
  stdin: Stdin | undefined,
  cwd: string,
  written: Written,
  state: State,
): Post[] {
  let dir = cwd;
  let files = written;
  // Whether the repository the message goes to is surely the one at `dir`: no option before the command but a
  // -C the hook can follow.
  let plain = true;
  // Whether git surely reads each -C as the folder `dir` names.
  let direct = true;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-C") {
      const to = args[++i];
      if (to !== undefined && !to.includes(UNKNOWN)) {
        if (!isDirect(dir, to)) direct = false;
        dir = resolve(dir, to);
        if (isAbsolute(to)) files = { ...files, unsure: false };
      } else {
        plain = false;
        files = { ...files, unsure: true };
      }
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
  return messages(args.slice(i + 1), options, reader(stdin, dir, files)).map(([where, text, label]) => ({
    where,
    ...(label === undefined ? {} : { label }),
    kind: "commit",
    text,
    cwd: dir,
    ...(files.unsure ? { unsure: true } : {}),
    ...(plain ? { message: true } : {}),
    ...(plain && direct ? { to: { from: "git" as const } } : {}),
  }));
}

// Whether a path names the same folder read as text and read by the system, which follows each link in it before a ..
// after it: one with no .. and no link past the folder it starts from.
function isDirect(dir: string, path: string): boolean {
  if (path.split(/[\\/]/).includes("..")) return false;
  try {
    return realpathSync(resolve(dir, path)) === resolve(realpathSync(dir), path);
  } catch {
    return false;
  }
}

// A glob or brace expansion the shell turns into other words, or into none, in a git call: in its options or
// subcommand, or anywhere in a commit or a tag, which can post what the words become. A brace expansion anywhere,
// since its alternatives can be options, as in {--body,x}. A glob among another subcommand's operands, as in git add
// src/*.ts, is left alone.
function gitPattern(args: string[], patterns: Pattern[]): string | undefined {
  let i = 0;
  while (i < args.length && (args[i]!.startsWith("-") || isGlob(patterns[i]))) {
    if (args[i] === "-C" || GIT_VALUE_OPTIONS.has(args[i]!)) i++;
    i++;
  }
  const posts = args[i] === "commit" || args[i] === "tag";
  return args.find((arg, k) => isGlob(patterns[k]) && (k <= i || arg.startsWith("-") || posts || patterns[k] === "brace"));
}

// A word of a git or gh call that the shell fills in and that can make it another command, or add options to it: the
// subcommand, or in a call that posts, the script's own parameters ("$@") or a whole array, which can be several words.
// A lone parameter or variable among the operands, as in gh pr view "$1", is read as the operand it stands for.
function filledIn(name: string, args: string[], arrays: Set<string>): string | undefined {
  const valued = (arg: string) =>
    name === "git" ? arg === "-C" || GIT_VALUE_OPTIONS.has(arg) : arg === "-R" || arg === "--repo";
  const words: string[] = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    if (valued(args[i]!)) i++;
    else if (!args[i]!.startsWith("-")) words.push(args[i]!);
  }
  const [first = "", second = ""] = words;
  if (first.includes(UNKNOWN)) return first;
  if (name === "gh" && POSTING_GROUPS.has(first) && second.includes(UNKNOWN)) return second;
  const api = name === "gh" && first === "api";
  const posts = name === "git" ? first === "commit" || first === "tag" : api || parseGh(args) !== undefined;
  if (!posts) return undefined;
  return args.find((arg) => severalWords(arg, arrays) || (api && /^\u{E000}\$\{?\d/u.test(arg)));
}

// Whether a word holds all of the script's parameters (zsh's argv too) or more than one element of an array, which zsh
// also gives for the array's name, anywhere in what the shell fills in. An index is one element's only when it's plain.
// zsh's flags, in parentheses or as =, ~ or ^, and bash's ${!name} can make any value several words.
function severalWords(word: string, arrays: Set<string>): boolean {
  const several = (name: string) => name === "@" || name === "*" || name === "argv" || arrays.has(name);
  return [...word.matchAll(/\u{E000}(\$(?!\()[^\u{E001}]*)/gu)].some(([, filled]) =>
    [...filled!.matchAll(/\$(?:\{([(=~^!]?)([@*]|\w+)?(\[[^\]]*\]?)?|([=~^]*)([@*]|\w+))/g)].some(
      ([, flag, braced = "", index, mark, bare = ""]) =>
        !!flag || !!mark || (index === undefined ? several(braced || bare) : !/^\[[-+$\w{} "'.]+\]$/.test(index)),
    ),
  );
}

// A word of a git or gh call that posts which the shell fills in and which can be an option: one that starts with - and
// whose option's name or letters are filled in, or one with an unquoted part, which bash can split, `before` the
// command among its wrapper's options too. A lone variable given as the issue or pull request, or the one word xargs
// adds there, is read as its number, and after -- no word is an option. Any gh api call can post with one more option,
// so only its endpoint may be split, when it doesn't post as written (`posts`).
function filledWord(
  name: string,
  args: string[],
  patterns: Pattern[],
  posts: boolean,
  before: string | undefined,
): { word: string; quotable: boolean } | undefined {
  const git = name === "git" ? gitOptions(args) : undefined;
  const api = name === "gh" && args[0] === "api";
  const takes = git
    ? (flag: string) => git.short.includes(flag[1]!) || git.joined.includes(flag[1]!)
    : api
      ? (flag: string) => GH_API_VALUE_FLAGS.has(flag)
      : name === "gh" ? ghValueFlags(args) : undefined;
  if (takes === undefined) return undefined;
  const full = git === undefined ? args : writtenOut(args).args;
  const end = args.findIndex((arg, k) => arg === "--" && !mayTakeNext(full[k - 1] ?? "", takes, git));
  const options = end < 0 ? args : args.slice(0, end);
  const named = options.find((arg) => hiddenOption(arg, takes));
  if (named !== undefined) return { word: named, quotable: false };
  if (before !== undefined && (!api || posts)) return { word: before, quotable: true };
  const item = name === "gh" && !api ? parseGh(args)?.item : undefined;
  const lone =
    item !== undefined &&
    (item === ADDED_WORD || /^\u{E000}\$(?:\w+|\{\w+\})\u{E001}$/u.test(item)) &&
    args.indexOf(item) === args.lastIndexOf(item);
  const endpoint = api && !posts ? apiEndpoint(args) : -1;
  const word = options.find(
    (arg, k) => patterns[k] === "split" && !(lone && arg === item) && (k !== endpoint || arg === ADDED_WORDS),
  );
  return word === undefined ? undefined : { word, quotable: /[$`]/.test(word) };
}

// Whether the shell fills in which option a word that starts with - is, rather than only the option's value.
function hiddenOption(arg: string, takes: (flag: string) => boolean): boolean {
  if (!arg.startsWith("-")) return false;
  if (arg.startsWith("--")) return arg.split("=")[0]!.includes(UNKNOWN);
  for (const c of arg.slice(1)) {
    if (c === UNKNOWN) return true;
    if (takes(`-${c}`)) return false;
  }
  return false;
}

// Whether the word after this one may be its value: it's an option that takes one, or one that isn't listed.
function mayTakeNext(arg: string, takes: (flag: string) => boolean, git: MessageOptions | undefined): boolean {
  if (!arg.startsWith("-")) return false;
  if (arg.startsWith("--")) return !arg.includes("=") && (git === undefined || longOptionsOf(git).get(arg) !== "switch");
  for (let j = 1; j < arg.length; j++) {
    if (takes(`-${arg[j]}`)) return j + 1 === arg.length && !git?.joined.includes(arg[j]!);
    if (!git?.flags.includes(arg[j]!)) return true;
  }
  return false;
}

// Where a gh api call's endpoint is among its words: the first that's no option or option's value.
function apiEndpoint(args: string[]): number {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) return i;
    if (arg.startsWith("--")) {
      if (GH_API_VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    const flag = shortFlag(arg, (f) => GH_API_VALUE_FLAGS.has(f));
    if (flag !== undefined && flag.value === undefined) i++;
  }
  return -1;
}

// Where git's subcommand is among its words, past its own options.
function gitCommandAt(args: string[]): number {
  let i = 0;
  while (args[i]?.startsWith("-")) i += args[i] === "-C" || GIT_VALUE_OPTIONS.has(args[i]!) ? 2 : 1;
  return i;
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

// The GitHub tools whose text stays in the repository they're given: the ones for issues, pull requests, comments,
// reviews and releases, by name, in lower case and without separators.
const SCOPED_TOOLS = new Set([
  "createissue", "updateissue", "issuewrite", "addissuecomment", "createpullrequest", "updatepullrequest",
  "mergepullrequest", "pullrequestreviewwrite", "createpullrequestreview", "creatependingpullrequestreview",
  "createandsubmitpullrequestreview", "submitpendingpullrequestreview", "addpullrequestreviewcomment",
  "addpullrequestreviewcommenttopendingreview", "addcommenttopendingreview", "addreplytopullrequestcomment",
  "createrelease", "updaterelease",
]);

// Every string a GitHub tool is given, but for tools that only read. A file's contents are checked as the lines a
// push would add to it.
export function mcpPosts(toolName: string, input: unknown, cwd: string): Post[] {
  const tool = toolName.slice(toolName.lastIndexOf("__") + 2);
  if (/^(get|list|search|read)_|_read$/.test(tool)) return [];
  const kind = toolKind(tool);
  const posts: Post[] = [];
  // Whether the input names a repository anywhere but at its top, so where each part goes isn't clear.
  let nested = false;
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
        if (DESTINATION_KEYS.has(key) && path !== "") nested = true;
        if (DESTINATION_KEYS.has(key) || (isFile && key === "content")) continue;
        walk(v, path ? `${path}.${key}` : key);
      }
    }
  };
  walk(input, "");
  const { owner, repo } = (input ?? {}) as Record<string, unknown>;
  const scoped = SCOPED_TOOLS.has(tool.toLowerCase().replace(/[-_]/g, ""));
  if (scoped && !nested && typeof owner === "string" && typeof repo === "string") {
    for (const post of posts) post.to = { repos: [`github.com/${owner}/${repo}`] };
  }
  return posts;
}

// Every string a tool the config lists is given, but under the keys it leaves out. A listed tool is checked whatever its
// name says it does. Nothing says surely where it posts, so no exception for a named repository applies, and no
// repository's allowlist, the one worked in included. An object with a path and content may be a page, so it isn't read
// as a repository's file, which could be exempt.
export function listedPosts(toolName: string, input: unknown, cwd: string, skipKeys: string[]): Post[] {
  const tool = toolName.slice(toolName.lastIndexOf("__") + 2);
  const kind = toolKind(tool);
  return leaves(input, "", new Set(skipKeys)).map(([path, text]) => ({ where: `${path} of ${tool}`, kind, text, cwd, unsure: true }));
}

function toolKind(tool: string): Kind {
  if (/comment/.test(tool)) return "comment";
  if (/review/.test(tool)) return "review";
  if (/pull/.test(tool)) return "pr";
  if (/issue/.test(tool)) return "issue";
  if (/commit|file|push|branch|tag/.test(tool)) return "commit";
  return "comment";
}

// The JSON string values in a request body or a tool's input, each with its path, but for those under a skipped key.
function leaves(value: unknown, path = "", skip = DESTINATION_KEYS): [string, string][] {
  if (typeof value === "string") return [[path || "the text", value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${path}[${i}]`, skip));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) =>
    skip.has(key) ? [] : leaves(v, path ? `${path}.${key}` : key, skip),
  );
}

// The shell source of the first thing in a text that the shell fills in.
export function firstUnknown(text: string): string {
  const start = text.indexOf(UNKNOWN);
  const end = text.indexOf(UNKNOWN_END, start);
  return text.slice(start + 1, end < 0 ? undefined : end);
}
