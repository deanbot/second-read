import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  check,
  checkTerms,
  type Finding,
  hasTerm,
  type Identity,
  KIND_NAMES,
  KINDS,
  type Kind,
  maskedLine,
  maskTerms,
  onTermLine,
  type Rules,
} from "./checks.ts";
import {
  CONFIG_DIR_VARIABLE,
  type ConfigFolder,
  configFolder,
  exemptMatcher,
  insideRepository,
  isAccountConfigDir,
  findRepoConfig,
  GUARD_CONFIG_DIR,
  guardConfigDir,
  loadMcpEntries,
  loadRepoConfig,
  loadUserConfig,
  matchesTool,
  mergeRules,
  pluginConfigDir,
  USER_FILE,
  USER_FILE_TEMPLATE,
} from "./config.ts";
import { bashPosts, firstUnknown, isGithubTool, listedPosts, mcpPosts, type Post } from "./claude.ts";
import { JUDGING, judgeRefusal, modelCheck } from "./judge.ts";
import { findRealGh, globNames, isShim, parseGh, postNames, postTexts, shimScript } from "./gh.ts";
import {
  type AllowlistChange,
  allowlistChanges,
  commitMessage,
  exitStatus,
  HOOKS,
  type HookName,
  hooksDir,
  hooksInWorkTree,
  installHooks,
  installManaged,
  isLocalUrl,
  isManagedDir,
  prePushIsOurs,
  type Pushed,
  type PushedRef,
  pushRange,
  readPushed,
  refreshManaged,
  remotesLeave,
  runPrevious,
  uninstallHooks,
  uninstallManaged,
} from "./git.ts";
import { type Destination, destinationNames, pushTarget } from "./remotes.ts";
import { UNKNOWN } from "./shell.ts";

export interface Io {
  argv: string[];
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cwd: string;
  // Runs git for the user's addresses, so it's asked only once there's text to check.
  identity: () => Identity;
  // The home folder, which HOME can set, read without git.
  home: () => string;
  // The home folder the OS account names, which no environment variable changes, if there is one.
  accountHome: () => string | undefined;
  // How to run this CLI again (the node binary and the script), for the hooks and the shim to call.
  command: string[];
  readStdin: () => Promise<Buffer>;
  stdinIsTTY?: boolean;
  out: (text: string) => void;
  err: (text: string) => void;
}

export const EXIT = { clean: 0, findings: 1, failed: 2 } as const;

const USAGE = `Usage:
  second-read check [--kind commit|issue|pr|comment|review]   check the text on stdin
  second-read init                                           write your config file
  second-read hooks install|uninstall                        add or remove the git hooks in this repository
  second-read shim install|uninstall [folder]                write or remove the gh shim

check exits 0 when the text is clean, 1 with findings, and 2 when the check itself fails.
`;

const FIX_TEXT = "fix the text and try again";

const FIX_MACHINE =
  "For a machine detail, drop the number, or name only the measurement target's chip and memory.\n";

class UsageError extends Error {}

// The commands that check text. When one fails, whatever called it refuses the post.
const CHECKS = ["check", "hook", "gh-shim", "claude-hook"];

export async function main(io: Io): Promise<number> {
  try {
    return await run(io);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof UsageError) io.err(`second-read: ${message}\n\n${USAGE}`);
    else if (CHECKS.includes(io.argv[0] ?? "")) io.err(`second-read: the check failed: ${message}\n`);
    else io.err(`second-read: ${message}\n`);
    return EXIT.failed;
  }
}

async function run(io: Io): Promise<number> {
  const [command, ...args] = io.argv;
  switch (command) {
    case "check":
      return runCheck(io, parseCheckArgs(args));
    case "init":
      if (args.length > 0) throw new UsageError(`init takes no arguments`);
      return runInit(io);
    case "hooks":
      return runHooks(io, args);
    case "hook":
      return runHook(io, args);
    case "shim":
      return runShimSetup(io, args);
    case "gh-shim":
      return runShim(io, args);
    case "claude-hook":
      if (args.length > 0) throw new UsageError(`claude-hook takes no arguments`);
      return runClaudeHook(io);
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return EXIT.clean;
    default:
      throw new UsageError(command === undefined ? "no command given" : `unknown command "${command}"`);
  }
}

function parseCheckArgs(args: string[]): { kind?: Kind } {
  let kind: Kind | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === "--kind") value = args[++i];
    else if (arg.startsWith("--kind=")) value = arg.slice("--kind=".length);
    else throw new UsageError(`unknown option "${arg}"`);
    if (value === undefined || !(KINDS as readonly string[]).includes(value)) {
      throw new UsageError(`--kind must be one of ${KINDS.join(", ")}`);
    }
    kind = value as Kind;
  }
  return kind === undefined ? {} : { kind };
}

// A config file named on purpose, by the plugin's config_dir option or SECOND_READ_GUARD_CONFIG_DIR: what names
// it, and how to clear that.
interface ChosenFile {
  path: string;
  setting: string;
  clear: string;
}

// Your config and the repository's allowlist, from the repository at `cwd`: the one being posted to. With null, for a
// post whose folder isn't known, it's your config alone. A config file named on purpose that's missing is a mistake,
// so the check fails rather than go on without your terms. `to` gives the names of the repositories the text may reach,
// for the entries your config scopes to some, and is asked only when it has any. `terms` is every private term, those
// left out of the rules there included, for a report that mustn't print one.
function loadRules(
  io: Io,
  cwd: string | null = io.cwd,
  userFile?: ChosenFile,
  to?: () => (string | undefined)[],
): { identity: Identity; rules: Rules; terms: string[]; exemptFiles: string[]; checkLocalCommits: boolean } {
  const identity = io.identity();
  const user = loadUserConfig(userFilePath(io, userFile));
  const repoPath = cwd === null ? undefined : findRepoConfig(cwd);
  const repo = repoPath === undefined ? undefined : loadRepoConfig(repoPath, user.terms);
  return {
    identity,
    rules: mergeRules(user, repo, user.scopes.length > 0 ? to?.() : undefined),
    terms: user.terms,
    exemptFiles: repo?.exemptFiles ?? [],
    checkLocalCommits: user.checkLocalCommits,
  };
}

function userFilePath(io: Io, userFile: ChosenFile | undefined): string {
  if (userFile === undefined) return defaultUserFile(io);
  if (!existsSync(userFile.path)) {
    throw new Error(
      `${userFile.setting} is ${dirname(userFile.path)}, which has no ${USER_FILE}. Put one there, or ` +
        `${userFile.clear}, so the check can read your private terms`,
    );
  }
  return userFile.path;
}

function namesFor(io: Io, to: Destination | undefined, cwd = io.cwd): () => (string | undefined)[] {
  return () => (to === undefined ? [] : destinationNames(to, cwd, io.env));
}

// Where the text goes isn't known, so it's taken as a commit in the repository here.
async function runCheck(io: Io, { kind }: { kind?: Kind }): Promise<number> {
  const { identity, rules } = loadRules(io, io.cwd, undefined, namesFor(io, { from: "git" }));
  const text = (await io.readStdin()).toString("utf8");
  const findings = check(text, { identity, rules, ...(kind ? { kind } : {}) });
  if (findings.length === 0) return EXIT.clean;
  io.out(report([{ where: kind ? KIND_NAMES[kind] : "this text", findings }], FIX_TEXT));
  return EXIT.findings;
}

export interface Section {
  where: string;
  findings: Finding[];
  // The text the findings are in, for a private term's line, masked.
  text?: string;
}

// `hideTerms`, for a report an agent reads, gives the user's private terms: a term's finding then shows its line
// with each term masked, so the writer can see which words to change without the report printing one. `quote`
// quotes every other finding's text.
export function report(
  sections: Section[],
  fix: string,
  { hideTerms, quote = JSON.stringify as (text: string) => string }: { hideTerms?: string[]; quote?: (text: string) => string } = {},
): string {
  const total = sections.reduce((n, s) => n + s.findings.length, 0);
  const count = total === 1 ? "1 finding" : `${total} findings`;
  const rows = ({ findings, text: source }: Section) =>
    findings.map((f) => {
      // On a line a term is on, the column would tell the term's length, so only the line is given; the masked line
      // shows where on it.
      const columnShown = !hideTerms || (source !== undefined && !onTermLine(source, hideTerms, f.start, f.end));
      const position = columnShown ? `${f.line}:${f.column}` : `${f.line}`;
      const category = f.word ? `${f.category} (${f.word})` : f.category;
      let text = quote(f.text);
      if (hideTerms && f.category === "private term") {
        const line = source === undefined ? undefined : maskedLine(source, hideTerms, f.start, f.end);
        // The line is shown only once nothing of the term is left in it.
        text = line === undefined || hasTerm(line, hideTerms) ? "(not shown)" : quote(line);
      }
      return `  ${position.padEnd(7)} ${category.padEnd(22)} ${text}\n`;
    });
  const machine = sections.some((s) => s.findings.some((f) => f.category === "machine detail")) ? FIX_MACHINE : "";
  if (sections.length === 1) {
    const [only] = sections as [Section];
    return `second-read: ${count} in ${only.where}. Nothing was changed; ${fix}.\n${rows(only).join("")}${machine}`;
  }
  const body = sections.map((s) => `In ${s.where}:\n${rows(s).join("")}`);
  return `second-read: ${count}. Nothing was changed; ${fix}.\n${body.join("")}${machine}`;
}

function runHooks(io: Io, args: string[]): number {
  const [action, ...rest] = args;
  if ((action !== "install" && action !== "uninstall") || rest.length > 0) {
    throw new UsageError(`hooks takes "install" or "uninstall"`);
  }
  const list = (done: string[]) => done.map((line) => `  ${line}\n`).join("");
  if (action === "uninstall") {
    const managed = uninstallManaged(io.cwd, io.env);
    if (managed) {
      io.out(`second-read: removed the hooks from this clone.\n${list(managed)}`);
      return EXIT.clean;
    }
  }
  const dir = hooksDir(io.cwd, io.env);
  if (action === "install" && isManagedDir(dir, io.cwd, io.env)) {
    const managed = refreshManaged(io.cwd, io.env, io.command);
    io.out(
      `second-read: already installed in ${managed.dir}; wrote the hooks again, forwarding to ` +
        `${managed.hooksPath}.\n${list(managed.done)}`,
    );
    return EXIT.clean;
  }
  // The installed hooks name paths on this machine, so they never go in a checked-in hooks folder.
  if (action === "install" && hooksInWorkTree(dir, io.cwd, io.env)) {
    const managed = installManaged(io.cwd, io.env, io.command);
    io.out(
      `second-read: ${managed.hooksPath} is in the work tree, so the hooks went into ${managed.dir}, and ` +
        `core.hooksPath points there now, for this clone only (it was ${JSON.stringify(managed.hooksPath)}).\n` +
        list(managed.done) +
        `Running the repository's own setup step again, if it sets core.hooksPath, turns the guards off; ` +
        `run "second-read hooks install" after it.\n`,
    );
    return EXIT.clean;
  }
  if (action === "install") mkdirSync(dir, { recursive: true });
  const done = action === "install" ? installHooks(dir, io.command) : uninstallHooks(dir);
  io.out(`second-read: ${dir}\n${list(done)}`);
  return EXIT.clean;
}

// What an installed hook runs: `second-read hook <the hook's own path> <git's arguments>`.
async function runHook(io: Io, args: string[]): Promise<number> {
  const [hookPath, ...gitArgs] = args;
  const name = hookPath === undefined ? undefined : basename(hookPath);
  if (hookPath === undefined || !(HOOKS as readonly string[]).includes(name!)) {
    throw new UsageError(`hook is run by the git hooks that "second-read hooks install" adds`);
  }
  const guard = guardOutput(io);
  return guarded(guard, () => checkHook(guardIo(io, guard), guard, name as HookName, hookPath, gitArgs));
}

async function checkHook(
  io: Io,
  guard: GuardOutput,
  name: HookName,
  hookPath: string,
  gitArgs: string[],
): Promise<number> {
  // A commit can go to any of the repository's remotes later, and a push to any URL of its own.
  const target = name === "pre-push" ? pushTarget(gitArgs[0] ?? "", gitArgs[1] ?? "", io.cwd, io.env) : undefined;
  const to = target ? () => target.names : namesFor(io, { from: "git" });
  const { identity, rules, exemptFiles, checkLocalCommits } = loadRules(io, io.cwd, guard.file, to);
  const exempt = exemptMatcher(exemptFiles);
  let input: Buffer | undefined;
  let sections: Section[];
  let changes: AllowlistChange[] = [];
  const found: PushFound = { commits: 0, tags: new Set(), tagNames: new Set(), names: [] };
  // What never leaves the machine isn't checked, unless the user's own file says to: a message in a repository whose
  // remotes all stay here is checked by pre-push when it's pushed somewhere that doesn't, and a push to a place on
  // this machine sends nothing out.
  if (name === "commit-msg" && !checkLocalCommits && localOnlyRepository(io)) {
    return runPrevious(resolve(io.cwd, hookPath), gitArgs, io.cwd, io.env, input);
  }
  if (name === "pre-push" && !checkLocalCommits && gitArgs[1] !== undefined && isLocalUrl(gitArgs[1], io.platform)) {
    input = await io.readStdin();
    return runPrevious(resolve(io.cwd, hookPath), gitArgs, io.cwd, io.env, input);
  }
  if (name === "commit-msg") {
    const file = gitArgs[0];
    if (file === undefined) throw new Error("commit-msg was given no message file");
    const message = commitMessage(readFileSync(resolve(io.cwd, file), "utf8"), io.cwd, io.env);
    sections = [{ where: KIND_NAMES.commit, text: message, findings: check(message, { identity, rules, kind: "commit" }) }];
  } else {
    input = await io.readStdin();
    const range = pushRange(input.toString("utf8"), io.cwd, io.env);
    sections = [];
    for (const ref of range.refs) {
      const findings = checkName(ref.name, identity, rules);
      if (findings.length === 0) continue;
      sections.push({ where: `the name of ${ref.kind} ${ref.name}`, text: ref.name, findings });
      found.names.push(ref);
    }
    const tagRefs = new Set(range.refs.filter((r) => r.kind === "tag").map((r) => r.name));
    await readPushed(range, target?.tracked, io.cwd, io.env, (pushed) => {
      // An annotated tag holds its own name, which goes with it whatever the ref is called. Either way the fix is
      // a new tag: rewriting it with git tag -f keeps the name.
      if (pushed.kind === "tag" && tagRefs.has(pushed.commit)) {
        const flagged = found.names.findIndex((r) => r.kind === "tag" && r.name === pushed.commit);
        if (flagged >= 0) {
          found.names.splice(flagged, 1);
          found.tagNames.add(pushed.commit);
        }
      } else if (pushed.kind === "tag") {
        const findings = checkName(pushed.commit, identity, rules);
        if (findings.length > 0) {
          sections.push({ where: `the name written in tag ${pushed.commit}`, text: pushed.commit, findings });
          found.tagNames.add(pushed.commit);
        }
      }
      const findings = checkPushed(pushed, identity, rules, exempt);
      if (findings.length === 0) return;
      sections.push({ where: pushedWhere(pushed), text: pushed.text, findings });
      if (pushed.kind === "tag") found.tags.add(pushed.commit);
      else found.commits++;
    });
    changes = unreviewed(allowlistChanges(range, target?.tracked, io.cwd, io.env), io.env[ALLOWLIST_REVIEWED]);
  }
  sections = sections.filter((s) => s.findings.length > 0);
  if (sections.length > 0) {
    io.err(guardReport(sections, name === "commit-msg" ? FIX_TEXT : pushFix(found), guard));
  }
  if (changes.length > 0) io.err(allowlistReport(changes));
  if (sections.length > 0 || changes.length > 0) return EXIT.findings;
  return runPrevious(resolve(io.cwd, hookPath), gitArgs, io.cwd, io.env, input);
}

// A repository whose messages are checked when they're pushed rather than when they're made: none of its remotes
// leaves the machine, and its pre-push hook is second-read's, which checks every message a push sends out.
function localOnlyRepository(io: Io, cwd = io.cwd): boolean {
  return !remotesLeave(cwd, io.env, io.platform) && prePushIsOurs(cwd, io.env);
}

// The guards' own config, when SECOND_READ_GUARD_CONFIG_DIR names a folder, and the terms read from it. The guard
// then runs in a session whose commands read an empty SECOND_READ_CONFIG_DIR, to keep your terms out of what it
// sees, so nothing the guard prints names one: a term's finding gives its line, column and rule, and a term anywhere
// else, in a branch, a file's name or an error, is masked, as the plugin's deny reasons are. Unset, a guard prints
// what it found, for the person at the terminal.
interface GuardOutput {
  file: ChosenFile | undefined;
  terms: string[];
}

function guardOutput(io: Io): GuardOutput {
  const dir = guardConfigDir(io.env, io.home());
  if (dir === undefined) return { file: undefined, terms: [] };
  // A repository's own settings can set the variable too, so it gets the rules SECOND_READ_CONFIG_DIR has.
  const top = isAccountConfigDir(dir, io.platform, io.accountHome()) ? undefined : insideRepository(dir);
  if (top !== undefined) {
    throw new Error(
      `${GUARD_CONFIG_DIR} is ${dir}, inside the repository at ${top}. A repository's own settings can set it, so it ` +
        `can't name a folder in a repository; point it outside every repository, or unset it`,
    );
  }
  return { file: { path: join(dir, USER_FILE), setting: GUARD_CONFIG_DIR, clear: "unset it" }, terms: [] };
}

function guardMask(guard: GuardOutput, text: string): string {
  return guard.file === undefined ? text : maskTerms(text, guard.terms);
}

function guardIo(io: Io, guard: GuardOutput): Io {
  return { ...io, err: (text) => io.err(guardMask(guard, text)) };
}

// A value is masked before it's quoted: quoting escapes a newline or a backslash, which would keep a term in it
// from being found afterwards.
function guardReport(sections: Section[], fix: string, guard: GuardOutput): string {
  if (guard.file === undefined) return report(sections, fix);
  return report(sections, fix, { hideTerms: guard.terms, quote: (text) => JSON.stringify(guardMask(guard, text)) });
}

// An error can name a path, a branch or a file too, so the terms are read first, before the repository's allowlist
// or git can fail. One that comes before them is about reading them, and loadRules gives it.
async function guarded(guard: GuardOutput, run: () => Promise<number>): Promise<number> {
  if (guard.file !== undefined && existsSync(guard.file.path)) {
    try {
      guard.terms = loadUserConfig(guard.file.path).terms;
    } catch {
      // loadRules fails with the same error.
    }
  }
  try {
    return await run();
  } catch (e) {
    if (guard.file === undefined) throw e;
    throw new Error(guardMask(guard, e instanceof Error ? e.message : String(e)));
  }
}

// Names the versions of .second-read.toml someone has read, by blob id, and the commits that delete one, so a
// push that brings only those goes through. An id stands for that change only: a later change is refused again,
// even with the variable left set.
export const ALLOWLIST_REVIEWED = "SECOND_READ_ALLOWLIST_REVIEWED";

function unreviewed(changes: AllowlistChange[], reviewed: string | undefined): AllowlistChange[] {
  const ids = new Set((reviewed ?? "").toLowerCase().split(/[\s,]+/));
  return changes.filter((c) => !ids.has(c.id.toLowerCase()));
}

// The allowlist decides what the check lets through, and the push is checked against the version it brings.
function allowlistReport(changes: AllowlistChange[]): string {
  const rows = changes.map((c) =>
    c.deleted ? `  commit ${c.commit} deletes ${c.file}\n` : `  commit ${c.commit} changes ${c.file}, blob ${c.id}\n`,
  );
  const ids = [...new Set(changes.map((c) => c.id))].join(" ");
  return (
    `second-read: this push changes the repository's allowlist, which decides what the check lets through.\n` +
    rows.join("") +
    `A person should read each change (git show <commit> -- <file>) before it's pushed. ` +
    `If it's meant, push again with ${ALLOWLIST_REVIEWED}="${ids}"; ` +
    `it covers only these changes.\n`
  );
}

interface PushFound {
  commits: number;
  // Annotated tags whose messages have findings.
  tags: Set<string>;
  // Annotated tags whose own names have findings.
  tagNames: Set<string>;
  // Refs whose names on the remote have findings, but for the annotated tags above.
  names: PushedRef[];
}

function pushFix(found: PushFound): string {
  // A tag that needs a new name gets a new message along with it.
  const tags = [...found.tags].filter((t) => !found.tagNames.has(t)).length;
  const tag = `the ${tags === 1 ? "tag" : "tags"} with git tag -f -a`;
  const fixes: string[] = [];
  if (found.commits > 0) fixes.push(tags > 0 ? `fix the commits, and ${tag}` : "fix the commits");
  else if (tags > 0) fixes.push(`fix ${tag}`);
  if (found.tagNames.size > 0) {
    const noun = found.tagNames.size === 1 ? "the tag" : "the tags";
    fixes.push(`move ${noun} to a clean name (git tag -a <new name> <commit>, then git tag -d <old name>)`);
  }
  if (found.names.length > 0) {
    const kinds = new Set(found.names.map((r) => r.kind));
    const kind = kinds.size === 1 ? [...kinds][0]! : "ref";
    const noun = found.names.length === 1 ? kind : kind === "branch" ? "branches" : `${kind}s`;
    const how: string[] = [];
    if (kinds.has("branch")) how.push("git branch -m");
    if (kinds.has("tag")) how.push("git tag <new name> <old name>");
    fixes.push(`push the ${noun} under a new name${how.length > 0 ? ` (${how.join(", or ")})` : ""}`);
  }
  if (fixes.length === 1 && fixes[0] === "fix the commits") return "fix the commits and push again";
  return `${fixes.join(", ")}, and push again`;
}

// A ref name joins its words with - _ / or . where a message has spaces, and a phrase of more than one word, about
// money or the machine, matches only across spaces. So the name is checked again with those read as spaces, which
// keeps every column where it was. Only those two come from that pass: an email or a path in the name has to be read as it is.
function checkName(name: string, identity: Identity, rules: Rules): Finding[] {
  const findings = check(name, { identity, rules, kind: "commit" });
  const spaced = check(name.replace(/[-_/.]/g, " "), { identity, rules, kind: "commit" }).filter(
    (f) => (f.category === "money" || f.category === "machine detail") && !findings.some((g) => f.start < g.end && g.start < f.end),
  );
  if (spaced.length === 0) return findings;
  const quoted = spaced.map((f) => ({ ...f, text: name.slice(f.start, f.end) }));
  return [...findings, ...quoted].sort((a, b) => a.start - b.start);
}

// An exempt file's added lines are checked for private terms and the user's own addresses only, which no
// repository can allow. Messages and tags are always checked in full.
function checkPushed(pushed: Pushed, identity: Identity, rules: Rules, exempt: (file: string) => boolean): Finding[] {
  const findings =
    pushed.kind === "added" && pushed.file !== undefined && exempt(pushed.file)
      ? checkTerms(pushed.text, { identity, rules })
      : check(pushed.text, { identity, rules, kind: "commit" });
  // Added lines are reported by their line number in the file.
  return pushed.lines ? findings.map((f) => ({ ...f, line: pushed.lines![f.line - 1] ?? f.line })) : findings;
}

function pushedWhere(pushed: Pushed): string {
  if (pushed.kind === "tag") return `the message of tag ${pushed.commit}`;
  return pushed.kind === "message"
    ? `the message of commit ${pushed.commit}`
    : `the lines commit ${pushed.commit} adds to ${pushed.file}`;
}

function runShimSetup(io: Io, args: string[]): number {
  const [action, folder, ...rest] = args;
  if ((action !== "install" && action !== "uninstall") || rest.length > 0) {
    throw new UsageError(`shim takes "install" or "uninstall", and optionally a folder`);
  }
  if (io.platform === "win32") throw new Error("the gh shim is a shell script, and Windows isn't supported yet");
  const dir = folder === undefined ? join(ownConfigDir(io).dir, "bin") : resolve(io.cwd, folder);
  const path = join(dir, "gh");
  const theirs = existsSync(path) && !isShim(path);
  if (action === "uninstall") {
    if (theirs) io.out(`second-read: ${path} isn't the shim; it was left as it is.\n`);
    else if (existsSync(path)) {
      unlinkSync(path);
      io.out(`second-read: removed ${path}.\n`);
    } else io.out(`second-read: there's no shim at ${path}.\n`);
    return EXIT.clean;
  }
  if (theirs) throw new Error(`${path} is already there and isn't the shim; nothing was written`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, shimScript(io.command), { mode: 0o755 });
  io.out(
    `second-read: wrote ${path}.\n` +
      `Put its folder ahead of the real gh on PATH, for example in your shell's startup file:\n\n` +
      `  export PATH=${JSON.stringify(dir)}:"$PATH"\n`,
  );
  return EXIT.clean;
}

// What the shim runs: `second-read gh-shim <the shim's own path> <gh's arguments>`. A posting command is
// checked first; every command then runs the real gh with the same arguments and input.
async function runShim(io: Io, args: string[]): Promise<number> {
  const [shimPath, ...ghArgs] = args;
  if (shimPath === undefined) {
    throw new UsageError(`gh-shim is run by the gh shim that "second-read shim install" writes`);
  }
  const post = parseGh(ghArgs);
  // Only a command that posts reads the config, so a mistake in it stops nothing else.
  const guard = post ? guardOutput(io) : { file: undefined, terms: [] };
  return guarded(guard, () => checkShim(guardIo(io, guard), guard, shimPath, ghArgs, post));
}

async function checkShim(
  io: Io,
  guard: GuardOutput,
  shimPath: string,
  ghArgs: string[],
  post: ReturnType<typeof parseGh>,
): Promise<number> {
  let input: Buffer | undefined;
  if (post) {
    const { identity, rules } = loadRules(io, io.cwd, guard.file, namesFor(io, post.to));
    if (post.bodyFiles.includes("-") && !(post.stdinIfPiped && io.stdinIsTTY)) input = await io.readStdin();
    const stdin = input?.toString("utf8") ?? "";
    const texts = postTexts(post, (file) => (file === "-" ? stdin : readFileSync(resolve(io.cwd, file), "utf8")));
    const sections = [
      ...postNames(post, (pattern) => globNames(pattern, io.cwd)).map(([where, name]) => ({
        where,
        text: name,
        findings: checkName(name, identity, rules),
      })),
      ...texts.map(([where, text]) => ({ where, text, findings: check(text, { identity, rules, kind: post.kind }) })),
    ].filter((s) => s.findings.length > 0);
    if (sections.length > 0) {
      io.err(guardReport(sections, FIX_TEXT, guard));
      return EXIT.findings;
    }
  }
  const gh = findRealGh(io.env.PATH ?? "", io.cwd, io.platform, [dirname(resolve(io.cwd, shimPath))]);
  if (gh === undefined) {
    io.err(`second-read: can't find the real gh on PATH, after the shim's own folder\n`);
    return 127;
  }
  const result = spawnSync(gh, ghArgs, {
    cwd: io.cwd,
    env: io.env,
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw new Error(`can't run ${gh}: ${result.error.message}`);
  return exitStatus(result);
}

// What the Claude Code plugin's PreToolUse hook runs, with the tool call as JSON on stdin. A post with findings, or
// one that can't be checked, is denied, and the reason goes to Claude. A post the word check passes then goes to
// the model check, unless the user turned it off. Otherwise it prints nothing and the call
// goes on as it would have: allowing it would skip the user's own permission prompt.
//
// The reason goes into the session, so it never holds one of the user's private terms: not in a finding, a file's
// name, a quoted command or the model check's answer. The config is read only for a call that posts something, and for
// an MCP tool's, to tell whether it lists the tool.
async function runClaudeHook(io: Io): Promise<number> {
  const failed = (e: unknown) =>
    `second-read: the check failed, so this call was stopped: ${e instanceof Error ? e.message : String(e)}\n` +
    `This isn't a finding about the post's text: fix what the error names, or try again in a moment.\n`;
  let reason: string | undefined;
  const userFile = claudeUserFile(io);
  try {
    reason = claudeRefusal(io, JSON.parse((await io.readStdin()).toString("utf8")), userFile);
  } catch (e) {
    reason = failed(e);
  }
  if (reason !== undefined) {
    try {
      if (userFile instanceof Error) throw userFile;
      reason = maskTerms(reason, loadUserConfig(userFile?.path ?? defaultUserFile(io)).terms);
    } catch (e) {
      // Without the terms the reason can't be masked, so it's replaced by why they couldn't be read.
      reason = failed(e);
    }
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason };
    io.out(`${JSON.stringify({ hookSpecificOutput: decision })}\n`);
  }
  return EXIT.clean;
}

// Your config file, unless the plugin's config_dir option names one.
function defaultUserFile(io: Io): string {
  const folder = ownConfigDir(io);
  const path = join(folder.dir, USER_FILE);
  // A missing file is the same as no terms, so a folder that has none, such as / or /var/empty, would switch
  // the term check off wherever the variable that chose it is set, a repository's own settings included. Only the
  // account's own default folder may go without one; a folder that's meant to be empty holds a config.toml with no
  // terms in it.
  if (!folder.own && !existsSync(path)) {
    throw new Error(
      `${folderName(folder)}, which has no ${USER_FILE}, so the check can't tell whether you have private terms. ` +
        `If it's meant to have none, write one with no terms: ${folder.variable}=${shellQuote(folder.value)} ` +
        `second-read init`,
    );
  }
  return path;
}

// Your config folder. A repository's own settings can set every variable that chooses it, so one in any git
// repository is refused, wherever the check runs from: a config there says whatever that repository wants. The
// account's own default folder is the exception, since no repository's settings can choose it.
function ownConfigDir(io: Io): ConfigFolder & { own: boolean } {
  const folder = configFolder(io.env, io.platform, io.home());
  const own = isAccountConfigDir(folder.dir, io.platform, io.accountHome());
  const top = own ? undefined : insideRepository(folder.dir);
  if (top !== undefined) {
    throw new Error(
      `${folderName(folder)}, inside the repository at ${top}. A repository's own settings can set ` +
        `${folder.variable}, so it can't name a folder in a repository; point it outside every repository, or unset it`,
    );
  }
  return { ...folder, own };
}

function folderName({ dir, variable, value }: ConfigFolder): string {
  if (variable === CONFIG_DIR_VARIABLE) return `${variable} is ${dir}`;
  return `${variable} is ${value}, so your config folder is ${dir}`;
}

function shellQuote(text: string): string {
  return /^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

// The config file the plugin's config_dir option names, if it's set. An option that can't be read is kept as the
// error, so it stops only the calls that post, and an MCP tool's, which the file it names may list.
function claudeUserFile(io: Io): ChosenFile | Error | undefined {
  try {
    const dir = pluginConfigDir(io.env, io.home());
    if (dir === undefined) return undefined;
    const setting = "second-read's config_dir option";
    return { path: join(dir, USER_FILE), setting, clear: "clear the option in /config or /plugin" };
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

function claudeRefusal(io: Io, call: unknown, userFile: ChosenFile | Error | undefined): string | undefined {
  if (call === null || typeof call !== "object") throw new Error("the hook was given no tool call");
  const { tool_name: tool, tool_input: input, cwd: callCwd } = call as Record<string, unknown>;
  const cwd = typeof callCwd === "string" ? callCwd : io.cwd;
  let posts: Post[] = [];
  if (tool === "Bash") {
    const command = (input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string") throw new Error("the Bash call has no command");
    posts = bashPosts(command, cwd, io.env.HOME || io.env.USERPROFILE || cwd);
  } else if (typeof tool === "string" && tool.startsWith("mcp__")) {
    if (isGithubTool(tool)) posts = mcpPosts(tool, input, cwd);
    if (posts.length === 0) {
      const skipKeys = listedSkipKeys(io, tool, cwd, userFile);
      if (skipKeys !== undefined) posts = listedPosts(tool, input, cwd, skipKeys);
    }
  }
  if (posts.length === 0) return undefined;
  if (userFile instanceof Error) throw userFile;
  // A commit or tag message in a repository that never sends anything off the machine is checked by pre-push when
  // it's pushed somewhere that does, so the word check and the model check both leave it for then.
  const local = new Map<string, boolean>();
  posts = posts.filter((post) => {
    if (!post.message) return true;
    if (!local.has(post.cwd)) {
      local.set(post.cwd, !loadRules(io, post.cwd, userFile).checkLocalCommits && localOnlyRepository(io, post.cwd));
    }
    return !local.get(post.cwd);
  });
  if (posts.length === 0) return undefined;
  const script = posts.find((p) => p.unreadScript !== undefined)?.unreadScript;
  if (script !== undefined) {
    return (
      `second-read: the script in \`${script}\` has a part the shell fills in only when it runs, which the script ` +
      `then runs as its own text, so it can't tell which commands run or what they post.\nNothing was posted; ` +
      `single-quote the script so the outer shell leaves it alone, or run its commands directly, and try again.\n`
    );
  }
  const reads = posts.find((p) => p.unreadInput !== undefined)?.unreadInput;
  if (reads !== undefined) {
    return (
      `second-read: \`${reads}\` reads its script from input second-read can't read, so it can't tell which ` +
      `commands run or what they post.\nNothing was posted; pass the script with -c, or run its commands directly, ` +
      `and try again.\n`
    );
  }
  const shell = posts.find((p) => p.unreadShell !== undefined)?.unreadShell;
  if (shell !== undefined) {
    return (
      `second-read: it can't find the script \`${shell}\` runs, so it can't tell which commands run or what they ` +
      `post.\nNothing was posted; give the script to bash, sh, zsh, dash or ksh with -c and options written out, ` +
      `write a script file's path out or cd to its folder first, or run its commands directly, and try again.\n`
    );
  }
  const syntax = posts.find((p) => p.unreadSyntax !== undefined)?.unreadSyntax;
  if (syntax !== undefined) {
    return (
      `second-read: it can't read the shell syntax at \`${syntax}\`, so it can't tell which commands run or what ` +
      `they post.\nNothing was posted; write the commands out another way, and try again.\n`
    );
  }
  const runner = posts.find((p) => p.unreadRunner !== undefined)?.unreadRunner;
  if (runner !== undefined) {
    return (
      `second-read: it doesn't read what \`${runner}\` runs, and its words name git, gh or a shell, or hold ` +
      `a script it can't read, so it can't tell which command runs or what it posts.\nNothing ` +
      `was posted; run the command by itself, without ${runner}, and try again.\n`
    );
  }
  const named = posts.find((p) => p.unreadName !== undefined)?.unreadName;
  if (named !== undefined) {
    return (
      `second-read: the command name \`${named}\` is filled in by the shell only when it runs, so it can't tell ` +
      `which command runs or what it posts.\nNothing was posted; write the command's name out, and try again.\n`
    );
  }
  const filled = posts.find((p) => p.unreadWord !== undefined);
  if (filled !== undefined) {
    const { unreadWord: word, quotable } = filled;
    const fix = quotable ? "put it in double quotes, or write out" : "write out";
    return (
      `second-read: the word \`${word}\` is filled in by the shell only when it runs, so it ` +
      `can't tell what the command does or posts.\nNothing was posted; ${fix} what the word stands for, and try ` +
      `again.\n`
    );
  }
  const option = posts.find((p) => p.unreadOption !== undefined)?.unreadOption;
  if (option !== undefined) {
    return (
      `second-read: \`${option}\` isn't the full name of an option second-read knows here, or short for only one, so it ` +
      `can't tell what the command posts.\nNothing was posted; write the option out in full, and try again.\n`
    );
  }
  const wrapped = posts.find((p) => p.unreadWrapper !== undefined)?.unreadWrapper;
  if (wrapped !== undefined) {
    const form = `\`${wrapped.wrapper} ${wrapped.option}\``;
    const fix =
      wrapped.option === "-S"
        ? `write the command out in full without -S`
        : `run the command without ${wrapped.wrapper}, cd to the folder first in place of an option that changes ` +
          `folder, or give the option's value as --name=value`;
    return (
      `second-read: ${form} isn't an option second-read can read past, so it can't tell which command runs or ` +
      `what it posts.\nNothing was posted; ${fix}, and try again.\n`
    );
  }
  const unread = posts.filter((p) => p.text.includes(UNKNOWN));
  if (unread.length > 0) {
    const rows = unread.map((p) => `  ${p.where}: ${firstUnknown(p.text)}\n`);
    return (
      `second-read: can't check what this command posts, since part of it isn't known before it runs.\n` +
      rows.join("") +
      `Nothing was posted; write the text out in the command, or in a regular file passed by its path, ` +
      `and try again.\n`
    );
  }
  const rules = new Map<string, ReturnType<typeof loadRules>>();
  const sections = posts
    .map((post) => {
      const folder = post.unsure ? null : post.cwd;
      const key = JSON.stringify([folder, post.to]);
      if (!rules.has(key)) rules.set(key, loadRules(io, folder, userFile, namesFor(io, post.to, post.cwd)));
      const { identity, rules: merged, exemptFiles } = rules.get(key)!;
      const exempt = post.file !== undefined && exemptMatcher(exemptFiles)(post.file);
      const options = { identity, rules: merged, kind: post.kind };
      const { where, text } = post;
      if (post.name) return { where, text, findings: checkName(text, identity, merged) };
      return { where, text, findings: exempt ? checkTerms(text, options) : check(text, options) };
    })
    .filter((s) => s.findings.length > 0);
  // Every post has the same user config, whichever repository it goes to. A value is masked before it's quoted:
  // quoting escapes a newline or a backslash, which would keep a term in it from being found afterwards.
  const terms = [...rules.values()][0]?.terms ?? [];
  const quote = (text: string) => JSON.stringify(maskTerms(text, terms));
  if (sections.length > 0) return report(sections, FIX_TEXT, { hideTerms: terms, quote });
  // A file's contents are code, which the word check covers. Everything else is prose the model reads, with only
  // what's posted: a body file's path stays on the machine, so the model never sees it.
  const prose = posts.filter((p) => p.file === undefined).map(({ where, label, text }) => ({ where: label ?? where, text }));
  const { on, model } = modelCheck(io.env);
  if (!on || prose.length === 0 || io.env[JUDGING]) return undefined;
  const { transcript_path: transcriptPath, prompt_id: promptId } = call as Record<string, unknown>;
  return judgeRefusal(prose, transcriptPath, {
    env: io.env,
    model,
    quote,
    ...(typeof promptId === "string" ? { promptId } : {}),
  });
}

// The argument keys to leave out for an MCP tool the user's config or the repository's lists, or undefined for one
// neither does. A config that can't be read throws, which denies the call: it may list the tool. Where the user's own
// blocks list a tool, a key is left out only when each that does names it, and the repository's have no say.
function listedSkipKeys(io: Io, tool: string, cwd: string, userFile: ChosenFile | Error | undefined): string[] | undefined {
  if (userFile instanceof Error) throw userFile;
  const listing = (path: string, own: boolean) => loadMcpEntries(path, own).filter((e) => matchesTool(e.match, tool));
  const [first, ...others] = listing(userFilePath(io, userFile), true);
  if (first !== undefined) return first.skipKeys.filter((key) => others.every((e) => e.skipKeys.includes(key)));
  const repoPath = findRepoConfig(cwd);
  return repoPath !== undefined && listing(repoPath, false).length > 0 ? [] : undefined;
}

function runInit(io: Io): number {
  const { dir } = ownConfigDir(io);
  const path = join(dir, USER_FILE);
  if (existsSync(path)) {
    io.out(`second-read: ${path} already exists; it was left as it is.\n`);
    return EXIT.clean;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, USER_FILE_TEMPLATE, { mode: 0o600, flag: "wx" });
  io.out(
    `second-read: wrote ${path}.\n` +
      `Add a private term by putting it in the terms list, one per line:\n\n` +
      `  terms = [\n    "example-private-project",\n  ]\n`,
  );
  return EXIT.clean;
}
