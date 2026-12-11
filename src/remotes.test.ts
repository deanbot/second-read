import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { destinationNames, remoteName } from "./remotes.ts";

const scratch = mkdtempSync(join(tmpdir(), "second-read-remotes-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
writeFileSync(join(scratch, "gitconfig"), '[url "https://github.com/example-org/"]\n\tinsteadOf = short:\n');
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "",
  HOME: scratch,
  GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
};

const NAME = "github.com/example-org/example";

let count = 0;
function repo(remotes: Record<string, string>): string {
  const dir = join(scratch, `repo-${++count}`);
  mkdirSync(dir);
  git(dir, "init", "-q");
  for (const [name, url] of Object.entries(remotes)) git(dir, "remote", "add", name, url);
  return dir;
}

function git(cwd: string, ...args: string[]) {
  assert.equal(spawnSync("git", args, { cwd, env }).status, 0, args.join(" "));
}

test("every URL form of a remote has one name", () => {
  for (const url of [
    "https://github.com/example-org/example",
    "https://github.com/example-org/example.git",
    "https://github.com/example-org/example/",
    "https://github.com:443/example-org/example.git",
    "https://someone@github.com/example-org/example.git",
    "https://someone:token@github.com/example-org/example.git",
    "http://github.com/Example-Org/Example",
    "git://github.com/example-org/example.git",
    "git@github.com:example-org/example.git",
    "git@github.com:/example-org/example.git",
    "github.com:example-org/example",
    "ssh://git@github.com/example-org/example.git",
    "ssh://git@github.com:22/example-org/example",
    "git+ssh://git@github.com/example-org/example",
  ]) {
    assert.equal(remoteName(url), NAME, url);
  }
  assert.equal(remoteName("git@example.com:group/sub/example.git"), "example.com/group/sub/example");
  assert.equal(remoteName("ssh://git@example.com/~someone/example"), "example.com/~someone/example");
  // Another port can be another server.
  assert.equal(remoteName("https://example.com:8443/example-org/example"), "example.com:8443/example-org/example");
});

test("a path, or a URL that could be read more than one way, has no name", () => {
  for (const url of [
    "",
    "origin",
    "/srv/git/example-org/example.git",
    "./example-org/example",
    "../a:b/example-org/example",
    "C:/example-org/example",
    "file:///srv/example-org/example",
    "ftp://github.com/example-org/example",
    "ext::ssh github.com example-org/example",
    "https:///github.com/example-org/example",
    "https://github.com/example",
    "https://github.com//example-org/example",
    "https://github.com/other/../example-org/example",
    "https://github.com/./example-org/example",
    "https://github.com/example-org/example%2f..",
    "https://github.com/example-org/example?x",
    "https://github.com/example-org/example#x",
    "https://github.com/example-org/.git",
    "https://github.com\\@example.net/example-org/example",
    "https://github.com#@example.net/example-org/example",
    "https://a@github.com@example.net/example-org/example",
    "git@a@github.com:example-org/example",
    "https://github.com/example-org/exam ple",
    "https://github.com/example-org/example\nhttps://example.net/a/b",
  ]) {
    assert.equal(remoteName(url), undefined, url);
  }
});

test("a commit's destinations are every fetch and push URL of every remote, as git resolves them", () => {
  const dir = repo({ origin: "git@github.com:example-org/example.git", other: "short:another" });
  git(dir, "remote", "set-url", "--add", "--push", "origin", "https://example.net/example-org/example");
  assert.deepEqual(destinationNames({ from: "git" }, dir, env), [
    NAME,
    "example.net/example-org/example",
    "github.com/example-org/another",
    "github.com/example-org/another",
  ]);
  assert.deepEqual(destinationNames({ from: "git" }, repo({ origin: "/srv/example-org/example" }), env), [undefined, undefined]);
  // No remotes, and no repository.
  assert.deepEqual(destinationNames({ from: "git" }, repo({}), env), []);
  assert.deepEqual(destinationNames({ from: "git" }, scratch, env), []);
});

test("where gh picks the repository, its saved default and GH_REPO count too", () => {
  const dir = repo({ "up.stream": "git@github.com:example-org/example.git" });
  const gh = (extra: NodeJS.ProcessEnv = {}) => destinationNames({ from: "gh" }, dir, { ...env, ...extra });
  assert.deepEqual(gh(), [NAME, NAME]);
  git(dir, "config", "remote.up.stream.gh-resolved", "base");
  assert.deepEqual(gh(), [NAME, NAME]);
  git(dir, "config", "remote.up.stream.gh-resolved", "another-org/fork");
  assert.deepEqual(gh(), [NAME, NAME, "github.com/another-org/fork", "github.com/another-org/fork"]);
  // Only gh reads it.
  assert.deepEqual(destinationNames({ from: "git" }, dir, env), [NAME, NAME]);
  git(dir, "config", "remote.up.stream.gh-resolved", "unreadable");
  assert.deepEqual(gh(), [NAME, NAME, undefined]);
  // GH_REPO is taken over the remotes.
  assert.deepEqual(gh({ GH_REPO: "another-org/example" }), ["github.com/another-org/example"]);
  assert.deepEqual(gh({ GH_REPO: "" }), [NAME, NAME, undefined]);
});

test("a repository a command names is read with its host, or GH_HOST's, or github.com", () => {
  const names = (repos: string[], extra: NodeJS.ProcessEnv = {}) =>
    destinationNames({ repos }, scratch, { ...env, ...extra });
  assert.deepEqual(names(["example-org/example", "example.com/example-org/example", `https://${NAME}`]), [
    NAME,
    "example.com/example-org/example",
    NAME,
  ]);
  assert.deepEqual(names(["example-org/example", NAME], { GH_HOST: "example.com" }), [
    "example.com/example-org/example",
    NAME,
  ]);
  for (const repo of ["", "example", "a/b/c/d", "a:b/c", "/a/b", "a/../b"]) assert.deepEqual(names([repo]), [undefined], repo);
});
