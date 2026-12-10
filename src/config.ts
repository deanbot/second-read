import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isBlanketEmail, isBlanketPath, type Rules } from "./checks.ts";
import { escapeRegExp, fold, termPattern } from "./normalize.ts";
import { parseToml, type TomlValue } from "./toml.ts";

export const USER_FILE = "config.toml";
export const REPO_FILE = ".second-read.toml";

export class ConfigError extends Error {}

export interface UserConfig {
  terms: string[];
  allowedWords: string[];
  allowedEmails: string[];
  allowedPaths: string[];
  allowedNames: string[];
  // Check commit and tag messages when they're made even in a repository whose remotes never leave the machine.
  checkLocalCommits: boolean;
}

export type Allowlists = Omit<UserConfig, "terms" | "allowedNames" | "checkLocalCommits">;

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
    return { terms: [], allowedWords: [], allowedEmails: [], allowedPaths: [], allowedNames: [], checkLocalCommits: false };
  }
  const values = parseFile(path);
  const checkLocal = values.check_local_commits;
  if (checkLocal !== undefined && typeof checkLocal !== "boolean") {
    throw new ConfigError(`${path}: "check_local_commits" must be true or false`);
  }
  return {
    terms: stringList(values, "terms", path),
    ...allowLists(values, path, ["terms", "allowed_names", "check_local_commits"]),
    allowedNames: stringList(values, "allowed_names", path),
    checkLocalCommits: checkLocal === true,
  };
}

// A repository's file holds only an allowlist. It's checked in, so a private term in it would be posted.
export function loadRepoConfig(path: string, terms: string[]): RepoConfig {
  const source = readText(path);
  const values = parseText(source, path);
  if (Object.hasOwn(values, "terms")) {
    throw new ConfigError(`${path}: private terms belong in your own config file, never in a repository`);
  }
  if (Object.hasOwn(values, "allowed_names")) {
    throw new ConfigError(
      `${path}: allowed_names belongs in your own config file, since naming your account or machine in a ` +
        `repository posts it`,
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
  const lists = allowLists(values, path, ["exempt_files"]);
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
  const patterns = globs.map((glob) => {
    const segments = globSegments(glob);
    let source = "";
    segments.forEach((segment, i) => {
      const last = i === segments.length - 1;
      if (segment === "**") source += last ? ".*" : "(?:[^/]*/)*";
      else {
        source += segment.split("").map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeRegExp(c))).join("");
        if (!last) source += "/";
      }
    });
    return new RegExp(`^${source}$`, "u");
  });
  return (file) => patterns.some((re) => re.test(file));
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

export function mergeRules(user: UserConfig, repo: Allowlists | undefined): Rules {
  return {
    terms: user.terms,
    allowedWords: [...user.allowedWords, ...(repo?.allowedWords ?? [])],
    allowedEmails: [...user.allowedEmails, ...(repo?.allowedEmails ?? [])],
    allowedPaths: [...user.allowedPaths, ...(repo?.allowedPaths ?? [])],
    allowedNames: user.allowedNames,
    userAllowedEmails: user.allowedEmails,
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

# A commit or tag message is checked when it's made only in a repository with a remote that leaves this machine;
# pre-push checks the rest when they're pushed somewhere that does. Set this to check them all when they're made.
check_local_commits = false
`;

function allowLists(values: Record<string, TomlValue>, path: string, extra: string[]): Allowlists {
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

function stringList(values: Record<string, TomlValue>, key: string, path: string): string[] {
  const value = values[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${path}: "${key}" must be an array of strings`);
  return value;
}

function parseFile(path: string): Record<string, TomlValue> {
  return parseText(readText(path), path);
}

function parseText(source: string, path: string): Record<string, TomlValue> {
  try {
    return parseToml(source);
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`can't read ${path}: ${(e as Error).message}`);
  }
}
