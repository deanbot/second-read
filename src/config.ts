import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isBlanketEmail, isBlanketPath, matchesStars, type Rules } from "./checks.ts";
import { readRegular } from "./files.ts";
import { fold, termPattern } from "./normalize.ts";
import { parseToml, type TomlDocument } from "./toml.ts";

export const USER_FILE = "config.toml";
export const REPO_FILE = ".second-read.toml";

export class ConfigError extends Error {}

export interface UserConfig {
  terms: string[];
  allowedWords: string[];
  allowedEmails: string[];
  allowedPaths: string[];
  allowedNames: string[];
  // Switches off the check for a detail of the author's machine.
  allowMachineDetails: boolean;
  // Check commit and tag messages when they're made even in a repository whose remotes never leave the machine.
  checkLocalCommits: boolean;
  scopes: Scope[];
}

// A [[term_exceptions]] or [[scoped_allow]] block: what's fine to post to the repositories its remotes name.
export interface Scope {
  // Globs over "host/owner/repo" names.
  remotes: string[];
  // As the user's terms list has them.
  terms: string[];
  emails: string[];
  paths: string[];
}

export type Allowlists = Pick<UserConfig, "allowedWords" | "allowedEmails" | "allowedPaths">;

export interface RepoConfig extends Allowlists {
  // Globs of the files whose added lines pre-push checks for private terms only.
  exemptFiles: string[];
}

const ALLOW_KEYS = { allowed_words: "allowedWords", allowed_emails: "allowedEmails", allowed_paths: "allowedPaths" };

export const CONFIG_DIR_VARIABLE = "SECOND_READ_CONFIG_DIR";

export interface ConfigFolder {
  dir: string;
  // The variable that chose the folder, and its value with ~ expanded, for a message that names them.
  variable: string;
  value: string;
}

// The config folder: SECOND_READ_CONFIG_DIR, or the platform's, from APPDATA or XDG_CONFIG_HOME, or else the home
// folder. SECOND_READ_CONFIG_DIR is how tests keep away from the real one, and how an agent session keeps its own
// output free of the user's terms. A repository's own settings can set any of these, so each gets the same rules.
// Settings files hand variables over as written, with no shell, so a leading ~ is expanded here; a relative path is
// refused, since it would be read from wherever the check runs, usually inside the repository being checked.
export function configFolder(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): ConfigFolder {
  const set = env[CONFIG_DIR_VARIABLE];
  if (set) {
    const dir = absoluteDir(set, home, CONFIG_DIR_VARIABLE);
    return { dir, variable: CONFIG_DIR_VARIABLE, value: dir };
  }
  const base = platform === "win32" ? "APPDATA" : "XDG_CONFIG_HOME";
  const baseValue = env[base];
  if (baseValue) {
    const value = absoluteDir(baseValue, home, base);
    return { dir: join(value, "second-read"), variable: base, value };
  }
  const variable = platform === "win32" ? "USERPROFILE" : "HOME";
  if (!isAbsolute(home)) throw new ConfigError(`${variable} is ${JSON.stringify(home)}, which isn't an absolute path`);
  return { dir: defaultConfigDir(platform, home), variable, value: home };
}

function defaultConfigDir(platform: NodeJS.Platform, home: string): string {
  return platform === "win32" ? join(home, "AppData", "Roaming", "second-read") : join(home, ".config", "second-read");
}

// Whether `dir` is the account's own default config folder, built from the home folder the OS account names rather
// than HOME, so no repository's settings can choose it. With no account home known, no folder is.
export function isAccountConfigDir(dir: string, platform: NodeJS.Platform, accountHome: string | undefined): boolean {
  if (accountHome === undefined || !isAbsolute(accountHome)) return false;
  return realPath(dir) === realPath(defaultConfigDir(platform, accountHome));
}

function absoluteDir(value: string, home: string, name: string): string {
  const tilde = /^~(?=[/\\]|$)/.test(value);
  const dir = tilde ? home + value.slice(1) : value;
  if (!isAbsolute(dir) || (tilde && !isAbsolute(home))) {
    throw new ConfigError(`${name} is ${JSON.stringify(value)}, which isn't an absolute path`);
  }
  return dir;
}

// The top of the git repository `dir` is in, any repository, wherever the check runs from: its work tree, `.git`
// included. The folder is read through symlinks, so a link into a repository counts as inside it. A repository's own
// settings can set the variables that choose the config folder, and a folder in a repository would hold whatever
// config it likes, such as one with no terms.
export function insideRepository(dir: string): string | undefined {
  for (let path = realPath(dir); ; path = dirname(path)) {
    if (existsSync(join(path, ".git"))) return path;
    if (dirname(path) === path) return undefined;
  }
}

// The path with every symlink in it resolved, as far as it exists: a folder that isn't there yet keeps its name
// under its nearest parent that is.
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

// The Claude Code plugin's own config folder, from its config_dir option, which Claude Code gives only to the
// plugin's hooks. It lets the hooks read the user's terms in a session whose own commands read an empty
// SECOND_READ_CONFIG_DIR. Unset or blank, the hooks find the config as everything else does.
export const PLUGIN_CONFIG_DIR = "CLAUDE_PLUGIN_OPTION_CONFIG_DIR";

export function pluginConfigDir(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const value = env[PLUGIN_CONFIG_DIR]?.trim();
  return value ? absoluteDir(value, home, "second-read's config_dir option") : undefined;
}

// The git hooks' and the gh shim's own config folder, which `second-read check` and the plugin never read. It lets
// the guards check against the user's terms in a session whose commands read an empty SECOND_READ_CONFIG_DIR.
// Unset, the guards find the config as everything else does. Set but blank refuses: a repository's settings can set
// a variable but not unset it, so a blank one there would otherwise turn off the value in the user's own settings.
export const GUARD_CONFIG_DIR = "SECOND_READ_GUARD_CONFIG_DIR";

export function guardConfigDir(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const value = env[GUARD_CONFIG_DIR]?.trim();
  if (value === "") throw new ConfigError(`${GUARD_CONFIG_DIR} is set but blank. Unset it, or name a folder`);
  return value === undefined ? undefined : absoluteDir(value, home, GUARD_CONFIG_DIR);
}

// A missing user file means no private terms yet, not a failure: the other checks still run.
export function loadUserConfig(path: string): UserConfig {
  if (!existsSync(path)) {
    return {
      terms: [],
      allowedWords: [],
      allowedEmails: [],
      allowedPaths: [],
      allowedNames: [],
      allowMachineDetails: false,
      checkLocalCommits: false,
      scopes: [],
    };
  }
  const values = parseFile(path);
  const own = ["terms", "allowed_names", "allow_machine_details", "check_local_commits"];
  const lists = allowLists(values, path, [...own, ...BLOCK_KEYS]);
  mcpEntries(values, path, true);
  const terms = stringList(values, "terms", path);
  return {
    terms,
    ...lists,
    allowedNames: stringList(values, "allowed_names", path),
    allowMachineDetails: flag(values, "allow_machine_details", path),
    checkLocalCommits: flag(values, "check_local_commits", path),
    scopes: [...termExceptions(values, path, terms), ...scopedAllow(values, path)],
  };
}

const SCOPE_KEYS = ["term_exceptions", "scoped_allow"];
const MCP_KEY = "mcp_tools";
const BLOCK_KEYS = [...SCOPE_KEYS, MCP_KEY];

// An exception takes the whole term off, however it's written, so `term` may be any spelling that matches what the
// listed one does.
function termExceptions(values: TomlDocument, path: string, terms: string[]): Scope[] {
  return scopeBlocks(values, "term_exceptions", ["term"], path).map(({ at, block, remotes }) => {
    const pattern = typeof block.term === "string" ? termPattern(block.term)?.source : undefined;
    const listed = pattern === undefined ? [] : terms.filter((term) => termPattern(term)?.source === pattern);
    if (listed.length === 0) throw new ConfigError(`${at}: "term" has to be one of your own terms, as the list has it`);
    return { remotes, terms: listed, emails: [], paths: [] };
  });
}

function scopedAllow(values: TomlDocument, path: string): Scope[] {
  return scopeBlocks(values, "scoped_allow", ["emails", "paths"], path).map(({ at, block, remotes }) => {
    const emails = stringList(block, "emails", at);
    const paths = stringList(block, "paths", at);
    if (emails.length + paths.length === 0) throw new ConfigError(`${at} has no "emails" or "paths" to allow`);
    if (paths.some(isBlanketPath)) {
      throw new ConfigError(`${at}: one of its paths takes in the whole home folder or a temp folder`);
    }
    return { remotes, terms: [], emails, paths };
  });
}

// Every [[key]] block. An error names the block by its number, never by what's in it, which can be a private term.
function readBlocks(values: TomlDocument, key: string, keys: string[], path: string) {
  const value = values[key] ?? [];
  if (!Array.isArray(value) || value.some((v) => typeof v === "string")) {
    throw new ConfigError(`${path}: write "${key}" as [[${key}]] blocks`);
  }
  return (value as TomlDocument[]).map((block, i) => {
    const at = `${path}: [[${key}]] block ${i + 1}`;
    if (Object.keys(block).some((k) => !keys.includes(k))) {
      const names = keys.map((k) => `"${k}"`).join(", ");
      throw new ConfigError(`${at} has a key other than ${names}; the file's own keys go above its first block`);
    }
    return { at, block };
  });
}

function scopeBlocks(values: TomlDocument, key: string, keys: string[], path: string) {
  return readBlocks(values, key, [...keys, "remotes"], path).map(({ at, block }) => {
    const remotes = stringList(block, "remotes", at);
    if (remotes.length === 0) throw new ConfigError(`${at} has no "remotes", which name the repositories it's for`);
    remotes.forEach((glob, n) => {
      const problem = remoteGlobProblem(glob);
      if (problem !== undefined) throw new ConfigError(`${at}: remote ${n + 1} ${problem}`);
    });
    return { at, block, remotes };
  });
}

// What's wrong with a glob over "host/owner/repo" names, if anything. Its host is one part, so "**" can't stand for a
// host and make the next part, which looks like an owner, the host.
function remoteGlobProblem(glob: string): string | undefined {
  const [host = "", ...path] = globSegments(glob);
  const shaped =
    /^[\w.*?-]+(?::\d+)?$/.test(host) && host !== "**" &&
    path.every((part) => /^[\w.~*?-]+$/.test(part)) &&
    (path.length >= 2 || path.includes("**")) &&
    !/\.git$/i.test(path.at(-1) ?? "");
  if (!shaped) return `isn't written as host/owner/repo, with no scheme, user or ".git", as in "*/example-org/*"`;
  if (!path.some((part) => /[a-z\d]/i.test(part))) return "names no owner or repository, only wildcards";
  return undefined;
}

// An [[mcp_tools]] block: tools from MCP servers the Claude Code plugin checks, besides the GitHub ones.
export interface McpEntry {
  // A glob over "server/tool" names.
  match: string;
  // Argument keys left out of the check. Only the user's own file can name any.
  skipKeys: string[];
}

function mcpEntries(values: TomlDocument, path: string, own: boolean): McpEntry[] {
  return readBlocks(values, MCP_KEY, ["match", "skip_keys"], path).map(({ at, block }) => {
    if (!own && Object.hasOwn(block, "skip_keys")) {
      throw new ConfigError(`${at}: skip_keys belongs in your own config file, since it leaves out part of the check`);
    }
    if (typeof block.match !== "string") throw new ConfigError(`${at} needs a "match" string, as in "tracker/*_write"`);
    const problem = toolGlobProblem(block.match);
    if (problem !== undefined) throw new ConfigError(`${at}: "match" ${problem}`);
    return { match: block.match, skipKeys: stringList(block, "skip_keys", at) };
  });
}

// What's wrong with a glob over "server/tool" names, if anything. One that could never match is an error too, since
// the tool it was meant for would go unchecked without a word.
function toolGlobProblem(glob: string): string | undefined {
  if (!/^[\w*-]+\/[\w*-]+$/.test(glob) || glob.includes("**")) {
    return (
      `isn't written as server/tool, as in "tracker/*_write": letters, digits, "_" and "-", as in the tool's ` +
      `mcp__server__tool name, with "*" for any run of them`
    );
  }
  if (/^mcp__/i.test(glob)) return `starts with "mcp__", which isn't part of the server's name; leave it out`;
  return /[a-z\d]/i.test(glob) ? undefined : "names no server or tool, only wildcards";
}

// The [[mcp_tools]] blocks of the user's file or a repository's. The rest of the file isn't validated, so a mistake
// elsewhere in it doesn't stop the calls of a tool no block lists.
export function loadMcpEntries(path: string, own: boolean): McpEntry[] {
  return existsSync(path) ? mcpEntries(parseFile(path), path, own) : [];
}

// Whether a glob takes in a tool, by its mcp__<server>__<tool> name, in any case. A server's or a tool's own name may
// hold "__", so the name is read every way it can be split.
export function matchesTool(glob: string, name: string): boolean {
  const [server, tool] = glob.toLowerCase().split("/") as [string, string];
  const full = name.toLowerCase();
  const start = "mcp__".length;
  if (!full.startsWith("mcp__")) return false;
  for (let i = full.indexOf("__", start); i >= 0; i = full.indexOf("__", i + 1)) {
    if (matchesStars(server, full.slice(start, i)) && matchesStars(tool, full.slice(i + 2))) return true;
  }
  return false;
}

// A repository's file holds only an allowlist, and more MCP tools to check. It's checked in, so a private term in it
// would be posted.
export function loadRepoConfig(path: string, terms: string[]): RepoConfig {
  const source = readText(path);
  const values = parseText(source, path);
  if (Object.hasOwn(values, "terms")) {
    throw new ConfigError(`${path}: private terms belong in your own config file, never in a repository`);
  }
  for (const key of SCOPE_KEYS) {
    if (Object.hasOwn(values, key)) {
      throw new ConfigError(`${path}: ${key} belongs in your own config file, never in a repository`);
    }
  }
  if (Object.hasOwn(values, "allowed_names")) {
    throw new ConfigError(
      `${path}: allowed_names belongs in your own config file, since naming your account or machine in a ` +
        `repository posts it`,
    );
  }
  if (Object.hasOwn(values, "allow_machine_details")) {
    throw new ConfigError(
      `${path}: allow_machine_details belongs in your own config file, since it switches off a whole check`,
    );
  }
  const folded = fold(source).text;
  for (const term of terms) {
    const match = termPattern(term)?.exec(folded);
    if (match) {
      const line = folded.slice(0, match.index).split("\n").length;
      throw new ConfigError(`${path}: line ${line} names one of your private terms; take it out of the repository`);
    }
  }
  // Anyone who can change the repository can change this file, so it can't switch a whole check off.
  // The user's own file can, since it never leaves the machine.
  const lists = allowLists(values, path, ["exempt_files", MCP_KEY]);
  mcpEntries(values, path, false);
  for (const entry of lists.allowedPaths) {
    if (isBlanketPath(entry)) {
      throw new ConfigError(
        `${path}: allowed_paths entry ${JSON.stringify(entry)} takes in the whole home folder or a temp folder; ` +
          `a repository can allow only narrower paths`,
      );
    }
  }
  for (const entry of lists.allowedEmails) {
    if (isBlanketEmail(entry)) {
      throw new ConfigError(
        `${path}: allowed_emails entry ${JSON.stringify(entry)} has no fixed domain; ` +
          `a repository has to name one, as in "*@example.com"`,
      );
    }
  }
  const exemptFiles = stringList(values, "exempt_files", path);
  for (const entry of exemptFiles) {
    if (isBlanketGlob(entry)) {
      throw new ConfigError(
        `${path}: exempt_files entry ${JSON.stringify(entry)} is made only of wildcards, so it takes in nearly ` +
          `every file; a repository can exempt only narrower globs, as in "src/**/*.test.ts"`,
      );
    }
  }
  return { ...lists, exemptFiles };
}

// A glob over paths from the top of the repository. "*" and "?" stay within one folder, "**" takes in any number of
// folders, and a glob ending in "/" takes in everything under that folder. Case counts, as it does in git.
export function exemptMatcher(globs: string[]): (file: string) => boolean {
  if (globs.length === 0) return () => false;
  const compiled = globs.map(globSteps);
  return (file) => {
    const path = [...file];
    return compiled.some((steps) => matchesSteps(steps, path));
  };
}

// A glob as steps, each a character to match as it is or a wildcard: "*", "?", "**/" for any number of folders, or
// "**" for the rest of the path. "**" is one only as a whole segment; elsewhere it's "*" twice.
function globSteps(glob: string): string[] {
  const segments = globSegments(glob);
  const steps = segments.flatMap((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === "**") return [last ? "**" : "**/"];
    return last ? [...segment] : [...segment, "/"];
  });
  // "*" or "**/" twice in a row takes in what one does.
  return steps.filter((step, i) => step !== steps[i - 1] || (step !== "*" && step !== "**/"));
}

// Whether the steps take in the whole path, given as its characters. `ends` holds every place in the path the steps so
// far can end, in order and each once, so a step reads the path through at most once.
function matchesSteps(steps: string[], path: string[]): boolean {
  let ends = [0];
  for (const step of steps) {
    const next: number[] = [];
    if (step === "**/") {
      const before = new Set(ends);
      for (let i = ends[0]!; i <= path.length; i++) if (before.has(i) || path[i - 1] === "/") next.push(i);
    } else if (step === "*" || step === "**") {
      // The rest of a path stops at a line break, which "*" takes in.
      const stop = step === "*" ? /\// : /[\n\r\u2028\u2029]/;
      let read = -1;
      for (const end of ends) {
        // An earlier end's run already went past this one.
        if (end <= read) continue;
        for (read = end; read < path.length && !stop.test(path[read]!); read++) next.push(read);
        next.push(read);
      }
    } else {
      for (const end of ends) {
        if (end < path.length && (step === "?" ? path[end] !== "/" : path[end] === step)) next.push(end + 1);
      }
    }
    if (next.length === 0) return false;
    ends = next;
  }
  return ends.at(-1) === path.length;
}

// A glob made only of wildcards and dots, such as "**", "**/?*" or "**/*.*", which leaves pre-push next to no added
// lines to check. A folder of only "?" takes in names of that length, and one that starts with a dot only dotfiles,
// so those are narrower.
export function isBlanketGlob(glob: string): boolean {
  return globSegments(glob).every((segment) => /^[*?][*?.]*$/.test(segment) && segment.includes("*"));
}

function globSegments(glob: string): string[] {
  const trimmed = glob.replace(/^(?:\.?\/)+/, "");
  return (trimmed === "" || trimmed.endsWith("/") ? trimmed + "**" : trimmed).split("/");
}

// The nearest .second-read.toml at or above `cwd`, up to the top of the git repository. Outside a repository
// there is none, so a stray file in a parent folder is never picked up.
export function findRepoConfig(cwd: string): string | undefined {
  const found: string[] = [];
  let dir = cwd;
  for (;;) {
    const candidate = join(dir, REPO_FILE);
    if (existsSync(candidate)) found.push(candidate);
    if (existsSync(join(dir, ".git"))) return found[0];
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// `to` names every repository the text may reach, undefined for one that can't be told. A scope applies only when
// there's at least one and its remotes take in each.
export function mergeRules(user: UserConfig, repo: Allowlists | undefined, to: (string | undefined)[] = []): Rules {
  const scopes = user.scopes.filter(({ remotes }) => {
    const matches = exemptMatcher(remotes.map((glob) => glob.toLowerCase()));
    return to.length > 0 && to.every((name) => name !== undefined && matches(name));
  });
  const exempt = new Set(scopes.flatMap((s) => s.terms));
  const userAllowedEmails = [...user.allowedEmails, ...scopes.flatMap((s) => s.emails)];
  return {
    terms: user.terms.filter((term) => !exempt.has(term)),
    allowedWords: [...user.allowedWords, ...(repo?.allowedWords ?? [])],
    allowedEmails: [...userAllowedEmails, ...(repo?.allowedEmails ?? [])],
    allowedPaths: [...user.allowedPaths, ...scopes.flatMap((s) => s.paths), ...(repo?.allowedPaths ?? [])],
    allowedNames: user.allowedNames,
    userAllowedEmails,
    allowMachineDetails: user.allowMachineDetails,
  };
}

export const USER_FILE_TEMPLATE = `# second-read: your private terms and allowlists.
# This file stays on this machine. Never check it in, and never copy its terms into a repository.

# Private terms: project, folder, character or client names that must never be posted.
# Each is matched in any case, at word boundaries, with its words joined by spaces, hyphens or nothing:
# "Example Project" also catches "example-project" and "ExampleProject".
terms = [
]

# Money and account words that are fine to post everywhere, as a report names them (such as "billing").
allowed_words = []

# Your account or machine name, when it's an ordinary word that's fine to post, so it isn't flagged anywhere.
# Common default machine names, such as "MacBook-Pro", are never flagged. Paths with your account name still are.
allowed_names = []

# Email addresses that are fine to post. "*" matches any run of characters, as in "*@example.com".
# Your own address, git's user.email, is allowed only when it's written out here in full.
allowed_emails = []

# Paths that are fine to post, such as "~/.config/some-tool".
allowed_paths = []

# Set this to let through details of your machine: its core count, model year, OS version and free disk space.
allow_machine_details = false

# A commit or tag message is checked when it's made only in a repository with a remote that leaves this machine;
# pre-push checks the rest when they're pushed somewhere that does. Set this to check them all when they're made.
check_local_commits = false

# Blocks for named repositories only. Keep them last: a key below a block belongs to it. Each remote is a
# "host/owner/repo" glob, and an entry applies only where every remote the text can reach matches.
# An [[mcp_tools]] block names tools from MCP servers for the Claude Code plugin to check, besides the GitHub ones, by
# a "server/tool" glob. skip_keys names the arguments to leave out.
# [[term_exceptions]]
# term = "example-private-project"
# remotes = ["*/example-org/example-private-project"]
#
# [[scoped_allow]]
# remotes = ["*/example-org/*"]
# emails = ["first.last@example.com"]
# paths = ["~/.config/example-tool"]
#
# [[mcp_tools]]
# match = "tracker/*_write"
# skip_keys = ["project", "id"]
`;

function allowLists(values: TomlDocument, path: string, extra: string[]): Allowlists {
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(ALLOW_KEYS, key) && !extra.includes(key)) {
      throw new ConfigError(`${path}: unknown key "${key}"`);
    }
  }
  return {
    allowedWords: stringList(values, "allowed_words", path),
    allowedEmails: stringList(values, "allowed_emails", path),
    allowedPaths: stringList(values, "allowed_paths", path),
  };
}

function flag(values: TomlDocument, key: string, path: string): boolean {
  const value = values[key];
  if (value !== undefined && typeof value !== "boolean") throw new ConfigError(`${path}: "${key}" must be true or false`);
  return value === true;
}

function stringList(values: TomlDocument, key: string, path: string): string[] {
  const value = values[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${path}: "${key}" must be an array of strings`);
  // Only BLOCK_KEYS can hold blocks, and no list is under one.
  return value as string[];
}

function parseFile(path: string): TomlDocument {
  return parseText(readText(path), path);
}

function parseText(source: string, path: string): TomlDocument {
  try {
    return parseToml(source, BLOCK_KEYS);
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
}

function readText(path: string): string {
  try {
    return readRegular(path);
  } catch (e) {
    throw new ConfigError(`can't read ${path}: ${(e as Error).message}`);
  }
}
