import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { matchesStars } from "./checks.ts";
import {
  ConfigError,
  configFolder,
  exemptMatcher,
  findRepoConfig,
  insideRepository,
  isAccountConfigDir,
  loadMcpEntries,
  loadRepoConfig,
  loadUserConfig,
  matchesTool,
  mergeRules,
  pluginConfigDir,
  USER_FILE_TEMPLATE,
} from "./config.ts";
import { escapeRegExp } from "./normalize.ts";

const scratch = mkdtempSync(join(tmpdir(), "second-read-config-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const path = join(scratch, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

test("the config folder follows the platform's convention, and the override wins", () => {
  const dir = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string) => configFolder(env, platform, home).dir;
  assert.equal(dir({}, "darwin", "/Users/example"), "/Users/example/.config/second-read");
  assert.equal(dir({ XDG_CONFIG_HOME: "/x/config" }, "linux", "/home/example"), "/x/config/second-read");
  assert.equal(dir({ APPDATA: "/x/Roaming" }, "win32", "/x"), join("/x/Roaming", "second-read"));
  assert.equal(dir({}, "win32", "/x"), join("/x", "AppData", "Roaming", "second-read"));
  assert.equal(dir({ SECOND_READ_CONFIG_DIR: "/x/sr", XDG_CONFIG_HOME: "/y" }, "linux", "/h"), "/x/sr");
  // Each folder names the variable that chose it, for a message.
  assert.deepEqual(configFolder({ XDG_CONFIG_HOME: "~/c" }, "linux", "/h"), { dir: "/h/c/second-read", variable: "XDG_CONFIG_HOME", value: "/h/c" });
  assert.deepEqual(configFolder({}, "linux", "/h"), { dir: "/h/.config/second-read", variable: "HOME", value: "/h" });
});

test("every variable that chooses the config folder takes ~ for the home folder, as settings files hand it over unexpanded, and no relative path", () => {
  const dir = (env: NodeJS.ProcessEnv, home = "/home/example") => configFolder(env, "linux", home).dir;
  assert.equal(dir({ SECOND_READ_CONFIG_DIR: "~/sr" }), "/home/example/sr");
  assert.equal(dir({ SECOND_READ_CONFIG_DIR: "~" }), "/home/example");
  assert.equal(dir({ XDG_CONFIG_HOME: "~/c" }), "/home/example/c/second-read");
  assert.equal(configFolder({ APPDATA: "~/r" }, "win32", "/x").dir, join("/x/r", "second-read"));
  for (const value of ["sr", "./sr", "../sr", "~sr", " /x/sr"]) {
    assert.throws(() => dir({ SECOND_READ_CONFIG_DIR: value }), /SECOND_READ_CONFIG_DIR is .*, which isn't an absolute path/, value);
    assert.throws(() => dir({ XDG_CONFIG_HOME: value }), /XDG_CONFIG_HOME is .*, which isn't an absolute path/, value);
    assert.throws(() => configFolder({ APPDATA: value }, "win32", "/x"), /APPDATA is .*, which isn't an absolute path/, value);
  }
  // A relative home folder makes ~ relative too.
  for (const home of [".", "h", ""]) {
    assert.throws(() => dir({}, home), /HOME is .*, which isn't an absolute path/, home);
    assert.throws(() => dir({ XDG_CONFIG_HOME: "~/c" }, home), /XDG_CONFIG_HOME/, home);
  }
});

test("the account's own config folder is the default one under the account's home, by its real path", () => {
  const account = join(scratch, "account");
  mkdirSync(join(account, ".config", "second-read"), { recursive: true });
  symlinkSync(join(account, ".config"), join(scratch, "account-config-link"));
  const own = (dir: string, home: string | undefined = account) => isAccountConfigDir(dir, "linux", home);
  assert.equal(own(join(account, ".config", "second-read")), true);
  assert.equal(own(join(scratch, "account-config-link", "second-read")), true);
  assert.equal(own(join(scratch, "other", ".config", "second-read")), false);
  assert.equal(own(join(account, "second-read")), false);
  // With no account home, or a relative one, no folder is the account's.
  assert.equal(isAccountConfigDir(join(account, ".config", "second-read"), "linux", undefined), false);
  assert.equal(own(".config/second-read", "."), false);
  assert.equal(isAccountConfigDir(join(account, "AppData", "Roaming", "second-read"), "win32", account), true);
});

test("insideRepository finds a folder in any repository's work tree or .git, through links", () => {
  const repo = join(scratch, "inside", "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  mkdirSync(join(scratch, "inside", "outside"), { recursive: true });
  symlinkSync(join(repo, "src"), join(scratch, "inside", "link-in"));
  symlinkSync(join(scratch, "inside", "outside"), join(repo, "link-out"));
  const inside = [repo, join(repo, "cfg"), join(repo, "..cfg"), join(repo, ".git", "cfg"), join(repo, "src", "deep")];
  // The repository is named by its real path.
  for (const dir of [...inside, join(scratch, "inside", "link-in", "x"), join(repo, "missing", "deeper")]) {
    assert.equal(insideRepository(dir), realpathSync(repo), dir);
  }
  // A folder named like the repository, or one a link in the repository points out to, isn't in it.
  for (const dir of [join(scratch, "inside", "repo-other"), join(scratch, "inside", "outside"), join(repo, "link-out")]) {
    assert.equal(insideRepository(dir), undefined, dir);
  }
  // A linked worktree or a submodule has a .git file, not a folder.
  const worktree = join(scratch, "inside", "worktree");
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "w")}\n`);
  assert.equal(insideRepository(join(worktree, "cfg")), realpathSync(worktree));
});

test("the plugin's config_dir option is an absolute folder, ~ for the home folder, or unset when blank", () => {
  const home = "/Users/example";
  assert.equal(pluginConfigDir({}, home), undefined);
  assert.equal(pluginConfigDir({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "  " }, home), undefined);
  assert.equal(pluginConfigDir({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: " /x/sr " }, home), "/x/sr");
  assert.equal(pluginConfigDir({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "~/sr" }, home), "/Users/example/sr");
  assert.equal(pluginConfigDir({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "~" }, home), home);
  // SECOND_READ_CONFIG_DIR is what everything else reads; the option doesn't fall back to it.
  assert.equal(pluginConfigDir({ SECOND_READ_CONFIG_DIR: "/x/empty" }, home), undefined);
  for (const value of ["sr", "./sr", "~sr", "~other/sr"]) {
    assert.throws(() => pluginConfigDir({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: value }, home), ConfigError, value);
  }
});

test("a missing user file is an empty config", () => {
  assert.deepEqual(loadUserConfig(join(scratch, "missing", "config.toml")), {
    terms: [],
    allowedWords: [],
    allowedEmails: [],
    allowedPaths: [],
    allowedNames: [],
    allowMachineDetails: false,
    checkLocalCommits: false,
    scopes: [],
  });
});

test("the user file holds terms and allowlists", () => {
  const path = write(
    "user/config.toml",
    'terms = ["example-private-project"]\nallowed_words = ["billing"]\nallowed_emails = ["*@example.org"]\n' +
      'allowed_paths = ["~/src"]\nallowed_names = ["juniper"]\n',
  );
  assert.deepEqual(loadUserConfig(path), {
    terms: ["example-private-project"],
    allowedWords: ["billing"],
    allowedEmails: ["*@example.org"],
    allowedPaths: ["~/src"],
    allowedNames: ["juniper"],
    allowMachineDetails: false,
    checkLocalCommits: false,
    scopes: [],
  });
});

test("check_local_commits is a boolean in the user's own file, and off unless set", () => {
  assert.equal(loadUserConfig(write("local-on/config.toml", "check_local_commits = true\n")).checkLocalCommits, true);
  assert.equal(loadUserConfig(write("local-off/config.toml", "check_local_commits = false\n")).checkLocalCommits, false);
  assert.throws(
    () => loadUserConfig(write("local-bad/config.toml", 'check_local_commits = "yes"\n')),
    /"check_local_commits" must be true or false/,
  );
  assert.throws(
    () => loadRepoConfig(write("local-repo/.second-read.toml", "check_local_commits = true\n"), []),
    /unknown key "check_local_commits"/,
  );
});

test("allowed names belong in the user's own file, never a repository's", () => {
  const path = write("repo-names/.second-read.toml", 'allowed_names = ["juniper"]\n');
  assert.throws(() => loadRepoConfig(path, []), /allowed_names belongs in your own config file/);
});

test("allow_machine_details is a boolean in the user's own file, off unless set, and an error in a repository's", () => {
  assert.equal(loadUserConfig(write("machine-on/config.toml", "allow_machine_details = true\n")).allowMachineDetails, true);
  assert.equal(loadUserConfig(write("machine-off/config.toml", "allow_machine_details = false\n")).allowMachineDetails, false);
  assert.throws(
    () => loadUserConfig(write("machine-bad/config.toml", 'allow_machine_details = "yes"\n')),
    /"allow_machine_details" must be true or false/,
  );
  for (const value of ["true", "false"]) {
    const path = write("machine-repo/.second-read.toml", `allow_machine_details = ${value}\n`);
    assert.throws(() => loadRepoConfig(path, []), /allow_machine_details belongs in your own config file/, value);
  }
});

test("the init template parses, and has no terms", () => {
  assert.deepEqual(loadUserConfig(write("template/config.toml", USER_FILE_TEMPLATE)).terms, []);
});

test("the template's commented blocks parse once uncommented, as its last keys", () => {
  const [head, blocks] = USER_FILE_TEMPLATE.split("# [[term_exceptions]]");
  const text = head!.replace("terms = [", 'terms = [\n"example-private-project"') + ("# [[term_exceptions]]" + blocks).replace(/^# ?/gm, "");
  const path = write("template-blocks/config.toml", text);
  assert.equal(loadUserConfig(path).scopes.length, 2);
  assert.deepEqual(loadMcpEntries(path, true), [{ match: "tracker/*_write", skipKeys: ["project", "id"] }]);
});

test("a user file with an unknown key, a wrong type or bad syntax is an error", () => {
  for (const text of ['term = ["x"]', 'terms = "x"', "terms = [", "[allow]"]) {
    assert.throws(() => loadUserConfig(write("bad/config.toml", text)), ConfigError, text);
  }
});

test("a repository file holds an allowlist only", () => {
  const path = write("repo-a/.second-read.toml", 'allowed_words = ["subscription"]\n');
  assert.deepEqual(loadRepoConfig(path, []), {
    allowedWords: ["subscription"],
    allowedEmails: [],
    allowedPaths: [],
    exemptFiles: [],
  });
  const withTerms = write("repo-b/.second-read.toml", 'terms = ["x"]\n');
  assert.throws(() => loadRepoConfig(withTerms, []), /never in a repository/);
});

test("a private term in a repository file is an error, however it's written", () => {
  const path = write("repo-c/.second-read.toml", '\n# from ExamplePrivateProject\nallowed_words = ["billing"]\n');
  assert.throws(() => loadRepoConfig(path, ["example-private-project"]), /line 2 names one of your private terms/);
});

test("the repository file is found at or above the working folder, up to the top of the repository", () => {
  const repo = join(scratch, "walk", "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "a", "b"), { recursive: true });
  write("walk/.second-read.toml", "");
  assert.equal(findRepoConfig(join(repo, "a", "b")), undefined);
  const path = write("walk/repo/.second-read.toml", "");
  assert.equal(findRepoConfig(join(repo, "a", "b")), path);
});

test("outside a git repository there is no repository file, even one in a parent folder", () => {
  const outside = join(scratch, "outside", "a", "b");
  mkdirSync(outside, { recursive: true });
  write("outside/.second-read.toml", 'allowed_words = ["billing"]\n');
  write("outside/a/b/.second-read.toml", 'allowed_words = ["billing"]\n');
  assert.equal(findRepoConfig(outside), undefined);
});

test("rules join both allowlists and take terms and allowed names from the user only", () => {
  const user = {
    terms: ["t"],
    allowedWords: ["a"],
    allowedEmails: ["b"],
    allowedPaths: ["c"],
    allowedNames: ["g"],
    allowMachineDetails: true,
    checkLocalCommits: false,
    scopes: [],
  };
  const repo = { allowedWords: ["d"], allowedEmails: ["e"], allowedPaths: ["f"] };
  assert.deepEqual(mergeRules(user, repo), {
    terms: ["t"],
    allowedWords: ["a", "d"],
    allowedEmails: ["b", "e"],
    allowedPaths: ["c", "f"],
    allowedNames: ["g"],
    userAllowedEmails: ["b"],
    allowMachineDetails: true,
  });
});

test("a repository file that allows a whole home or temp folder is an error", () => {
  const home = ["~", "~/", "$HOME", "${HOME}", "%USERPROFILE%\\"];
  // With "." and ".." resolved, and a ".." that climbs above "~" or the root.
  const resolved = ["~/.tool/..", "~/./", "$HOME/a/../..", "~/..", "/tmp/fixtures/..", "/tmp/a/../../..", "/"];
  for (const entry of [...home, ...resolved, "/tmp", "/tmp/", "/var/folders", "/var", "/private", ""]) {
    const path = write("repo-d/.second-read.toml", `allowed_paths = [${JSON.stringify(entry)}]\n`);
    assert.throws(() => loadRepoConfig(path, []), /allowed_paths entry .* takes in the whole home folder/, entry);
  }
  const narrow = ["~/.config/some-tool", "/tmp/example-tool", "~/.tool/a/..", "/tmp/a/../b"];
  const path = write("repo-d/.second-read.toml", `allowed_paths = ${JSON.stringify(narrow)}\n`);
  assert.deepEqual(loadRepoConfig(path, []).allowedPaths, narrow);
});

test("a repository file with an email pattern that has no fixed domain is an error", () => {
  for (const entry of ["*@*", "someone@*", "*@*.com", "*@example.*", "*@*example.com", "*@*.*"]) {
    const path = write("repo-e/.second-read.toml", `allowed_emails = [${JSON.stringify(entry)}]\n`);
    assert.throws(() => loadRepoConfig(path, []), /allowed_emails entry .* has no fixed domain/, entry);
  }
  const allowed = ["*@example.com", "someone@example.org", "*@*.example.org", "*@*.example.co.uk"];
  const path = write("repo-e/.second-read.toml", `allowed_emails = ${JSON.stringify(allowed)}\n`);
  assert.deepEqual(loadRepoConfig(path, []).allowedEmails, allowed);
});

test("a repository file can exempt files from the added-lines check, but not every file", () => {
  const path = write("repo-f/.second-read.toml", 'exempt_files = ["src/**/*.test.ts", "fixtures/"]\n');
  assert.deepEqual(loadRepoConfig(path, []).exemptFiles, ["src/**/*.test.ts", "fixtures/"]);
  const blankets = ["**", "*", "**/*", "**/**", "*/**", "./**", "/**", "/", "./", "", "*?", "**/?*", "**/??*"];
  for (const entry of [...blankets, "*.*", "**/*.*", "**/*.?*", "**/?*.*"]) {
    const blanket = write("repo-f/.second-read.toml", `exempt_files = [${JSON.stringify(entry)}]\n`);
    assert.throws(() => loadRepoConfig(blanket, []), /exempt_files entry .* takes in nearly every file/, entry);
  }
  const narrower = ["?", "**/??.ts", "**/.*", "**/*.md", "src/**"];
  const narrow = write("repo-f/.second-read.toml", `exempt_files = ${JSON.stringify(narrower)}\n`);
  assert.deepEqual(loadRepoConfig(narrow, []).exemptFiles, narrower);
  const wrong = write("repo-f/.second-read.toml", 'exempt_files = "src/**"\n');
  assert.throws(() => loadRepoConfig(wrong, []), /"exempt_files" must be an array of strings/);
});

test("exempt_files belongs to a repository only", () => {
  const path = write("user-exempt/config.toml", 'exempt_files = ["src/a.ts"]\n');
  assert.throws(() => loadUserConfig(path), /unknown key "exempt_files"/);
});

test("an exempt glob matches paths from the top of the repository", () => {
  const exempt = exemptMatcher(["src/**/*.test.ts", "src/checks.ts", "fixtures/", "docs/?.md"]);
  for (const file of ["src/checks.test.ts", "src/a/b/c.test.ts", "src/checks.ts", "fixtures/a/b.txt", "docs/a.md"]) {
    assert.ok(exempt(file), file);
  }
  const kept = ["checks.test.ts", "lib/src/a.test.ts", "src/checks.ts.orig", "src/Checks.ts", "fixtures", "docs/ab.md"];
  for (const file of [...kept, "src/a.test.tsx", "srcx/a.test.ts", "docs/a/b.md"]) assert.ok(!exempt(file), file);
  assert.ok(exemptMatcher(["*.md"])("README.md"));
  assert.ok(!exemptMatcher(["*.md"])("docs/a.md"));
  assert.ok(exemptMatcher(["./a+b (1).txt"])("a+b (1).txt"));
  assert.ok(!exemptMatcher([])("a.txt"));
});

// What a glob means, written as a regular expression.
function globRegExp(glob: string): RegExp {
  const trimmed = glob.replace(/^(?:\.?\/)+/, "");
  const segments = (trimmed === "" || trimmed.endsWith("/") ? trimmed + "**" : trimmed).split("/");
  const source = segments.map((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === "**") return last ? ".*" : "(?:[^/]*/)*";
    const chars = segment.split("").map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeRegExp(c)));
    return chars.join("") + (last ? "" : "/");
  });
  return new RegExp(`^${source.join("")}$`, "u");
}

test("an exempt glob matches the same paths as its regular expression", () => {
  // Every glob of up to three of these segments, and every path of up to three of those names.
  const upToThree = (parts: string[]) => {
    const two = parts.flatMap((a) => parts.map((b) => `${a}/${b}`));
    return [...parts, ...two, ...two.flatMap((a) => parts.map((b) => `${a}/${b}`))];
  };
  const globs = upToThree(["", "a", "*", "?", "**", "***", "*a", "a**b", "*.?", "\u{1f600}", "\ud83d*"]);
  const paths = upToThree(["", "a", "ab", "a.b", "\n", "a\u2028", "\u{1f600}"]);
  const wrong: string[] = [];
  let matched = 0;
  for (const glob of globs) {
    const exempt = exemptMatcher([glob]);
    const re = globRegExp(glob);
    for (const path of paths) {
      const expected = re.test(path);
      if (expected) matched++;
      if (exempt(path) !== expected) wrong.push(JSON.stringify([glob, path]));
    }
  }
  assert.deepEqual(wrong.slice(0, 10), []);
  assert.ok(matched > 10_000, `${matched} matched`);
});

test("an exempt glob of many wildcards matches a long path within a time limit", () => {
  const name = "a".repeat(2000);
  const folders = "a/".repeat(1000);
  const cases: [string, string][] = [
    ["*a".repeat(50) + "b", name],
    ["*".repeat(100_000) + "b", name],
    ["**/".repeat(100_000) + "b", folders],
    ["**/a/".repeat(50) + "b", folders],
    ["**/*a*/".repeat(30) + "b", folders],
  ];
  const start = performance.now();
  for (const [glob, path] of cases) {
    const exempt = exemptMatcher([glob]);
    assert.equal(exempt(path), false, glob);
    assert.equal(exempt(path + "b"), true, glob);
  }
  const took = performance.now() - start;
  assert.ok(took < 2000, `took ${Math.round(took)} ms`);
});

test("the user's own file can allow anything, since it never leaves the machine", () => {
  const path = write("user-blanket/config.toml", 'allowed_paths = ["~", "/tmp", "~/.."]\nallowed_emails = ["*@*"]\n');
  assert.deepEqual(loadUserConfig(path).allowedEmails, ["*@*"]);
  assert.deepEqual(loadUserConfig(path).allowedPaths, ["~", "/tmp", "~/.."]);
});

const SCOPED = `terms = ["Example Private Project", "example"]
allowed_emails = ["a@example.net"]

[[term_exceptions]]
term = "example-private-project"
remotes = ["*/Example-Org/example-private-project"]

[[scoped_allow]]
remotes = ["github.com/example-org/*", "example.com/example-org/**"]
emails = ["first.last@example.net"]
paths = ["~/.config/example-tool"]
`;

test("a scope applies only when every repository the text may reach matches its remotes", () => {
  const user = loadUserConfig(write("scoped/config.toml", SCOPED));
  const rules = (...to: (string | undefined)[]) => mergeRules(user, undefined, to);
  const both = rules("github.com/example-org/example-private-project");
  // Any spelling that matches what the listed term does names it, and the other terms stay.
  assert.deepEqual(both.terms, ["example"]);
  assert.deepEqual(both.userAllowedEmails, ["a@example.net", "first.last@example.net"]);
  assert.deepEqual(both.allowedEmails, ["a@example.net", "first.last@example.net"]);
  assert.deepEqual(both.allowedPaths, ["~/.config/example-tool"]);
  // One block's remotes match here, and not the other's.
  const allow = rules("github.com/example-org/another");
  assert.deepEqual(allow.terms, user.terms);
  assert.deepEqual(allow.allowedPaths, ["~/.config/example-tool"]);
  assert.deepEqual(rules("example.com/example-org/a/b").allowedPaths, ["~/.config/example-tool"]);
  const none = mergeRules(user, undefined);
  for (const to of [
    [],
    [undefined],
    ["github.com/another-org/example-private-project"],
    ["github.com/example-org/a/b"],
    ["github.com/x/example-org/a"],
    ["github.com/example-org/example-private-project", undefined],
    ["github.com/example-org/example-private-project", "github.com/another-org/example-private-project"],
  ]) {
    assert.deepEqual(rules(...to), none, JSON.stringify(to));
  }
});

test("a block for named repositories that can't be read is an error, which names the block and nothing in it", () => {
  const term = (lines: string) => `[[term_exceptions]]\n${lines}\n`;
  const allow = (lines: string) => `[[scoped_allow]]\n${lines}\n`;
  const remotes = 'remotes = ["*/example-org/*"]';
  const cases: [string, RegExp][] = [
    [term(`term = "another-secret"\n${remotes}`), /\[\[term_exceptions\]\] block 1: "term" has to be one of your own/],
    // Part of a term isn't the term.
    [term(`term = "secret"\n${remotes}`), /"term" has to be one of your own/],
    [term(`term = "-"\n${remotes}`), /"term" has to be one of your own/],
    [term(`term = ["top-secret"]\n${remotes}`), /"term" has to be one of your own/],
    [term(remotes), /"term" has to be one of your own/],
    [term('term = "top-secret"'), /block 1 has no "remotes"/],
    [term('term = "top-secret"\nremotes = []'), /block 1 has no "remotes"/],
    [term('term = "top-secret"\nremotes = "*/top-secret/*"'), /"remotes" must be an array of strings/],
    [term(`term = "top-secret"\n${remotes}\nallowed_words = ["top-secret"]`), /block 1 has a key other than "term", "remotes"; the file's own keys go above/],
    [term(`term = "top-secret"\n${remotes}`) + term(""), /\[\[term_exceptions\]\] block 2 has no "remotes"/],
    [allow(remotes), /\[\[scoped_allow\]\] block 1 has no "emails" or "paths"/],
    [allow(`${remotes}\nemails = "x@top-secret.example"`), /"emails" must be an array of strings/],
    ['term_exceptions = ["top-secret"]', /write "term_exceptions" as \[\[term_exceptions\]\] blocks/],
    ["scoped_allow = true", /write "scoped_allow" as/],
    ["[[allowed_words]]", /line 2: a \[\[block\]\] it doesn't know/],
    ["[[top-secret]]", /line 2: a \[\[block\]\] it doesn't know/],
    ['[["top-secret"]]', /line 2: a \[\[block\]\] it doesn't know/],
    [term(`top-secret = "x"\n${remotes}`), /block 1 has a key other than/],
    [term('"top-secret" = "x"\n"top-secret" = "y"'), /line 4: \[\[term_exceptions\]\] block 1 sets a key more than once/],
  ];
  for (const path of ["~", "~/.tool/..", "/tmp", "/var"]) {
    cases.push([allow(`${remotes}\npaths = ["~/.config/a", "${path}"]`), /block 1: one of its paths takes in the whole home folder/]);
  }
  for (const [text, message] of cases) {
    assert.throws(
      () => loadUserConfig(write("scoped-bad/config.toml", `terms = ["top-secret"]\n${text}`)),
      (e: unknown) => e instanceof ConfigError && message.test(e.message) && !/top-secret|another-secret/.test(e.message),
      text,
    );
  }
});

test("a remote glob is host/owner/repo, with some of the owner or repository written out", () => {
  const load = (glob: string) =>
    loadUserConfig(write("scoped-glob/config.toml", `[[scoped_allow]]\nremotes = ["*/ok/ok", ${JSON.stringify(glob)}]\nemails = ["a@example.net"]\n`));
  for (const glob of ["*/*/*", "github.com/**", "github.com/*/*", "*/**", "*/**/*", "github.com/", "*/*-*/*", "*/?*/.*"]) {
    assert.throws(() => load(glob), /block 1: remote 2 names no owner or repository, only wildcards/, glob);
  }
  for (const glob of [
    "", "*", "**", "*/*", "example-org/example", "/example-org/example", "**/example-org/*", "**/github.com/**",
    "https://github.com/example-org/*", "git@github.com:example-org/*", "*/example-org/example.git", "*/example-org/*.git",
    "*//example", "*/example-org/a b", "git@github.com:example-org/a/*", "git@github.com/example-org/*", "github.com/example-org**",
  ]) {
    assert.throws(() => load(glob), (e: unknown) => /block 1: remote 2 isn't written as host\/owner\/repo/.test((e as Error).message) && !(e as Error).message.includes(`"${glob}"`), glob);
  }
  for (const glob of ["*/example-org/*", "*/*/example", "github.com/example-org/", "*/**/example", "example.com:8443/example-org/ex?mple"]) load(glob);
});

test("either block in a repository's file is an error, and so is any other", () => {
  for (const key of ["term_exceptions", "scoped_allow"]) {
    for (const text of [`[[${key}]]\nremotes = ["*/example-org/*"]\n`, `${key} = []\n`]) {
      const path = write("repo-scoped/.second-read.toml", text);
      assert.throws(() => loadRepoConfig(path, []), new RegExp(`${key} belongs in your own config file, never in a repository`), text);
    }
  }
  for (const text of ["[[allowed_words]]\n", "[[exempt_files]]\n", "[[other]]\n"]) {
    assert.throws(() => loadRepoConfig(write("repo-scoped/.second-read.toml", text), []), ConfigError, text);
  }
});

const mcp = (lines: string) => `[[mcp_tools]]\n${lines}\n`;

test("mcp_tools lists tools in either file, and only the user's own can leave out argument keys", () => {
  const user = write("mcp/config.toml", mcp('match = "tracker/*_write"\nskip_keys = ["project", "id"]') + mcp('match = "wiki/*"'));
  loadUserConfig(user);
  assert.deepEqual(loadMcpEntries(user, true), [
    { match: "tracker/*_write", skipKeys: ["project", "id"] },
    { match: "wiki/*", skipKeys: [] },
  ]);
  const repo = write("mcp-repo/.second-read.toml", mcp('match = "tracker/*_write"'));
  loadRepoConfig(repo, []);
  assert.deepEqual(loadMcpEntries(repo, false), [{ match: "tracker/*_write", skipKeys: [] }]);
  assert.deepEqual(loadMcpEntries(join(scratch, "missing", "config.toml"), true), []);
  for (const keys of ['["id"]', "[]"]) {
    const skips = write("mcp-repo/.second-read.toml", mcp(`match = "tracker/*_write"\nskip_keys = ${keys}`));
    for (const load of [() => loadRepoConfig(skips, []), () => loadMcpEntries(skips, false)]) {
      assert.throws(load, /\[\[mcp_tools\]\] block 1: skip_keys belongs in your own config file/, keys);
    }
  }
});

test("mcp_tools can be read from a file with a mistake elsewhere, but not from one that isn't TOML", () => {
  const block = mcp('match = "wiki/*"');
  const mistake = write("mcp-mistake/config.toml", `[[term_exceptions]]\nterm = "x"\n${block}`);
  assert.throws(() => loadUserConfig(mistake), ConfigError);
  assert.equal(loadMcpEntries(mistake, true).length, 1);
  const broken = write("mcp-mistake/broken.toml", `terms = [\n${block}`);
  assert.throws(() => loadMcpEntries(broken, true), ConfigError);
});

test("an mcp_tools glob that takes in every tool, or could match none, is an error in either file that doesn't quote it", () => {
  const wildcards = ["*/*", "*/*_*", "*-*/*", "_/-"];
  const malformed = [
    "", "*", "**", "/", "tracker", "tracker/", "/write", "tracker/**", "**/write", "tracker/a/b", "tracker/?_write",
    "tracker/a b", "tracker.example/write", "tracker/[a]", "tracker/write\\n",
  ];
  for (const [globs, message] of [
    [wildcards, /\[\[mcp_tools\]\] block 2: "match" names no server or tool, only wildcards/],
    [malformed, /\[\[mcp_tools\]\] block 2: "match" isn't written as server\/tool/],
    [["mcp__tracker/*_write", "MCP__tracker/*"], /\[\[mcp_tools\]\] block 2: "match" starts with "mcp__".*leave it out/],
  ] as const) {
    for (const glob of globs) {
      const path = write("mcp-bad/config.toml", mcp('match = "ok/ok"') + mcp(`match = "${glob}"`));
      for (const load of [() => loadUserConfig(path), () => loadRepoConfig(path, []), () => loadMcpEntries(path, true), () => loadMcpEntries(path, false)]) {
        assert.throws(load, (e: unknown) => e instanceof ConfigError && message.test(e.message) && (glob === "*" || !e.message.includes(`"${glob}"`)), glob);
      }
    }
  }
  for (const [text, message] of [
    [mcp('skip_keys = ["top-secret"]'), /block 1 needs a "match" string/],
    [mcp('match = ["top-secret/x"]'), /block 1 needs a "match" string/],
    [mcp('match = "ok/ok"\nskip_keys = "top-secret"'), /block 1: "skip_keys" must be an array of strings/],
    [mcp('match = "ok/ok"\ntop-secret = "x"'), /block 1 has a key other than "match", "skip_keys"/],
    ['mcp_tools = ["top-secret/x"]', /write "mcp_tools" as \[\[mcp_tools\]\] blocks/],
    ["mcp_tools = true", /write "mcp_tools" as/],
  ] as const) {
    const path = write("mcp-bad/config.toml", text);
    for (const load of [() => loadUserConfig(path), () => loadMcpEntries(path, true)]) {
      assert.throws(load, (e: unknown) => e instanceof ConfigError && message.test(e.message) && !e.message.includes("top-secret"), text);
    }
  }
});

test("an mcp_tools glob matches a tool by its server and name, in any case, however a name with __ is split", () => {
  for (const [glob, name] of [
    ["tracker/*_write", "mcp__tracker__issue_write"],
    ["tracker/*_write", "mcp__Tracker__Issue_Write"],
    ["TRACKER/create", "mcp__tracker__create"],
    ["*_tracker/create", "mcp__plugin_example_tracker__create"],
    ["wiki/*", "mcp__wiki__a"],
    ["a__b/c", "mcp__a__b__c"],
    ["a/b__c", "mcp__a__b__c"],
    ["a_/b", "mcp__a___b"],
    ["a/_b", "mcp__a___b"],
  ] as const) {
    assert.ok(matchesTool(glob, name), `${glob} ${name}`);
  }
  for (const [glob, name] of [
    ["tracker/*_write", "mcp__tracker__issue_read"],
    ["tracker/*_write", "mcp__tracker2__issue_write"],
    ["tracker/*_write", "mcp__my_tracker__issue_write"],
    ["tracker/create", "mcp__tracker__create_all"],
    ["tracker/*", "mcp__tracker"],
    ["tracker/*", "tracker__create"],
    ["*/create", "Bash"],
  ] as const) {
    assert.ok(!matchesTool(glob, name), `${glob} ${name}`);
  }
});

test("a glob of stars matches as its regular expression would, and a long one at once", () => {
  const words = (letters: string, length: number): string[] =>
    length === 0 ? [""] : words(letters, length - 1).flatMap((w) => [w, ...[...letters].map((c) => w + c)]);
  const texts = [...new Set(words("ab", 5))];
  for (const glob of new Set(words("ab*", 5))) {
    const pattern = new RegExp(`^${glob.replaceAll("*", ".*")}$`);
    for (const text of texts) assert.equal(matchesStars(glob, text), pattern.test(text), `${glob} ${text}`);
  }
  const start = Date.now();
  assert.equal(matchesStars(`${"*a".repeat(2000)}b`, "a".repeat(10_000)), false);
  assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`);
});
