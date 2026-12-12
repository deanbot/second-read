import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { globNames, parseGh, postNames, postTexts } from "./gh.ts";

test("parseGh reads the title, body and body files of a posting command", () => {
  assert.deepEqual(parseGh(["issue", "create", "--title", "T", "-b", "B", "--body-file=notes.md"]), {
    kind: "issue",
    noun: "this issue",
    titleName: "title",
    bodyName: "body",
    fileName: "body",
    nameName: "name",
    title: ["T"],
    body: ["B"],
    bodyFiles: ["notes.md"],
    names: [],
    emails: [],
    labels: [],
    assets: [],
    to: { from: "gh" },
  });
  assert.deepEqual(parseGh(["pr", "review", "5", "--approve", "-F", "-", "-bAlso", "-t=x"]), {
    kind: "review",
    noun: "this review",
    titleName: "title",
    bodyName: "body",
    fileName: "body",
    nameName: "name",
    title: ["x"],
    body: ["Also"],
    bodyFiles: ["-"],
    names: [],
    emails: [],
    labels: [],
    assets: [],
    item: "5",
    to: { from: "gh" },
  });
});

test("parseGh reads grouped short flags as gh does: switches, then one flag that takes the rest or the next", () => {
  // Regression: -dt read as -d with the value "t" let the title through unchecked.
  assert.deepEqual(parseGh(["pr", "create", "-dt", "Title"])?.title, ["Title"]);
  assert.deepEqual(parseGh(["pr", "create", "-dwtTitle", "-fb=Body"])?.title, ["Title"]);
  assert.deepEqual(parseGh(["pr", "create", "-fb=Body"])?.body, ["Body"]);
  assert.deepEqual(parseGh(["label", "create", "bug", "-fd", "desc"])?.body, ["desc"]);
  assert.deepEqual(parseGh(["pr", "review", "5", "-cb", "Review"])?.body, ["Review"]);
  // A flag that takes a value ends the group, whatever letters follow.
  assert.deepEqual(parseGh(["pr", "create", "-Bt", "-t", "Title"])?.title, ["Title"]);
  assert.deepEqual(parseGh(["pr", "close", "5", "-dc", "Closing"])?.body, ["Closing"]);
  // A switch given "=" takes the rest as its own value.
  assert.deepEqual(parseGh(["pr", "create", "-d=t", "-t", "Title"])?.title, ["Title"]);
  // The same letter is a switch in one command and takes a value in another.
  assert.deepEqual(parseGh(["release", "create", "v1", "-dt", "Title"])?.title, ["Title"]);
  assert.deepEqual(parseGh(["repo", "create", "-cd", "desc", "example/repo"])?.body, ["desc"]);
});

test("parseGh finds the command words around -R and its value", () => {
  assert.equal(parseGh(["issue", "-R", "example/repo", "comment", "4", "-b", "B"])?.kind, "comment");
  assert.equal(parseGh(["pr", "--repo=example/repo", "new", "-t", "T"])?.kind, "pr");
});

test("parseGh reads the comment a close or reopen leaves", () => {
  for (const command of [["issue", "close"], ["issue", "reopen"], ["pr", "close"], ["pr", "reopen"]]) {
    const post = parseGh([...command, "3", "-r", "not planned", "--comment", "Closing note", "-cAnother"]);
    assert.equal(post?.kind, "comment");
    assert.deepEqual(post?.body, ["Closing note", "Another"]);
  }
  assert.deepEqual(parseGh(["issue", "close", "3"])?.body, []);
});

test("parseGh reads a merge commit's subject and body", () => {
  const post = parseGh(["pr", "merge", "5", "--squash", "-t", "Subject", "--body", "Body", "-F", "msg.md"]);
  assert.deepEqual(post, {
    kind: "commit",
    noun: "this merge commit",
    titleName: "subject",
    bodyName: "body",
    fileName: "body",
    nameName: "name",
    title: ["Subject"],
    body: ["Body"],
    bodyFiles: ["msg.md"],
    names: [],
    emails: [],
    labels: [],
    assets: [],
    item: "5",
    to: { from: "gh" },
  });
  assert.deepEqual(
    postTexts(post!, () => "From the file"),
    [
      ["the subject of this merge commit", "Subject"],
      ["the body of this merge commit", "Body"],
      // A file's path is part of where the text comes from, never of where it goes.
      ["the body of this merge commit, from msg.md", "From the file", "the body of this merge commit"],
    ],
  );
});

test("parseGh reads a merge commit's author email, in each spelling", () => {
  const author = (args: string[]) => postTexts(parseGh(["pr", "merge", "5", ...args])!, () => "");
  const email: [string, string][] = [["the author email of this merge commit", "someone@example.com"]];
  assert.deepEqual(author(["--author-email", "someone@example.com"]), email);
  assert.deepEqual(author(["--author-email=someone@example.com"]), email);
  assert.deepEqual(author(["-A", "someone@example.com"]), email);
  assert.deepEqual(author(["-Asomeone@example.com"]), email);
  assert.deepEqual(author(["-sA", "someone@example.com"]), email);
  assert.deepEqual(author(["--match-head-commit", "abc123", "--squash"]), []);
});

const texts = (args: string[], read = (file: string) => `From ${file}`) =>
  postTexts(parseGh(args)!, read).map(([where, text]) => [where, text]);

const names = (args: string[], glob = (pattern: string) => [`Matches ${pattern}`]) => postNames(parseGh(args)!, glob);

test("parseGh reads a release's title, notes and tag", () => {
  for (const command of ["create", "new", "edit"]) {
    assert.deepEqual(texts(["release", command, "v1", "dist.tgz", "--draft", "-t", "T", "--notes", "N", "-F", "notes.md"]), [
      ["the title of this release", "T"],
      ["the notes of this release", "N"],
      ["the notes of this release, from notes.md", "From notes.md"],
    ]);
  }
  assert.deepEqual(texts(["release", "create", "v1", "--notes-file", "-"], () => "On stdin"), [
    ["the notes of this release", "On stdin"],
  ]);
  assert.deepEqual(names(["release", "create", "--target", "main", "--latest", "v1"]), [
    ["the tag of this release", "v1"],
  ]);
  assert.deepEqual(names(["release", "new", "--notes-start-tag=v0", "-pd", "v1"]), [["the tag of this release", "v1"]]);
  assert.deepEqual(names(["release", "create"]), []);
  // The tag it's given now is checked, not the one it had, so a leaked tag can be renamed.
  assert.deepEqual(names(["release", "edit", "old", "--target", "main", "--tag", "v1"]), [
    ["the tag of this release", "v1"],
  ]);
  assert.deepEqual(names(["release", "edit", "old", "--draft"]), []);
});

test("parseGh reads the file name of each asset a release uploads, and its label", () => {
  for (const args of [["create", "v1"], ["new", "-d", "v1"], ["upload", "--clobber", "v1"]]) {
    const command = ["release", ...args, "dist/app.tgz#App for Linux", "dist/sub/notes.txt", "#odd.txt", "x.zip#"];
    assert.deepEqual(texts(command).slice(-2), [
      ["the label of an asset of this release", "App for Linux"],
      ["the label of an asset of this release", ""],
    ]);
    // A labeled asset's file name is in its download URL.
    assert.deepEqual(names(command).filter(([where]) => where.includes("asset")), [
      ["the file name of an asset of this release", "app.tgz"],
      ["the file name of an asset of this release", "notes.txt"],
      ["the file name of an asset of this release", "#odd.txt"],
      ["the file name of an asset of this release", "x.zip"],
    ]);
  }
  // A label runs from the first "#", and the asset after the tag is the first.
  assert.deepEqual(texts(["release", "upload", "v1", "a.tgz#One #1"]), [["the label of an asset of this release", "One #1"]]);
  assert.deepEqual(names(["release", "upload", "-R", "example/repo", "v1", "--", "-a.tgz"]), [
    ["the file name of an asset of this release", "-a.tgz"],
  ]);
  // The tag of a release being uploaded to is already public.
  assert.deepEqual(names(["release", "upload", "v1"]), []);
});

test("parseGh hands each asset gh expands as a glob to be matched, but not one with a label", () => {
  assert.deepEqual(names(["release", "upload", "v1", "dist/*.tgz", "app-?.zip", "[ab].txt", "a\\b", "dist/*.tgz#All"]), [
    ["the file name of an asset of this release", "Matches dist/*.tgz"],
    ["the file name of an asset of this release", "Matches app-?.zip"],
    ["the file name of an asset of this release", "Matches [ab].txt"],
    ["the file name of an asset of this release", "Matches a\\b"],
    ["the file name of an asset of this release", "*.tgz"],
  ]);
  // One that starts with "#" is neither labeled nor expanded.
  assert.deepEqual(names(["release", "upload", "v1", "#*.tgz"]), [["the file name of an asset of this release", "#*.tgz"]]);
});

test("globNames matches files as Go's filepath.Glob does, dot files and all", () => {
  const dir = mkdtempSync(join(tmpdir(), "second-read-glob-"));
  try {
    mkdirSync(join(dir, "dist", "linux"), { recursive: true });
    for (const file of ["app.tgz", ".hidden.tgz", "b.txt", "notes.md", "linux/app-1.tgz", "a]b.txt", "x*y"]) {
      writeFileSync(join(dir, "dist", file), "");
    }
    const glob = (pattern: string) => globNames(pattern, dir).sort();
    assert.deepEqual(glob("dist/*.tgz"), [".hidden.tgz", "app.tgz"]);
    assert.deepEqual(glob(join(dir, "dist", "*.md")), ["notes.md"]);
    assert.deepEqual(glob("dist/?.txt"), ["b.txt"]);
    assert.deepEqual(glob("dist/*/app-?.tgz"), ["app-1.tgz"]);
    // A class is read as any one character, so it never matches less than Go does.
    assert.deepEqual(glob("dist/[ab].txt"), ["b.txt"]);
    assert.deepEqual(glob("dist/[^x].txt"), ["b.txt"]);
    assert.deepEqual(glob("dist/a[]]b.txt"), ["a]b.txt"]);
    assert.deepEqual(glob("dist/x\\*y"), ["x*y"]);
    assert.deepEqual(glob("missing/*.tgz"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseGh reads the files a gist uploads, its description, and stdin", () => {
  assert.deepEqual(texts(["gist", "create", "--public", "a.md", "-d", "D", "-f", "named.md", "b.md", "-"]), [
    ["the description of this gist", "D"],
    ["the contents of this gist, from a.md", "From a.md"],
    ["the contents of this gist, from b.md", "From b.md"],
    ["the contents of this gist", "From -"],
  ]);
  assert.deepEqual(texts(["gist", "new", "--", "-a.md"]), [["the contents of this gist, from -a.md", "From -a.md"]]);
  // With no files it uploads stdin, but only when stdin is piped in.
  const piped = parseGh(["gist", "create", "--filename", "named.md", "--desc=D"]);
  assert.deepEqual([piped?.bodyFiles, piped?.stdinIfPiped], [["-"], true]);
  assert.equal(parseGh(["gist", "create", "a.md"])?.stdinIfPiped, undefined);
});

test("parseGh reads the name each gist file is uploaded under, not its path", () => {
  // --filename names only stdin.
  assert.deepEqual(names(["gist", "create", "notes/a.md", "-f", "named.md", "-", "../b.md"]), [
    ["the file name of this gist", "a.md"],
    ["the file name of this gist", "named.md"],
    ["the file name of this gist", "b.md"],
  ]);
  assert.deepEqual(names(["gist", "create", "-pfnamed.md"]), [["the file name of this gist", "named.md"]]);
  assert.deepEqual(names(["gist", "create", "-"]), []);
  assert.deepEqual(names(["gist", "edit", "abc123", "--add", "notes/new.md"]), [["the file name of this gist", "new.md"]]);
  assert.deepEqual(names(["gist", "edit", "abc123", "-a", "new.md", "-"]), [["the file name of this gist", "new.md"]]);
  // A file it replaces keeps its name.
  assert.deepEqual(names(["gist", "edit", "abc123", "-f", "a.md", "notes/local.md"]), []);
});

test("parseGh reads the file a gist edit uploads, not the gist or the file it names", () => {
  assert.deepEqual(texts(["gist", "edit", "abc123", "--filename", "a.md", "local.md", "--desc", "D"]), [
    ["the description of this gist", "D"],
    ["the contents of this gist, from local.md", "From local.md"],
  ]);
  assert.deepEqual(texts(["gist", "edit", "abc123", "-a", "new.md", "-r", "old.md"]), [
    ["the contents of this gist, from new.md", "From new.md"],
  ]);
  // Given a file, --add only names it in the gist.
  assert.deepEqual(texts(["gist", "edit", "abc123", "--add", "new.md", "-"]), [
    ["the contents of this gist", "From -"],
  ]);
  assert.deepEqual(texts(["gist", "edit", "abc123", "--filename", "a.md"]), []);
});

test("parseGh reads a label's name and description, past its color and switches", () => {
  assert.deepEqual(texts(["label", "create", "-c", "ff0000", "-f", "bug", "--description", "D"]), [
    ["the name of this label", "bug"],
    ["the description of this label", "D"],
  ]);
  assert.deepEqual(texts(["label", "create", "--color=ff0000", "bug", "-dD"]), [
    ["the name of this label", "bug"],
    ["the description of this label", "D"],
  ]);
  // The name a label has now isn't checked, so a leaked one can be renamed.
  assert.deepEqual(texts(["label", "edit", "old", "--color", "00ff00", "-n", "new", "-d", "D"]), [
    ["the name of this label", "new"],
    ["the description of this label", "D"],
  ]);
  assert.deepEqual(texts(["label", "edit", "old", "--color", "00ff00"]), []);
});

test("parseGh reads a repository's description", () => {
  for (const command of ["create", "new", "edit"]) {
    assert.deepEqual(texts(["repo", command, "example/repo", "--public", "-d", "D", "-c"]), [
      ["the description of this repository", "D"],
    ]);
  }
  assert.deepEqual(texts(["repo", "edit", "--description=D", "--homepage", "https://example.com"]), [
    ["the description of this repository", "D"],
  ]);
});

test("parseGh reads the name a repository is created or renamed to, past the flags that take a value", () => {
  for (const command of ["create", "new"]) {
    assert.deepEqual(names(["repo", command, "-h", "https://example.com", "-p", "example/template", "example/repo"]), [
      ["the name of this repository", "example/repo"],
    ]);
  }
  assert.deepEqual(names(["repo", "create", "--source=.", "-r", "upstream", "--push", "-cl", "mit", "repo"]), [
    ["the name of this repository", "repo"],
  ]);
  assert.deepEqual(names(["repo", "create"]), []);
  // The repository it renames isn't checked, so a leaked name can be renamed away.
  assert.deepEqual(names(["repo", "rename", "-R", "example/old", "-y", "new"]), [["the name of this repository", "new"]]);
  assert.deepEqual(names(["repo", "rename", "-yR", "example/old", "new"]), [["the name of this repository", "new"]]);
  assert.deepEqual(names(["repo", "edit", "example/repo", "--default-branch", "main"]), []);
});

test("parseGh stops at --, and leaves every other command alone", () => {
  assert.deepEqual(parseGh(["pr", "comment", "5", "--", "--body", "B"])?.body, []);
  assert.equal(parseGh(["api", "repos/example/repo/issues", "-f", "body=B"]), undefined);
  assert.equal(parseGh(["issue", "list", "--search", "B"]), undefined);
  assert.equal(parseGh(["release", "list", "--limit", "5"]), undefined);
  assert.equal(parseGh(["gist", "view", "abc123"]), undefined);
  assert.equal(parseGh(["label", "delete", "bug"]), undefined);
  assert.equal(parseGh(["repo", "view", "example/repo"]), undefined);
  assert.equal(parseGh([]), undefined);
});

test("a posting command's destination is what it names, or what gh picks", () => {
  const to = (command: string) => parseGh(command.split(" "))?.to;
  const url = "https://github.com/example-org/example";
  for (const command of ["pr create -t T", "issue comment 4 -b B", "release create v1", "label create bug", "pr comment -b B", `issue create -b ${url}/issues/4`]) {
    assert.deepEqual(to(command), { from: "gh" }, command);
  }
  for (const flag of ["-R a/b", "-Ra/b", "-R=a/b", "--repo a/b", "--repo=a/b"]) {
    assert.deepEqual(to(`issue create ${flag} -t T`), { repos: ["a/b"] }, flag);
    assert.deepEqual(to(`${flag} pr comment 4 -b B`), { repos: ["a/b"] }, flag);
  }
  // The last one counts for gh, and every one has to match here.
  assert.deepEqual(to("issue create -R a/b -R c/d"), { repos: ["a/b", "c/d"] });
  assert.deepEqual(to("issue create -t T -R"), { repos: [""] });
  // An issue's or pull request's URL names its repository, whatever --repo says.
  assert.deepEqual(to(`issue comment ${url}/issues/4 -b B`), { repos: [url] });
  assert.deepEqual(to(`pr edit ${url}/pull/4#top -t T -R a/b`), { repos: ["a/b", url] });
  assert.deepEqual(to(`pr comment ${url}/tree/main -b B`), { repos: [""] });
  assert.deepEqual(to(`pr comment ftp://github.com/a/b/pull/4 -b B`), { repos: [""] });
  // With other arguments beside it, it may be a flag's value.
  assert.equal(to(`issue edit 4 --unknown ${url}/issues/4 -t T`), undefined);
  // A release's tag or a label's name is never a destination.
  assert.deepEqual(to(`label create ${url}/issues/4`), { from: "gh" });
  assert.deepEqual(to(`release create ${url}/issues/4`), { from: "gh" });
  assert.deepEqual(to(`label edit ${url}/issues/4 -d D`), { from: "gh" });
  // Creating takes no URL, so one there is the value of a flag this doesn't know.
  assert.deepEqual(to(`issue create --unknown ${url}/issues/4 -t T`), { from: "gh" });
  for (const command of ["gist create a.md", "repo create a/b", "repo edit -d D", "repo rename x"]) {
    const post = parseGh(command.split(" "));
    assert.ok(post, command);
    assert.equal(post.to, undefined, command);
  }
});
