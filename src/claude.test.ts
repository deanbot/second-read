import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { bashPosts, isGithubTool, listedPosts, mcpPosts } from "./claude.ts";
import { UNKNOWN } from "./shell.ts";

const scratch = mkdtempSync(join(tmpdir(), "second-read-claude-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const home = join(scratch, "home");
const repo = join(scratch, "repo");
mkdirSync(join(repo, "sub"), { recursive: true });
writeFileSync(join(repo, "sub", "body.md"), "From a file.\n");

const texts = (command: string) => bashPosts(command, repo, home).map((p) => [p.where, p.text]);

test("bashPosts reads gh issue and pr posts as the shim does", () => {
  assert.deepEqual(texts(`gh pr create --title "Add a flag" --body "$(cat <<'EOF'\nBody text.\nEOF\n)"`), [
    ["the title of this pull request", "Add a flag"],
    ["the body of this pull request", "Body text."],
  ]);
  assert.deepEqual(texts(`gh issue comment 4 --body-file - <<'EOF'\nOn stdin.\nEOF`), [
    ["the body of this comment", "On stdin.\n"],
  ]);
  assert.deepEqual(texts(`gh pr review 5 --approve`), []);
  assert.deepEqual(texts(`gh issue list --search "anything"`), []);
});

test("bashPosts reads gh release, gist, label and repo posts as the shim does", () => {
  assert.deepEqual(texts(`gh release create v1 -t "Version 1" --notes-file - <<'EOF'\nNotes.\nEOF`), [
    ["the tag of this release", "v1"],
    ["the title of this release", "Version 1"],
    ["the notes of this release", "Notes.\n"],
  ]);
  assert.deepEqual(texts(`gh gist create sub/body.md --desc "A gist"`), [
    ["the file name of this gist", "body.md"],
    ["the description of this gist", "A gist"],
    ["the contents of this gist, from sub/body.md", "From a file.\n"],
  ]);
  assert.deepEqual(texts(`echo "Piped." | gh gist create`), [["the contents of this gist", "Piped.\n"]]);
  assert.ok(texts(`gh gist create`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`cat notes.md | gh gist create`)[0]?.[1]?.includes(UNKNOWN));
  assert.deepEqual(texts(`gh gist edit abc123 -f body.md sub/body.md`), [
    ["the contents of this gist, from sub/body.md", "From a file.\n"],
  ]);
  assert.deepEqual(texts(`gh label create bug --color ff0000 -d "Something's broken"`), [
    ["the name of this label", "bug"],
    ["the description of this label", "Something's broken"],
  ]);
  assert.deepEqual(texts(`gh repo edit --description "A tool"`), [["the description of this repository", "A tool"]]);
});

test("bashPosts reads the names a gh post gives, marked to be checked as names", () => {
  const names = (command: string) =>
    bashPosts(command, repo, home).map((p) => [p.where, p.text, p.name ?? false]);
  assert.deepEqual(names(`gh repo create -d "A tool" example/repo`), [
    ["the name of this repository", "example/repo", true],
    ["the description of this repository", "A tool", false],
  ]);
  assert.deepEqual(names(`gh release create v1 -dt "Version 1"`), [
    ["the tag of this release", "v1", true],
    ["the title of this release", "Version 1", false],
  ]);
  assert.deepEqual(names(`gh gist create sub/body.md`), [
    ["the file name of this gist", "body.md", true],
    ["the contents of this gist, from sub/body.md", "From a file.\n", false],
  ]);
  // A "#" inside a word starts a label, not a comment.
  assert.deepEqual(names(`gh release upload v1 dist/app.tgz#App dist/notes.txt 'dist/a.zip#For Linux'`), [
    ["the file name of an asset of this release", "app.tgz", true],
    ["the file name of an asset of this release", "notes.txt", true],
    ["the file name of an asset of this release", "a.zip", true],
    ["the label of an asset of this release", "App", false],
    ["the label of an asset of this release", "For Linux", false],
  ]);
});

test("bashPosts reads a merge commit's author email", () => {
  assert.deepEqual(texts(`gh pr merge 5 --squash -A someone@example.com`), [
    ["the author email of this merge commit", "someone@example.com"],
  ]);
  assert.deepEqual(texts(`gh pr merge 5 -sA someone@example.com --subject "Subject"`), [
    ["the subject of this merge commit", "Subject"],
    ["the author email of this merge commit", "someone@example.com"],
  ]);
});

test("bashPosts marks an asset gh or the shell expands as a glob, and one the shell fills in, as unknown", () => {
  // The shell's glob, in a call that posts, is a word the shell fills in.
  assert.equal(bashPosts(`gh release create v1 dist/*.tgz`, repo, home)[0]?.unreadWord, "dist/*.tgz");
  for (const command of [
    `gh release upload v1 'dist/*.tgz'`,
    `gh release upload v1 "$DIR"/app.tgz`,
    `gh release upload v1 "dist/app.tgz#$LABEL"`,
    `gh release upload v1 "$(ls dist/x)"`,
  ]) {
    const [asset] = texts(command).filter(([where]) => where?.includes("asset"));
    assert.ok(asset?.[1]?.includes(UNKNOWN), command);
  }
  // gh never expands a labeled asset.
  assert.deepEqual(texts(`gh release upload v1 'dist/*.tgz#All of them'`), [
    ["the file name of an asset of this release", "*.tgz"],
    ["the label of an asset of this release", "All of them"],
  ]);
});

test("bashPosts reads a body file from the folder the command runs in", () => {
  const [post] = bashPosts(`cd sub && gh pr comment 5 -F body.md`, repo, home);
  assert.equal(post?.text, "From a file.\n");
  assert.equal(post?.cwd, join(repo, "sub"));
  assert.equal(bashPosts(`git -C sub commit -F body.md`, repo, home)[0]?.text, "From a file.\n");
});

test("a body file that isn't a regular file it can open is unknown text, and a link to a regular file is read", async () => {
  const at = join(scratch, "kinds");
  mkdirSync(at);
  assert.equal(spawnSync("mkfifo", [join(at, "pipe")]).status, 0);
  symlinkSync(join(at, "pipe"), join(at, "to-pipe"));
  symlinkSync(join(repo, "sub", "body.md"), join(at, "to-file"));
  symlinkSync(join(at, "gone"), join(at, "to-nothing"));
  writeFileSync(join(at, "closed"), "x", { mode: 0o000 });
  const server = createServer();
  await new Promise<void>((done) => server.listen(join(at, "socket"), done));
  try {
    for (const file of [
      "pipe", "to-pipe", "socket", ".", "missing.md", "to-nothing", "to-file/x", "/dev/null", "/dev/zero",
      ...(process.getuid?.() === 0 ? [] : ["closed"]),
    ]) {
      for (const command of [
        `gh pr comment 5 -F ${file}`, `gh pr comment 5 -F - < ${file}`, `git commit -F ${file}`, `gh api repos/o/r/issues --input ${file}`,
        `gh api repos/o/r/issues -F body=@${file}`, `gh gist create ${file}`,
      ]) {
        const found = bashPosts(command, at, home).map((p) => p.text);
        assert.ok(found.some((text) => text.includes(`${file}, which isn't a regular file it can open`)), command);
      }
    }
  } finally {
    server.close();
  }
  assert.equal(bashPosts("gh pr comment 5 -F to-file", at, home)[0]?.text, "From a file.\n");
  // A file the command writes first is read as what it writes.
  assert.equal(bashPosts("echo hi > missing.md; gh pr comment 5 -F missing.md", at, home)[0]?.text, "hi\n");
});

test("a word bash can split into options is refused in a git or gh call that posts", () => {
  const refused = (command: string) => bashPosts(command, repo, home)[0]?.unreadWord;
  for (const [command, word] of [
    ["git commit $X", "$X"],
    ["git commit -m M $X", "$X"],
    ["git commit -m M a$X", "a$X"],
    ["git commit --date=$X -m M", "--date=$X"],
    ["git -C $X commit -m M", "$X"],
    ["git tag -m M $(git describe)", "$(git describe)"],
    ["git commit -m M `cat files`", "`cat files`"],
    ["git commit $(echo -m M)", "-m M"],
    ["git commit -m -- $X", "$X"],
    ["git commit -m M $X -- a", "$X"],
    ['git commit -m M "a"$X', "a$X"],
    ["git commit -m M ${X:-a}", "${X:-a}"],
    ["git commit -m M $1", "$1"],
    ["gh pr comment 5 --body M $X", "$X"],
    ["gh pr comment $PR $X --body M", "$PR"],
    ["gh pr comment $PR -R $PR --body M", "$PR"],
    ["gh pr comment $(cat pr) --body M", "$(cat pr)"],
    ["gh pr comment a$PR --body M", "a$PR"],
    ["gh pr comment ${PR:-5} --body M", "${PR:-5}"],
    ["gh pr create --title T --body B $X", "$X"],
    ["gh pr create --title T --body B --base $X", "$X"],
    ["gh release create $TAG --notes N", "$TAG"],
    ["gh label create $NAME", "$NAME"],
    ["gh api repos/$O/r/issues -f title=T", "repos/$O/r/issues"],
    ["gh api repos/o/r/issues $X", "$X"],
    ["gh api repos/o/r/issues -X POST $X", "$X"],
    ["gh api --jq .x repos/o/r/issues $X", "$X"],
    ["gh api --paginate repos/o/r/issues $X", "$X"],
    ["gh api -X $M repos/o/r/issues", "$M"],
    ["gh api graphql -f query='query { viewer { login } }' -F n=$N", "n=$N"],
    ["xargs gh api", "the arguments xargs adds"],
    ["git commit -m M --unified -- $X", "$X"],
    ["git commit -m M -U -- $X", "$X"],
    ["git commit -am -- $X", "$X"],
    ["git commit --message -- $X", "$X"],
    ["gh pr comment 5 --body M --edit-last -- $X", "$X"],
    ["sudo -u $U git commit -m M", "$U"],
    ["timeout $T gh pr comment 5 --body M", "$T"],
    ["nice -n $N env git tag -m M v1", "$N"],
    ["flock $F gh api repos/o/r/issues -f title=T", "$F"],
    ["xargs gh pr comment 5 --body M", "the arguments xargs adds"],
    ["xargs gh pr comment --body M", "the arguments xargs adds"],
    ["xargs -n 2 git commit -m M", "the arguments xargs adds"],
    ["set -A a -- --body M; gh pr comment $a", "$a"],
    ["read -A a; gh pr comment $a --body M", "$a"],
    ["read -r -a a; gh pr comment $a --body M", "$a"],
    ["builtin read -aa; gh pr comment $a --body M", "$a"],
    ["xargs -J % git commit -m M %", "the arguments xargs adds"],
    ["xargs -J % gh pr comment % --body M", "the arguments xargs adds"],
    ["xargs -L 1 gh pr comment --body M", "the arguments xargs adds"],
    ["xargs -n 1 -L 1 gh pr comment --body M", "the arguments xargs adds"],
    ["xargs -n 1 git commit -m M", "the argument xargs adds"],
    ["xargs -n 1 gh pr comment 5 --body M", "the argument xargs adds"],
    ["xargs -n 1 gh pr create --title T --body M", "the argument xargs adds"],
    ["xargs -I{} git commit -m M {}", "the argument xargs adds"],
    ["xargs -I{} git commit -m M {}x", "the argument xargs addsx"],
    ["xargs -I{} gh pr comment {} {} --body M", "the argument xargs adds"],
    ["xargs -I{} -n 2 git commit -m M", "the arguments xargs adds"],
    ["mapfile -t a; gh pr comment $a --body M", "$a"],
  ] as const) {
    assert.equal(refused(command), word, command);
  }
  for (const command of [
    'git commit -m M "$X"', "git commit -m M -- $FILES", "git commit -m M --no-verify -- $F", "git commit -m M -a -- $F", "git commit -m M -S -- $F",
    "git commit -m M --amend --no-edit -- $F", "git commit -qam M --date=now -- $F", "git commit -m M -va -- $F", "git commit -mM -- $F",
    'git commit -m M --date="$D"', 'git commit -m M -S"$KEY"', 'sudo -u "$U" git commit -m M', 'git -C "$X" commit -m M', "git commit -m M $((1 + 2))", "X=$Y git commit -m M", "git commit -m M $'a b'",
    "git commit -m M > $LOG", "set -- a; git commit -m M", "xargs git commit -m M --", "xargs -I{} git commit -m M a{}",
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
  for (const command of [
    "gh pr comment $PR --body M", "gh pr comment --body M ${PR}", "gh issue comment $1 -b M", "gh pr review --approve $PR -b M",
    'gh pr comment "$(cat pr)" --body M', 'gh pr comment 5 -R "$REPO" -b M', "read -r PR; gh pr comment $PR -b M", "set -e; gh pr comment $PR -b M", "set -- PR; gh pr comment $PR -b M",
    "xargs -n 1 gh pr comment -b M", "xargs -I{} gh pr comment {} -b M", "xargs -n1 -I% gh issue comment % -b M", "xargs -I{} -n 1 gh pr comment {} -b M",
  ]) {
    assert.equal(texts(command).find(([where]) => where?.includes("body"))?.[1], "M", command);
    assert.equal(refused(command), undefined, command);
  }
  for (const command of [
    "git log $X", "git add $FILES", "gh pr view $PR --json $F", "gh api repos/$O/$R/pulls/$N", "gh api $URL", "gh api --jq .x repos/o/r/pulls/$N", "gh api -X GET repos/o/r/pulls/$N",
    "gh api -iX GET repos/o/r/pulls/$N", "xargs -n 1 gh api", "xargs -I{} gh api repos/o/r/pulls/{}", "timeout $T git log", "sudo -u $U gh pr view 5",
    "timeout $T gh api repos/o/r/pulls",
    "gh api graphql -f query='query { viewer { login } }' -F \"n=$N\"",
    "gh run view $(cat id)", "xargs gh pr view",
  ]) {
    assert.deepEqual(bashPosts(command, repo, home), [], command);
  }
});

test("a word echo prints that the shell fills in is named in the post it's piped to", () => {
  assert.match(texts("echo Note: $X | gh pr comment 5 -F -")[0]?.[1] ?? "", /^Note: \u{E000}\$X/u);
});

test("a word that assigns one element of an array is read as a command name the shell fills in", () => {
  assert.equal(bashPosts("a[1]=--body; gh pr comment $a --body M", repo, home)[0]?.unreadName, "a[1]=--body");
});

test("a gh api field whose key the shell fills in is unknown text", () => {
  for (const field of ['-f "$F"', '-F "$F"', '--raw-field "$F"', '--field="$F"', '"-f$F"', '-f "$F=a"', '-f "a$F"', '-f "${F:-a=b}"']) {
    for (const endpoint of ["repos/o/r/issues", "graphql -f query='query { viewer { login } }'"]) {
      const command = `gh api ${endpoint} ${field}`;
      const found = texts(command).filter(([where]) => where?.startsWith("a field of"));
      assert.equal(found.length, 1, command);
      assert.ok(found[0]![1]!.includes(UNKNOWN), command);
    }
  }
  assert.deepEqual(texts('gh api repos/o/r/issues -f owner="$O" -f title=T').map(([, text]) => text), ["T"]);
  assert.deepEqual(texts("gh api -X GET search/issues -f \"$F\""), []);
});

test("a shortened long option of git commit or git tag is read as the one option it fits", () => {
  const commit = "this commit message", tag = "this tag message";
  for (const [command, expected] of [
    ["git commit --mess=M", [[commit, "M"]]],
    ["git commit --mess M", [[commit, "M"]]],
    ["git commit --m M", [[commit, "M"]]],
    ["git commit --fil sub/body.md", [[`${commit}, from sub/body.md`, "From a file.\n"]]],
    ["git commit --fil=sub/body.md", [[`${commit}, from sub/body.md`, "From a file.\n"]]],
    ["git commit -m M --trail T", [[commit, "M"], [`a trailer of ${commit}`, "T"]]],
    ["git commit -m M --trail=T", [[commit, "M"], [`a trailer of ${commit}`, "T"]]],
    ["git tag v1 --mess M", [[tag, "M"]]],
    ["git tag v1 --mess=M", [[tag, "M"]]],
    ["git tag v1 --fi sub/body.md", [[`${tag}, from sub/body.md`, "From a file.\n"]]],
    ["git tag v1 -m M --tr T", [[tag, "M"], [`a trailer of ${tag}`, "T"]]],
    // The value of a shortened option is no option, and a switch takes none.
    ["git commit --auth --fil --mess M", [[commit, "M"]]],
    ["git commit --auth --zzz --mess M", [[commit, "M"]]],
    ["git commit -Sm --mess M", [[commit, "M"]]],
    ["git tag v1 --no-contains --zzz --mess M", [[tag, "M"]]],
    ["git commit --amen --mess M", [[commit, "M"]]],
    ["git commit --no-mess --mess M", [[commit, "M"]]],
    ["git commit --no-edit --all --mess M", [[commit, "M"]]],
    ["git commit --unif 3 --mess M", [[commit, "M"]]],
    // A value, and a path after --, is left as it's written.
    ["git commit -m --mess", [[commit, "--mess"]]],
    ["git commit -am --zzz", [[commit, "--zzz"]]],
    ["git commit -m M -- --zzz", [[commit, "M"]]],
    ["git commit --mess=M --amen -- $F", [[commit, "M"]]],
    ["git -c commit.gpgsign=false commit --mess M", [[commit, "M"]]],
    ["git commit --no-no-verify --no-no-post --mess M", [[commit, "M"]]],
    ["git tag v1 --with HEAD -m M", [[tag, "M"]]],
    ["git tag v1 --without --zzz -m M", [[tag, "M"]]],
  ] as const) {
    assert.deepEqual(texts(command), expected, command);
  }
  for (const [command, option] of [
    ["git commit --a -m M", "--a"],
    ["git commit --re=x -m M", "--re"],
    ["git commit --zzz -m M", "--zzz"],
    ["git tag --s -m M", "--s"],
    ["git commit --allow-emp -m M", "--allow-emp"],
  ] as const) {
    const posts = bashPosts(command, repo, home);
    assert.deepEqual(posts.map((p) => p.unreadOption), [option], command);
  }
  // A word the shell fills in is named as it's written.
  assert.equal(bashPosts("git commit --mess=$X", repo, home)[0]?.unreadWord, "--mess=$X");
  // gh takes only full names, and another git command's options aren't read.
  assert.deepEqual(texts("gh pr comment 5 --bod B --body M"), [["the body of this comment", "M"]]);
  assert.deepEqual(texts("git log --on"), []);
});

test("a -C value that equals a later word isn't read as that word", () => {
  const commit = "this commit message", tag = "this tag message";
  for (const [command, expected] of [
    ["git -C commit --no-pager commit -m M", [[commit, "M"]]],
    ["git -C commit --no-pager commit --mess M", [[commit, "M"]]],
    ["git -C tag --git-dir=x tag v1 -m M", [[tag, "M"]]],
    ["git -C tag -C -- tag v1 --mess M", [[tag, "M"]]],
  ] as const) {
    assert.deepEqual(texts(command), expected, command);
  }
});

test("the value of --attr-source and --shallow-file before the command is read past", () => {
  for (const command of [
    "git --attr-source HEAD commit -m M",
    "git --attr-source=HEAD commit -m M",
    "git --shallow-file F commit -m M",
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
});

test("a word after -- is read in a tag's call too", () => {
  assert.deepEqual(texts("git tag -m M -f -- $V"), [["this tag message", "M"]]);
  assert.equal(bashPosts("git tag -m M --sort -- $V", repo, home)[0]?.unreadWord, "$V");
});

test("a word with a filled-in part that starts with - is refused in a call that posts, quoted or not", () => {
  for (const [command, word] of [
    ['git commit -m M "-$X"', "-$X"],
    ['git commit -m M "--$X"', "--$X"],
    ['git commit -m M "--$X=a"', "--$X=a"],
    ['git commit -m M -a"$X"', "-a$X"],
    ['git "-$X" commit -m M', "-$X"],
    ["git commit -m M -$X", "-$X"],
    ['gh pr comment 5 --body M "-$X"', "-$X"],
    ['gh api repos/o/r/issues "-$X"', "-$X"],
    ["xargs -I{} gh pr create --title T --body B -{}", "-the argument xargs adds"],
    ["xargs -I{} git commit -m M --{}", "--the argument xargs adds"],
  ] as const) {
    const [post] = bashPosts(command, repo, home);
    assert.equal(post?.unreadWord, word, command);
    assert.equal(post?.quotable, false, command);
  }
  // The option's value may be filled in, where that's no text it posts, and after -- no word is an option.
  for (const command of ['gh pr comment 5 -R"$REPO" -b M', 'gh pr comment 5 --repo="$REPO" -b M', 'git commit -m M -- "-$X"']) {
    assert.equal(bashPosts(command, repo, home)[0]?.text, "M", command);
  }
});

test("a body file too large to read, and one whose path starts with ~, say so", () => {
  const large = join(scratch, "large.md");
  writeFileSync(large, "");
  truncateSync(large, 3 * 2 ** 30);
  assert.match(texts(`gh pr comment 5 -F ${large}`)[0]![1]!, /large\.md, which is too large to read/);
  assert.match(texts("gh pr comment 5 -F ~/body.md")[0]![1]!, /~\/body\.md, whose ~ the shell may fill in/);
});

test("a relative file isn't known in a folder a wrapper, git -C or chdir gives", () => {
  for (const command of [
    'git -C "$X" commit -F sub/body.md', 'git -C sub -C "$X" commit -F body.md', "env -C sub git commit -F body.md", 'env -C "$X" gh pr comment 5 -F sub/body.md',
    "env --chdir=sub gh pr comment 5 -F sub/body.md", "sudo -D sub gh pr comment 5 -F sub/body.md", 'chdir "$X"; gh pr comment 5 -F sub/body.md',
    "env -C sub sh -c 'gh pr comment 5 -F sub/body.md'",
    "chdir sub; gh pr comment 5 -F body.md", "builtin chdir sub; gh pr comment 5 -F body.md", "chdir /; gh pr comment 5 -F sub/body.md",
    "env -C sub find . -exec gh pr comment 5 -F sub/body.md \\;", "sudo -D sub find . -exec git commit -F sub/body.md \\;",
  ]) {
    const [post] = bashPosts(command, repo, home);
    assert.ok(post?.text.includes(UNKNOWN), command);
    assert.equal(post?.unsure, true, command);
  }
  const full = join(repo, "sub", "body.md");
  for (const command of [
    `git -C "$X" commit -F ${full}`, `git -C "$X" -C ${repo} commit -F sub/body.md`, `env -C sub gh pr comment 5 -F ${full}`, `chdir sub; gh pr comment 5 -F ${full}`,
    "find . -exec gh pr comment 5 -F sub/body.md \\;", "cd sub; gh pr comment 5 -F body.md",
    "sudo -u x gh pr comment 5 -F sub/body.md",
  ]) {
    assert.equal(bashPosts(command, repo, home)[0]?.text, "From a file.\n", command);
  }
});

test("bashPosts reads gh api fields and bodies that post, and leaves reads alone", () => {
  assert.deepEqual(texts(`gh api repos/example/repo/pulls/7/comments -X POST -f body="Inline reply" -F in_reply_to=12`), [
    ["the body field of gh api repos/example/repo/pulls/7/comments", "Inline reply"],
    ["the in_reply_to field of gh api repos/example/repo/pulls/7/comments", "12"],
  ]);
  assert.equal(bashPosts(`gh api repos/{owner}/{repo}/issues/3/comments -f body=x`, repo, home)[0]?.kind, "comment");
  assert.deepEqual(texts(`gh api repos/example/repo/issues -F title=T -F body=@sub/body.md -f owner=example`), [
    ["the title field of gh api repos/example/repo/issues", "T"],
    ["the body field of gh api repos/example/repo/issues", "From a file.\n"],
  ]);
  assert.deepEqual(texts(`gh api repos/example/repo/issues/3/comments --input - <<'EOF'\n{"body": "JSON body", "n": [1, "two"]}\nEOF`), [
    ["body in the body of gh api repos/example/repo/issues/3/comments", "JSON body"],
    ["n[1] in the body of gh api repos/example/repo/issues/3/comments", "two"],
  ]);
  assert.deepEqual(texts(`gh api repos/example/repo/pulls/7/comments`), []);
  // Grouped short flags: -i is a switch, and the flag after it takes the rest or the next argument.
  assert.deepEqual(texts(`gh api repos/example/repo/issues -if body="Grouped"`), [
    ["the body field of gh api repos/example/repo/issues", "Grouped"],
  ]);
  assert.deepEqual(texts(`gh api repos/example/repo/issues -ifbody="Joined" -iX GET`), []);
  assert.deepEqual(texts(`gh api repos/example/repo/issues -iq .body`), []);
  assert.deepEqual(texts(`gh api search/issues -X GET -f q="anything"`), []);
  assert.deepEqual(texts(`gh api graphql -f query='query { viewer { login } }'`), []);
  assert.equal(texts(`gh api graphql -f query='mutation { addComment(input: {body: "x"}) { clientMutationId } }'`).length, 1);
});

test("bashPosts reads git commit and tag messages", () => {
  assert.deepEqual(texts(`git commit -am "Subject" -m "Body paragraph." --trailer "Refs: #3"`), [
    ["this commit message", "Subject\n\nBody paragraph."],
    ["a trailer of this commit message", "Refs: #3"],
  ]);
  assert.deepEqual(texts(`git -c core.editor=true commit --message="Joined"`), [["this commit message", "Joined"]]);
  assert.deepEqual(texts(`git commit -S -m "Signed"`), [["this commit message", "Signed"]]);
  assert.deepEqual(texts(`git tag -a v1 -m "Release notes"`), [["this tag message", "Release notes"]]);
  assert.deepEqual(texts(`git commit --amend --no-edit && git push origin HEAD`), []);
});

test("bashPosts finds posts behind wrappers, assignments and sh -c", () => {
  assert.equal(texts(`GH_PAGER= env -u X command gh pr comment 1 -b "Wrapped"`)[0]?.[1], "Wrapped");
  assert.equal(texts(`bash -c 'gh pr comment 1 -b "Inner"'`)[0]?.[1], "Inner");
  assert.equal(texts(`/opt/example/bin/gh pr comment 1 -b "By path"`)[0]?.[1], "By path");
  assert.equal(texts(`sudo gh pr comment 1 -b "Sudo"`)[0]?.[1], "Sudo");
  assert.equal(texts(`sudo -E -u someone -- env X=1 gh pr comment 1 -b "Past options"`)[0]?.[1], "Past options");
});

test("bashPosts finds the git commit behind a wrapper, whichever way its options' values are given", () => {
  const message = [["this commit message", "Behind"]];
  for (const command of [
    // A value-taking letter at the end of a cluster takes the next word.
    `env -iC ../other git commit -m "Behind"`,
    `env -0u NAME git commit -m "Behind"`,
    `sudo -nu someone git commit -m "Behind"`,
    `sudo -ED ../other git commit -m "Behind"`,
    // A value-taking long option takes the next word, in full or by a prefix that names only one.
    `env --chdir ../other git commit -m "Behind"`,
    `env --unset NAME git commit -m "Behind"`,
    `env --argv0 name git commit -m "Behind"`,
    `env --chd ../other git commit -m "Behind"`,
    `sudo --chdir ../other git commit -m "Behind"`,
    `sudo --user someone git commit -m "Behind"`,
    `sudo --group staff --close-from 3 --prompt x git commit -m "Behind"`,
    `sudo --role r --type t --other-user u --host h --chroot / --command-timeout 5 git commit -m "Behind"`,
    `/usr/bin/time --output out.txt --format %e git commit -m "Behind"`,
    `/usr/bin/env -iC ../other git commit -m "Behind"`,
    `exec -a name git commit -m "Behind"`,
    // Values given after "=", and options that take none, as before.
    `env --chdir=../other --ignore-environment - NAME=1 git commit -m "Behind"`,
    `sudo --preserve-env=PATH --login -- git commit -m "Behind"`,
    `env --default-signal git commit -m "Behind"`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  assert.deepEqual(texts(`echo 5 | xargs --max-args 1 gh pr comment --body "Known text"`), [
    ["the body of this comment", "Known text"],
  ]);
  assert.ok(texts(`xargs --replace gh pr comment 5 --body "Note: {}"`)[0]?.[1]?.includes(UNKNOWN));
});

test("bashPosts finds the git commit behind more wrappers, bash's time and a name in another case", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    `nice git commit -m M`,
    `nice -n 5 git commit -m M`,
    `nice -10 git commit -m M`,
    `nice --adjustment 5 git commit -m M`,
    `timeout 30 git commit -m M`,
    `timeout -k 5 -s TERM 1m git commit -m M`,
    `timeout --kill-after 5 --signal=KILL 30 git commit -m M`,
    `stdbuf -oL -e 0 git commit -m M`,
    `stdbuf --output L git commit -m M`,
    `caffeinate -i -t 60 git commit -m M`,
    `doas -u root git commit -m M`,
    `doas -n git commit -m M`,
    `setsid -f git commit -m M`,
    `ionice -c 3 git commit -m M`,
    `ionice --class 2 --classdata 7 git commit -m M`,
    `flock /tmp/example.lock git commit -m M`,
    `flock -w 5 /tmp/example.lock git commit -m M`,
    `flock -n /tmp/example.lock -c 'git commit -m M'`,
    `flock --command 'git commit -m M' /tmp/example.lock`,
    `script -q -c 'git commit -m M' /dev/null`,
    `script -q /dev/null git commit -m M`,
    `chronic git commit -m M`,
    `chronic -e git commit -m M`,
    `watch -n 5 git commit -m M`,
    `watch --interval 5 -x git commit -m M`,
    `watch -d 'git commit -m M'`,
    `time git commit -m M`,
    `time -p git commit -m M`,
    `time -p git commit -m M | cat`,
    `GIT commit -m M`,
    `Git.exe commit -m M`,
    `SUDO -u someone GIT commit -m M`,
    `$HOME/bin/git commit -m M`,
    `"$HOME"/bin/git commit -m M`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  assert.deepEqual(texts(`GH pr comment 1 -b "Body"`), [["the body of this comment", "Body"]]);
});

test("bashPosts reads a command whose name the shell fills in as one it can't read", () => {
  for (const command of [
    `$G commit -m M`,
    `\${G} commit -m M`,
    `$(which git) commit -m M`,
    `"$DIR"/$X commit -m M`,
    `sudo $G commit -m M`,
    `$G status`,
  ]) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]!.text.includes(UNKNOWN), command);
    assert.ok(posts[0]!.unreadName !== undefined, command);
  }
  // A name whose last part is written out is that command.
  assert.deepEqual(texts(`"$HOME"/bin/tool --flag`), []);
});

test("bashPosts reads a command word that is a glob or brace expansion as a name the shell fills in", () => {
  for (const [command, word] of [
    [`/bin/gi? commit -m M`, "/bin/gi?"],
    [`gi* commit -m M`, "gi*"],
    [`/bin/gi[t] commit -m M`, "/bin/gi[t]"],
    [`/b?n/git commit -m M`, "/b?n/git"],
    [`{git,commit} -m M`, "{git,commit}"],
    [`"$HOME"/bin/gi? commit -m M`, "$HOME/bin/gi?"],
    [`gi? status`, "gi?"],
    [`{ /bin/gi? commit -m M; }`, "/bin/gi?"],
    [`if /bin/gi? commit -m M; then :; fi`, "/bin/gi?"],
    // Behind a wrapper, and as a wrapper's own name.
    [`sudo /bin/gi? commit -m M`, "/bin/gi?"],
    [`env /bin/gi? commit -m M`, "/bin/gi?"],
    [`sudo -u someone env A=1 /bin/gi? commit -m M`, "/bin/gi?"],
    [`xargs /bin/gi? commit -m M`, "/bin/gi?"],
    [`/usr/bin/su?o git commit -m M`, "/usr/bin/su?o"],
    // Among a wrapper's options or arguments, where it may become several words, or none, ahead of the command.
    [`sudo -u a* git commit -m M`, "a*"],
    [`timeout 3* git commit -m M`, "3*"],
    [`env * commit -m M`, "*"],
    [`busybox s? -c 'git commit -m M'`, "s?"],
    // In a script a shell runs.
    [`bash -c '/bin/gi? commit -m M'`, "/bin/gi?"],
    // A brace expansion with a nested pair or a quoted } before its comma.
    [`{{x},git} commit -m M`, "{{x},git}"],
    [`{'}',git} commit -m M`, "{},git}"],
    [`/bin/{{x},git} commit -m M`, "/bin/{{x},git}"],
    [`sudo -u {{x},a} git commit -m M`, "{{x},a}"],
    [`sudo -u {'}',a} git commit -m M`, "{},a}"],
    // In git's or gh's options or subcommand words, or anywhere in a call that posts.
    [`git {commit,} -m M`, "{commit,}"],
    [`git c?mmit -m M`, "c?mmit"],
    [`git commit -[m] M`, "-[m]"],
    [`git -C src* commit -m M`, "src*"],
    [`git commit -m M src/*.ts`, "src/*.ts"],
    [`git tag *`, "*"],
    [`sudo git c?mmit -m M`, "c?mmit"],
    [`gh {pr,} comment 1 -b B`, "{pr,}"],
    [`gh pr comment 1 --bod[y] B`, "--bod[y]"],
    [`gh -R a/b* pr comment 1 -b B`, "a/b*"],
    [`gh pr comment 1 -b B x*`, "x*"],
    [`gh api repos/x/y/issues/1/comments -f body=x*`, "body=x*"],
    // A brace expansion anywhere in a git or gh call, since its alternatives can be options.
    [`gh pr comment 1 {--body,hi}`, "{--body,hi}"],
    [`gh api repos/o/r/issues {-XPOST,-fbody=hi}`, "{-XPOST,-fbody=hi}"],
    [`gh api {-XPOST,x} repos/o/r/issues`, "{-XPOST,x}"],
    [`git add src/{a,b}.ts`, "src/{a,b}.ts"],
    // Any glob in a gh call, since a file's name can read as an option.
    [`gh pr list --label bug*`, "bug*"],
    [`gh api repos/x/*/issues`, "repos/x/*/issues"],
    [`gh api repos/o/r/pulls?state=open`, "repos/o/r/pulls?state=open"],
  ] as const) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]!.text.includes(UNKNOWN), command);
    // A word of git's or gh's own is named as a word, not as the command's name.
    const named = /^(sudo )?g(it|h) /.test(command) ? posts[0]!.unreadWord : posts[0]!.unreadName;
    assert.equal(named, word, command);
  }
  // Quoted or escaped, the word is the name as written, and a glob among the arguments doesn't change it.
  for (const command of [`'gi?' commit -m M`, `gi\\? commit -m M`, `gi'?' commit -m M`, `"/bin/gi?" commit -m M`]) {
    assert.deepEqual(texts(command), [], command);
  }
  assert.deepEqual(texts(`git commit -m 'a*'`), [["this commit message", "a*"]]);
  // A glob among the operands of a git call that doesn't post is left alone.
  for (const command of [`sudo git add src/*.ts`, `git log -- src/*`, `git add src/?.ts`]) {
    assert.deepEqual(texts(command), [], command);
  }
  // An array assignment's words aren't a command, and a command substitution in one is still read.
  assert.deepEqual(texts(`files=(src/*.ts); git commit -m M`), [["this commit message", "M"]]);
  assert.deepEqual(texts(`arr+=(a*) && git commit -m M`), [["this commit message", "M"]]);
  // An append, with a part the shell fills in, is an assignment too, before a command or alone.
  assert.deepEqual(texts(`for f in *; do files+=("$f"); done; git commit -m M`), [["this commit message", "M"]]);
  for (const command of [`files+=("$f")`, `files+=($(ls))`, `A+=x`]) assert.deepEqual(texts(command), [], command);
  for (const command of [`x+=1 git commit -m M`, `x+=(a) git commit -m M`]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
  for (const command of [
    `x=($(git commit -m M))`,
    `x=(<(git commit -m M))`,
    `x=(>(git commit -m M))`,
    `x=(=(git commit -m M))`,
    `x=(a <(git commit -m M))`,
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
  // [, [[ and a lone { are commands and a group, not patterns.
  for (const command of [`[ -f x ] && git commit -m M`, `[[ -n x ]] && git commit -m M`, `{ git commit -m M; }`]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
});

test("bashPosts reads the commands in case items and function bodies, nested in each other, subshells and substitutions", () => {
  const commit = [["this commit message", "M"]];
  for (const command of [
    `case x in *) git commit -m M;; esac`,
    `case "$1" in\n  a|b) echo a ;;\n  (c)\n    git commit -m M\n    ;;\nesac`,
    `case x in a) true;& b) git commit -m M;;& c) :;| d) :;; esac`,
    `case x { a) git commit -m M;; }`,
    `case x in a) case y in b) git commit -m M;; esac;; esac`,
    `(case x in a) git commit -m M;; esac)`,
    `echo $(case x in a) git commit -m M;; esac)`,
    `f() { case x in a) git commit -m M;; esac; }`,
    `case x in a) f() { git commit -m M; };; esac`,
    `f() { git commit -m M; }; f`,
    `f () { git commit -m M; }`,
    `function f { git commit -m M; }`,
    `function f() { git commit -m M; }`,
    `f() ( git commit -m M )`,
    `f() { (git commit -m M); }`,
    `x=$(f() { git commit -m M; })`,
    `function { git commit -m M; }`,
    `() { git commit -m M; }`,
    `for f in *.ts; do case "$f" in *.ts) git commit -m M;; esac; done`,
    `sudo bash -c 'case x in a) git commit -m M;; esac'`,
  ]) {
    assert.deepEqual(texts(command), commit, command);
  }
  // Substitutions in a case's subject and patterns run first.
  assert.deepEqual(texts(`case $(git commit -m M) in $(gh pr comment 1 -b B)) :;; esac`), [
    ["this commit message", "M"],
    ["the body of this comment", "B"],
  ]);
});

test("bashPosts reads shell syntax the parser doesn't read as unread, and everyday loops and tests as before", () => {
  const syntax = (command: string) => bashPosts(command, repo, home).find((p) => p.unreadSyntax !== undefined);
  for (const [command, form] of [
    [`case x in a) git commit -m M`, "case x in a) git commit -m M"],
    [`case x a) git commit -m M;; esac`, "case x a) git commit -m M;; esac"],
    [`case x in a git commit -m M;; esac`, "case x in a git commit -m M;; esac"],
    [`coproc git commit -m M`, "coproc git commit"],
    [`coproc N { git commit -m M; }`, "coproc N {"],
    [`coproc N ( git commit -m M )`, "coproc N ("],
    [`repeat 3 git commit -m M`, "repeat 3 git"],
    [`foreach x (a b) git commit -m M; end`, "foreach x ("],
    [`{ :; } always { git commit -m M; }`, "} always {"],
    [`function f g { git commit -m M; }`, "function f g"],
    [`for x (a b) git commit -m M`, "for x ("],
    [`select x (a b) git commit -m M`, "select x ("],
    [`for ((i = 0; i < 1; i++)) git commit -m M`, "for ((…)) git"],
    [`if [[ -n x ]] git commit -m M`, "]] git"],
    [`while [[ -n x ]] { git commit -m M; }`, "]] {"],
    [`f() { coproc git commit -m M; }`, "coproc git commit"],
    [`(repeat 3 git commit -m M)`, "repeat 3 git"],
    [`bash -c 'coproc git commit -m M'`, "coproc git commit"],
  ] as const) {
    const post = syntax(command);
    assert.equal(post?.unreadSyntax, form, command);
    assert.ok(post.text.includes(UNKNOWN), command);
  }
  for (const command of [
    `for f in *.ts; do git commit -m M; done`,
    `for ((i = 0; i < 1; i++)); do git commit -m M; done`,
    `while read -r l; do git commit -m M; done < <(git log)`,
    `if [ -f x ]; then git commit -m M; fi`,
    `if [[ -n x ]]; then git commit -m M; fi`,
    `[[ $x =~ ^(a|b)$ ]] && git commit -m M`,
    `select x in a b; do git commit -m M; break; done`,
    `if (git commit -m M); then :; fi`,
    `time (git commit -m M)`,
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
});

test("bashPosts reads a command word with parentheses after its text as a name the shell fills in", () => {
  for (const [command, word] of [
    [`/bin/gi(t) commit -m M`, "/bin/gi(t)"],
    [`"/bin/gi"(t) commit -m M`, "/bin/gi(t)"],
    [`@(git) commit -m M`, "@(git)"],
    [`sudo /bin/gi(t) commit -m M`, "/bin/gi(t)"],
    [`sudo -u a(b) git commit -m M`, "a(b)"],
    [`busybox s(h) -c 'git commit -m M'`, "s(h)"],
    [`f() { /bin/gi(t) commit -m M; }`, "/bin/gi(t)"],
    [`case x in a) /bin/gi(t) commit -m M;; esac`, "/bin/gi(t)"],
  ] as const) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.equal(posts[0]!.unreadName, word, command);
  }
  // In git's or gh's words, as a word.
  assert.equal(bashPosts(`git commit -m M(x)`, repo, home)[0]?.unreadWord, "M(x)");
  assert.equal(bashPosts(`gh pr comment 1 -b B(x)`, repo, home)[0]?.unreadWord, "B(x)");
  assert.deepEqual(texts(`git commit -m 'M(x)'`), [["this commit message", "M(x)"]]);
});

test("bashPosts reads a cd in a compound command as holding to its end, and the folder after it as not known", () => {
  const commit = (command: string) => {
    const post = bashPosts(command, repo, home).find((p) => p.text === "M");
    return [post?.cwd, post?.message];
  };
  assert.deepEqual(commit(`cd "$X"; git commit -m M`), [repo, undefined]);
  for (const command of [
    `f() { cd /elsewhere; }; git commit -m M`,
    `f() { cd /elsewhere; }; f; git commit -m M`,
    `function f { cd /elsewhere; }; git commit -m M`,
    `f() {\n  cd /elsewhere\n}\ngit commit -m M`,
    `f() { cd /elsewhere }; git commit -m M`,
    `f() cd /elsewhere; git commit -m M`,
    `f() if a; then cd /elsewhere; fi; git commit -m M`,
    `case x in b) cd /elsewhere;; esac; git commit -m M`,
    `case x in\n  b)\n    cd /elsewhere\n    ;;\nesac\ngit commit -m M`,
    `case x in b) cd /elsewhere;; c) git commit -m M;; esac`,
    `{ cd /elsewhere; }; git commit -m M`,
    `(a; { cd /elsewhere; }; git commit -m M)`,
    // A function's body runs where it's called, so a cd after it counts too.
    `f() { git commit -m M; }; cd /elsewhere; f`,
  ]) {
    assert.deepEqual(commit(command), [repo, undefined], command);
  }
  // To the end of its own, the cd holds.
  assert.deepEqual(commit(`(cd /elsewhere && git commit -m M)`), ["/elsewhere", true]);
  assert.deepEqual(commit(`{ cd /elsewhere; (git commit -m M); }`), ["/elsewhere", undefined]);
  // A subshell or a substitution doesn't move the folder after it.
  for (const command of [
    `(cd /elsewhere); git commit -m M`,
    `(cd /elsewhere && make); git commit -m M`,
    `x=$(cd /elsewhere && pwd); git commit -m M`,
    "x=`cd /elsewhere`; git commit -m M",
    `cat <(cd /elsewhere; a); git commit -m M`,
  ]) {
    assert.deepEqual(commit(command), [repo, true], command);
  }
  // With no cd in one, and after a cd in an if or a loop, as before.
  assert.deepEqual(commit(`(a); f() { b; }; git commit -m M`), [repo, true]);
  assert.deepEqual(commit(`cd /elsewhere; f() { git commit -m M; }`), ["/elsewhere", true]);
  assert.deepEqual(commit(`if a; then cd /elsewhere; fi; git commit -m M`), ["/elsewhere", true]);
});

test("bashPosts reads a relative file as unknown after a cd in a group, an item or a body, and as before after a subshell", () => {
  const top = mkdtempSync(join(scratch, "folders-"));
  const [here, other] = [join(top, "here"), join(top, "other")];
  for (const folder of [here, other]) {
    mkdirSync(folder);
    writeFileSync(join(folder, "msg"), `from ${folder}`);
  }
  const text = (command: string) => bashPosts(command, here, home).at(-1)?.text;
  const body = (file: string) => `gh pr comment 1 --body-file ${file}`;
  for (const before of [
    `{ cd ${other}; }`,
    `{ cd ../other; }`,
    `{ cd ${other} }`,
    `case x in a) cd ${other};; esac`,
    `case x in\n  a)\n    cd ${other}\n    ;;\nesac`,
    `f() { cd ${other}; }; f`,
    `f() {\n  cd ${other}\n}\nf`,
    `if a; then { cd ${other}; }; fi`,
    `{ { cd ${other}; }; }`,
    `{ cd "$X"; }`,
    `{ popd; }`,
    `{ cd ${other}; }; cd sub`,
  ]) {
    for (const post of [`git commit -F msg`, `git -C ../other commit -F msg`, body("msg"), `${body("-")} < msg`, `bash -c 'git commit -F msg'`]) {
      assert.ok(text(`${before}; ${post}`)?.startsWith(UNKNOWN), `${before}; ${post}`);
    }
    // A path from the root, or a cd to one, is as sure as before.
    assert.equal(text(`${before}; git commit -F ${here}/msg`), `from ${here}`, before);
    assert.equal(text(`${before}; git -C ${other} commit -F msg`), `from ${other}`, before);
    assert.equal(text(`${before}; cd ${other}; git commit -F msg`), `from ${other}`, before);
  }
  for (const before of [`(cd ${other} && make)`, `ROOT=$(cd ${other} && pwd)`, `({ cd ${other}; })`, `{ a; }`]) {
    assert.equal(text(`${before}; git commit -F msg`), `from ${here}`, before);
    assert.equal(text(`${before}; ${body("msg")}`), `from ${here}`, before);
    assert.equal(text(`${before}; git commit -F ${other}/msg`), `from ${other}`, before);
  }
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "msg"), "from home");
  assert.equal(text(`{ cd ${other}; }; cd; git commit -F msg`), "from home");
  assert.equal(text(`if a; then { cd sub; }; cd ${other}; { git commit -F msg; }; fi`), `from ${other}`);
  // Nor is the file a command writes there known by its path.
  for (const file of ["msg", `${here}/msg`]) {
    assert.ok(text(`{ cd ${other}; }; echo known > msg; git commit -F ${file}`)?.startsWith(UNKNOWN), file);
  }
  // Inside, the cd holds.
  for (const command of [`{ cd ${other}; git commit -F msg; }`, `(cd ../other && git commit -F msg)`]) {
    assert.equal(text(command), `from ${other}`, command);
  }
});

test("bashPosts marks a post whose folder isn't sure, after a cd in a group, an item or a body", () => {
  const marks = (command: string) => bashPosts(command, repo, home).map((p) => p.unsure);
  for (const post of [`gh pr comment 1 -b M`, `gh api repos/o/r/issues/1/comments -f body=M`, `git commit -m M`, `bash -c 'git commit -m M'`]) {
    for (const before of [
      `{ cd /other; }`,
      `{\n  cd /other\n}`,
      `f() { cd /other; }; f`,
      `case x in x) cd /other;; esac`,
      `case x in\n  x)\n    cd /other\n    ;;\nesac`,
      `{ cd /other; }; cd sub`,
    ]) {
      assert.deepEqual(marks(`${before}; ${post}`), [true], `${before}; ${post}`);
    }
    for (const before of [`:`, `cd /other`, `(cd /other)`, `x=$(cd /other && pwd)`, `{ a; }`, `{ cd /other; }; cd /repo`]) {
      assert.deepEqual(marks(`${before}; ${post}`), [undefined], `${before}; ${post}`);
    }
  }
  assert.deepEqual(marks(`{ cd /other; }; git -C /repo commit -m M`), [undefined]);
  assert.deepEqual(marks(`{ cd /other; }; git -C sub commit -m M`), [true]);
  assert.deepEqual(marks(`{ cd /other; git commit -m M; }`), [undefined]);
});

test("bashPosts reads what goes into or out of a compound command as text it doesn't know", () => {
  for (const command of [
    `case $x in a) echo one;; esac | gh pr comment 1 -F -`,
    `f() { echo one; } | gh pr comment 1 -F -`,
    `{ echo one; echo two; } | gh pr comment 1 -F -`,
    `echo X | (gh pr comment 1 -F -)`,
    `{ gh pr comment 1 -F -; } <<EOF\nX\nEOF`,
    `f() { gh pr comment 1 -F -; }; echo X | f`,
    `{ echo one; echo two; } > made.md; gh pr comment 1 -F made.md`,
    `{ echo one; echo two } > made.md; gh pr comment 1 -F made.md`,
    `echo X | () { gh pr comment 1 -F -; }`,
  ]) {
    const post = bashPosts(command, repo, home).find((p) => p.kind === "comment");
    assert.ok(post?.text.startsWith(UNKNOWN), command);
  }
  assert.ok(bashPosts(`echo 'git commit -m M' | { bash; }`, repo, home)[0]?.unreadInput !== undefined);
});

test("bashPosts reads export, declare and their appends of a startup file's variable as moving where git runs", () => {
  for (const command of [
    `export BASH_ENV+=x; git commit -m M`,
    `declare -x ZDOTDIR+=x; git commit -m M`,
    `export ENV=x; git commit -m M`,
    `export BASH_ENV; git commit -m M`,
  ]) {
    const [post] = bashPosts(command, repo, home);
    assert.equal(post?.text, "M", command);
    assert.equal(post.message, undefined, command);
  }
  assert.equal(bashPosts(`export X+=x; git commit -m M`, repo, home)[0]?.message, true);
});

test("bashPosts reads a script with a part the outer shell fills in as one it can't read, and reads others as scripts", () => {
  for (const command of [
    `bash -c "$X"`,
    `sh -c "\${X}"`,
    `eval "$X"`,
    `eval $X`,
    `sudo bash -c "$X"`,
    `env A=1 sh -c "$(cat script.sh)"`,
    `bash -c "echo $X"`,
    `bash -c "git commit -m '$MSG'"`,
    `bash -c "cd /x; $X"`,
    `eval true "$X"`,
    `eval "true $X"`,
    `watch echo "$X"`,
    `watch -n 5 "echo $X"`,
    `flock /tmp/example.lock -c "echo $X"`,
    `script -q -c "echo $X" /dev/null`,
    `echo x | xargs -I{} sh -c 'echo {}'`,
  ]) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]!.text.includes(UNKNOWN), command);
    assert.ok(posts[0]!.unreadScript !== undefined, command);
  }
  // A single-quoted script has no part the outer shell fills in: it's read for its commands.
  assert.deepEqual(texts(`bash -c 'echo $X'`), []);
  assert.ok(texts(`bash -c 'git commit -m "$MSG"'`)[0]?.[1]?.includes(UNKNOWN));
  assert.deepEqual(texts(`watch 'git commit -m M'`), [["this commit message", "M"]]);
});

test("bashPosts reads a shell's options before -c, and a script it reads from its input", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    `bash -lc 'git commit -m M'`,
    `bash -e -c 'git commit -m M'`,
    `sh -xc 'git commit -m M'`,
    `bash --norc -c 'git commit -m M'`,
    `bash --noprofile --norc -ec 'git commit -m M'`,
    `bash -o pipefail -c 'git commit -m M'`,
    `bash +x -c 'git commit -m M'`,
    `bash -O extglob -c 'git commit -m M'`,
    `bash --rcfile /tmp/example.rc -c 'git commit -m M'`,
    `zsh -fc 'git commit -m M'`,
    `dash -c 'git commit -m M'`,
    `ksh -c 'git commit -m M' name arg`,
    `bash -c -- 'git commit -m M'`,
    `echo 'git commit -m M' | bash`,
    `printf '%s\\n' 'git commit -m M' | sh`,
    `bash <<< 'git commit -m M'`,
    `bash -s <<'EOF'\ngit commit -m M\nEOF`,
    `bash -s -- arg <<'EOF'\ngit commit -m M\nEOF`,
    `bash <<EOF\ngit commit -m M\nEOF`,
    `sudo bash -lc 'git commit -m M'`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  // A script file is left as it is.
  assert.deepEqual(texts(`bash script.sh`), []);
  assert.deepEqual(texts(`bash -e script.sh arg`), []);
  // Input the parser doesn't know, or none at all, is read as a script it can't read.
  for (const command of [`bash`, `curl -s https://example.com/x | bash`, `bash < script.sh`, `bash -s arg`]) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]!.unreadInput !== undefined, command);
  }
  // Input with a part the outer shell fills in is read as a -c script with one.
  for (const command of [`echo "git commit -m $M" | bash`, `bash <<EOF\ngit commit -m $M\nEOF`, `bash -lc "echo $X"`]) {
    assert.ok(bashPosts(command, repo, home)[0]?.unreadScript !== undefined, command);
  }
  // An option the parser doesn't know is one it can't read past.
  for (const command of [`bash -Z -c 'git commit -m M'`, `bash --no-such-option -c 'git commit -m M'`]) {
    assert.ok(bashPosts(command, repo, home)[0]?.unreadShell !== undefined, command);
  }
});

const unreadShell = (command: string) => bashPosts(command, repo, home)[0]?.unreadShell;
const unreadInput = (command: string) => bashPosts(command, repo, home)[0]?.unreadInput;

test("bashPosts reads each shell's options as that shell does", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    // zsh reads -O, -R and -T as letters with no value, and takes -o's value joined on.
    `zsh -O -c 'git commit -m M'`,
    `zsh -R -c 'git commit -m M'`,
    `zsh -Oc 'git commit -m M'`,
    `zsh +O -c 'git commit -m M'`,
    `zsh -oerrexit -c 'git commit -m M'`,
    `zsh -xo errexit -c 'git commit -m M'`,
    `zsh -bc 'git commit -m M'`,
    `zsh --no-rcs --sh-word-split -c 'git commit -m M'`,
    // ksh's -o takes no value before an option, and -T and -R take the next word.
    `ksh -o -c 'git commit -m M'`,
    `ksh -T 1 -c 'git commit -m M'`,
    `ksh -R x.db -c 'git commit -m M'`,
    `ksh -o errexit -c 'git commit -m M'`,
    // bash and dash take -o's value from the next word, and read the rest of the word as letters.
    `bash -oe pipefail -c 'git commit -m M'`,
    `dash -o errexit -c 'git commit -m M'`,
    `sh -e -o errexit -c 'git commit -m M'`,
    `rbash -c 'git commit -m M'`,
    `ksh93 -c 'git commit -m M'`,
    `zsh-5.9 -c 'git commit -m M'`,
    `bash-static -c 'git commit -m M'`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  // A letter the shells sh may be read differently, and one a shell reads with its value joined on where its
  // documentation doesn't say how, are read as options the parser can't read past.
  for (const command of [
    `sh -O -c 'git commit -m M'`,
    `sh -T 1 -c 'git commit -m M'`,
    `sh -o -c 'git commit -m M'`,
    `sh -oerrexit -c 'git commit -m M'`,
    `ksh -oerrexit -c 'git commit -m M'`,
    `dash -T -c 'git commit -m M'`,
    `zsh --emulate sh -c 'git commit -m M'`,
    `zsh -o shoptionletters -c 'git commit -m M'`,
    `zsh --sh-option-letters -c 'git commit -m M'`,
    `bash -o`,
  ]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
});

test("bashPosts reads a word the shell fills in before a shell's script as one it can't read past", () => {
  for (const command of [
    `bash $F 'git commit -m M'`,
    `bash "$F" 'git commit -m M'`,
    `bash -o $X 'git commit -m M'`,
    `bash --rcfile $X -c 'git commit -m M'`,
    `bash <(echo 'git commit -m M')`,
    `echo 'git commit -m M' | xargs bash`,
  ]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
  assert.ok(unreadInput(`bash < <(echo 'git commit -m M')`) !== undefined);
  // Any part the shell fills in may split the word into options, so a script file's path with one is unread too.
  for (const command of [`bash $D/x.sh`, `bash "$D"/x.sh`, `bash "$HOME"/x.sh`, `tcsh $D/x.csh`, `bash -s $X`]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
  // So may an unquoted brace expansion or glob, the script after -c included.
  for (const command of [`bash {-c,'git commit -m M'}`, `bash *`, `bash -c *`, `bash ./x?.sh`, `tcsh *.csh`]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
  // Quoted, they're text.
  assert.deepEqual(texts(`bash -c '{ git commit -m M; }'`), [["this commit message", "M"]]);
  assert.deepEqual(texts(`{ bash -c 'git commit -m "[M]"'; }`), [["this commit message", "[M]"]]);
  assert.deepEqual(texts(`bash './x*.sh'`), []);
  // A path written out is a script file, and after -b, zsh's end of options, so is -c.
  assert.deepEqual(texts(`bash ./x.sh`), []);
  assert.deepEqual(texts(`zsh -b -c 'git commit -m M'`), []);
});

test("bashPosts reads zsh's =name command word as that name, and =(…) as <(…)", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    `=git commit -m M`,
    `=GIT commit -m M`,
    `A=1 =git commit -m M`,
    `sudo =git commit -m M`,
    `=env =git commit -m M`,
    `=bash -c 'git commit -m M'`,
    `echo 'git commit -m M' | =bash`,
    `=echo 'git commit -m M' | bash`,
    // The commands inside =(…) run first, as those inside <(…) do.
    `cat =(git commit -m M)`,
    // A lone = is a word, and name=(…) an array.
    `[ x = y ] || git commit -m M`,
    `[ x == y ] || git commit -m M`,
    // An = past empty quotes is the word's first character as zsh reads it.
    `""=git commit -m M`,
    `''=git commit -m M`,
    `$''=git commit -m M`,
    `""""=git commit -m M`,
    `sudo ''=git commit -m M`,
    `command ""=git commit -m M`,
    `""=env git commit -m M`,
    // source and . read a script from a path that names their input.
    `source /dev/stdin <<< 'git commit -m M'`,
    `. /dev/fd/0 <<'EOF'\ngit commit -m M\nEOF`,
    `echo 'git commit -m M' | source /dev/stdin`,
    `bash -c 'a=(1 2); git commit -m M'`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  assert.ok(bashPosts(`=$G commit -m M`, repo, home)[0]?.unreadName !== undefined);
  // Elsewhere, a word that starts with an unquoted = is text the shell fills in.
  for (const command of [`git commit -m =ls`, `sudo git commit -m =ls`, `echo =ls | git commit -F -`]) {
    assert.ok(texts(command)[0]?.[1]?.includes(UNKNOWN), command);
  }
  assert.ok(texts(`gh pr create -t T -b =ls`)[1]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`git commit -m ""=ls`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`gh pr create -t T -b ''=ls`)[1]?.[1]?.includes(UNKNOWN));
  assert.deepEqual(texts(`git commit -m "=ls"`), [["this commit message", "=ls"]]);
  assert.deepEqual(texts(`git commit -m x''=ls`), [["this commit message", "x=ls"]]);
  assert.deepEqual(texts(`git commit -m '=ls'`), [["this commit message", "=ls"]]);
  assert.deepEqual(texts(`git commit -m \\=ls`), [["this commit message", "=ls"]]);
  assert.deepEqual(texts(`git commit -m=ls`), [["this commit message", "=ls"]]);
  assert.ok(unreadShell(`bash =x.sh`) !== undefined);
  // Where a shell would run =(…) as its script, it's a word the parser can't read past, and elsewhere its text is
  // unknown.
  assert.ok(unreadShell(`bash =(echo 'git commit -m M')`) !== undefined);
  assert.ok(unreadShell(`=bash =(echo 'git commit -m M')`) !== undefined);
  // An applet given as =sh is busybox's sh, a shell whose options aren't read.
  assert.ok(unreadShell(`busybox =sh -c 'git commit -m M'`) !== undefined);
  assert.ok(unreadInput(`bash < =(echo 'git commit -m M')`) !== undefined);
  // source and . run a script in the shell itself, read as a shell's script file is.
  for (const command of [
    `source =(echo 'git commit -m M')`,
    `. =(echo 'git commit -m M')`,
    `source <(echo 'git commit -m M')`,
    `. <(echo 'git commit -m M')`,
    `source $F`,
    `. -p /tmp x.sh`,
  ]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
  assert.ok(unreadInput(`echo x | source /dev/fd/3`) !== undefined);
  assert.ok(unreadInput(`curl -s https://example.com/x | source /dev/stdin`) !== undefined);
  assert.deepEqual(texts(`source ./x.sh`), []);
  assert.ok(texts(`git commit -F =(echo M)`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(bashPosts(`=(echo git) commit -m M`, repo, home)[0]?.unreadName !== undefined);
});

test("bashPosts reads a script file that names the shell's input as that input", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    `bash /dev/stdin <<< 'git commit -m M'`,
    `echo 'git commit -m M' | bash /dev/fd/0`,
    `echo 'git commit -m M' | sh /proc/self/fd/0`,
    `echo 'git commit -m M' | bash /dev//stdin`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  for (const command of [`bash /dev/fd/3 3<<< 'git commit -m M'`, `bash /proc/self/fd/3`]) {
    assert.ok(unreadInput(command) !== undefined || unreadShell(command) !== undefined, command);
  }
});

test("bashPosts reads a shell's input as the redirections leave it", () => {
  const message = [["this commit message", "M"]];
  for (const command of [
    `bash <<< 'git commit -m M' 3<<< 'echo ok'`,
    `echo 'git commit -m M' | bash 3<<< 'echo ok'`,
    `echo 'git commit -m M' | bash {fd}<<< 'echo ok'`,
    `echo 'git commit -m M' | bash 3<<'EOF'\necho ok\nEOF`,
    `bash <<< 'echo ok' <<'EOF'\ngit commit -m M\nEOF`,
  ]) {
    assert.deepEqual(texts(command), message, command);
  }
  for (const command of [
    `echo 'echo ok' | bash <> x.sh`,
    `echo 'echo ok' | bash 3< x.sh <&3`,
    `echo 'echo ok' | bash <&-`,
    `echo 'echo ok' | bash 0>&3`,
    `bash <<'EOF' < x.sh\necho ok\nEOF`,
    `bash {fd}<&0`,
  ]) {
    assert.ok(unreadInput(command) !== undefined, command);
  }
  // git commit -F - reads the same input.
  assert.ok(bashPosts(`echo M | git commit -F - <&3`, repo, home)[0]!.text.includes(UNKNOWN));
});

test("bashPosts reads a plain echo with a backslash as printing text it doesn't know", () => {
  assert.ok(unreadInput(`echo 'echo ok\\ngit commit -m M' | bash`) !== undefined);
  // zsh's echo drops a lone "-" before its text, and bash's prints it.
  assert.ok(unreadInput(`echo - 'git commit -m M' | bash`) !== undefined);
  assert.ok(unreadInput(`echo -n - 'git commit -m M' | bash`) !== undefined);
  assert.deepEqual(texts(`echo -e 'echo ok\\ngit commit -m M' | bash`), [["this commit message", "M"]]);
  assert.deepEqual(texts(`echo -E "git commit -m 'M\\t'" | bash`), [["this commit message", "M\\t"]]);
});

test("bashPosts reads a shell it doesn't know the options of as one it can't read", () => {
  for (const command of [
    `tcsh -c 'git commit -m M'`,
    `mksh -c 'git commit -m M'`,
    `busybox sh -c 'git commit -m M'`,
    `echo 'git commit -m M' | fish`,
    `osh -c 'git commit -m M'`,
    `ysh -c 'git commit -m M'`,
    `csh /dev/stdin`,
  ]) {
    assert.ok(unreadShell(command) !== undefined, command);
  }
  assert.deepEqual(texts(`tcsh script.csh`), []);
  // A command whose name only ends in sh isn't a shell.
  assert.deepEqual(texts(`ssh -c aes128-ctr host true`), []);
  assert.deepEqual(texts(`git stash push`), []);
});

test("bashPosts finds the command bash's time runs in a group or after !", () => {
  for (const command of [
    `time { git commit -m M; }`,
    `time -p { git commit -m M; }`,
    `time ! git commit -m M`,
    `time -p ! git commit -m M`,
    `time -- ! git commit -m M`,
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
});

test("bashPosts reads script -t, whose value differs between script's versions, as an option it can't read past", () => {
  const posts = texts(`script -t timing.log git commit -m M`);
  assert.equal(posts.length, 1);
  assert.ok(posts[0]![1]!.includes(UNKNOWN));
});

test("bashPosts reads a command behind a wrapper option it doesn't know, or one env -S splits, as one it can't read", () => {
  for (const command of [
    `env -Z git commit -m "Behind"`,
    `env --no-such-option git commit -m "Behind"`,
    // A prefix of two long options, --debug and --default-signal, names neither.
    `env --d ../other git commit -m "Behind"`,
    `sudo -h git commit -m "Behind"`,
    `sudo --ignore-environment=x gh pr comment 1 -b "Behind"`,
    `nohup -x gh pr comment 1 -b "Behind"`,
    // Whatever follows, a script or an eval included.
    `sudo -h x bash -c 'cd /x;git commit -m M'`,
    `sudo -h x bash -c 'echo $(git commit -m M)'`,
    `env -Z sh -c 'true;gh pr comment 1 -b M'`,
    `sudo -h x eval 'g""it commit -m M'`,
    `sudo -Z ls -la`,
    // env -S builds the command from its value, by env's own quoting and expansion.
    `env -S 'git commit -m Behind'`,
    `env -iS x git commit -m "Behind"`,
    `env --split-string='gh pr comment 1 -b Behind'`,
    `env -S 'git\\_commit\\_-m\\_M'`,
    `env -S '"git" commit -m M'`,
    `env -S "'git' commit -m M"`,
    `G=git env -S '\${G} commit -m M'`,
    `env -S 'g\\it commit -m M'`,
    `env -S 'ls -la'`,
  ]) {
    const posts = texts(command);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]![1]!.includes(UNKNOWN), command);
  }
  // An option sudo documents is read through.
  assert.deepEqual(texts(`sudo --no-update bash -c 'cd /x;git commit -m M'`), [["this commit message", "M"]]);
  assert.deepEqual(texts(`sudo -N git commit -m M`), [["this commit message", "M"]]);
});

test("bashPosts reads text xargs adds as text the shell fills in", () => {
  assert.ok(texts(`xargs gh pr comment 5 --body < body.md`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`echo note | xargs -I{} gh pr comment 5 --body "Note: {}"`)[0]?.[1]?.includes(UNKNOWN));
  assert.deepEqual(texts(`echo 5 | xargs -n 1 gh pr comment --body "Known text"`), [
    ["the body of this comment", "Known text"],
  ]);
  assert.deepEqual(texts(`gh pr list -q '.[].number' | xargs -n1 gh pr view`), []);
});

test("bashPosts reads the command behind xargs past a wrapper, as it reads one behind any wrapper", () => {
  // xargs adds its input after the message, as other words, which git reads as options or, after --, as paths.
  for (const wrapped of [`xargs sudo`, `xargs env`, `xargs -0 nice`]) {
    assert.equal(bashPosts(`${wrapped} git commit -m M`, repo, home)[0]?.unreadWord, "the arguments xargs adds", wrapped);
    assert.deepEqual(texts(`${wrapped} git commit -m M --`), [["this commit message", "M"]], wrapped);
  }
  for (const command of [`xargs sudo -h x git commit -m M`, `xargs env -S 'git commit -m M'`]) {
    const posts = bashPosts(command, repo, home);
    assert.equal(posts.length, 1, command);
    assert.ok(posts[0]!.unreadWrapper !== undefined, command);
  }
  assert.ok(texts(`xargs -I{} sudo git commit -m "{}"`)[0]?.[1]?.includes(UNKNOWN));
});

test("bashPosts reads the comments close and reopen leave, and a merge commit's message", () => {
  assert.deepEqual(texts(`gh issue close 3 --comment "Done" && gh pr merge 5 --squash -t "Subject" -b "Body"`), [
    ["the body of this comment", "Done"],
    ["the subject of this merge commit", "Subject"],
    ["the body of this merge commit", "Body"],
  ]);
});

test("bashPosts reads the posts inside command substitutions", () => {
  assert.deepEqual(texts(`PR_URL=$(gh pr create -t T -b "Captured") && echo "$PR_URL"`), [
    ["the title of this pull request", "T"],
    ["the body of this pull request", "Captured"],
  ]);
  assert.deepEqual(texts("echo `git commit -m 'In backticks'`"), [["this commit message", "In backticks"]]);
});

test("bashPosts reads a file the command writes before it posts, not what's on disk", () => {
  writeFileSync(join(repo, "stale.md"), "An older text.\n");
  assert.deepEqual(texts(`cat > stale.md <<'EOF'\nThe new text.\nEOF\ngh pr comment 5 --body-file stale.md`), [
    ["the body of this comment, from stale.md", "The new text.\n"],
  ]);
  assert.deepEqual(texts(`echo "Not yet on disk" > new.md && git commit -F new.md`), [
    ["this commit message, from new.md", "Not yet on disk\n"],
  ]);
  assert.deepEqual(texts(`printf '%s' "Teed" | tee out.json > /dev/null; gh api repos/example/repo/issues --input out.json`), [
    ["the body of gh api repos/example/repo/issues, from out.json", "Teed"],
  ]);
  assert.ok(texts(`./generate > stale.md && gh pr comment 5 -F stale.md`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`echo more >> stale.md && gh pr comment 5 -F stale.md`)[0]?.[1]?.includes(UNKNOWN));
});

test("bashPosts marks text and files the shell fills in", () => {
  assert.ok(texts(`gh pr comment 1 --body "$BODY"`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`gh pr comment 1 --body-file "$FILE"`)[0]?.[1]?.includes(UNKNOWN));
  assert.ok(texts(`git log -1 | gh pr comment 1 -F -`)[0]?.[1]?.includes(UNKNOWN));
});

test("isGithubTool takes in GitHub tools from any server name", () => {
  assert.ok(isGithubTool("mcp__github__create_issue"));
  assert.ok(isGithubTool("mcp__plugin_example_GitHub__add_issue_comment"));
  assert.ok(!isGithubTool("mcp__memory__create_entities"));
  assert.ok(!isGithubTool("Bash"));
});

test("mcpPosts reads every string a GitHub tool sends, but for where it goes", () => {
  const posts = mcpPosts(
    "mcp__github__create_pull_request",
    { owner: "example", repo: "repo", title: "T", body: "B", head: "topic", draft: false },
    repo,
  );
  assert.deepEqual(
    posts.map((p) => [p.where, p.text, p.kind]),
    [
      ["title of create_pull_request", "T", "pr"],
      ["body of create_pull_request", "B", "pr"],
      ["head of create_pull_request", "topic", "pr"],
    ],
  );
  assert.deepEqual(mcpPosts("mcp__github__get_issue", { owner: "o", repo: "r", issue_number: 1 }, repo), []);
  assert.deepEqual(mcpPosts("mcp__github__issue_read", { method: "get" }, repo), []);
  assert.deepEqual(mcpPosts("mcp__github__search_code", { query: "anything" }, repo), []);
});

test("mcpPosts reads a file's contents as the lines it adds, under its path", () => {
  const posts = mcpPosts(
    "mcp__github__push_files",
    { owner: "o", repo: "r", branch: "main", message: "Add", files: [{ path: "src/a.test.ts", content: "x\n" }] },
    repo,
  );
  assert.deepEqual(
    posts.map((p) => [p.where, p.text, p.file]),
    [
      ["branch of push_files", "main", undefined],
      ["message of push_files", "Add", undefined],
      ["src/a.test.ts, as push_files writes it", "x\n", "src/a.test.ts"],
      ["files[0].path of push_files", "src/a.test.ts", undefined],
    ],
  );
});

test("listedPosts reads every string a listed tool is given, but under the keys it leaves out", () => {
  const input = {
    owner: "o",
    id: "ID-1",
    count: 2,
    page: { path: "a/b.test.ts", content: "text", id: { deep: "skipped" }, tags: ["x", { ID: "kept" }] },
  };
  const posts = listedPosts("mcp__wiki__get_page", input, repo, ["id"]);
  assert.deepEqual(
    posts.map((p) => [p.where, p.text]),
    [
      ["owner of get_page", "o"],
      ["page.path of get_page", "a/b.test.ts"],
      ["page.content of get_page", "text"],
      ["page.tags[0] of get_page", "x"],
      ["page.tags[1].ID of get_page", "kept"],
    ],
  );
  // No repository's allowlist, exemption or exception applies.
  for (const post of posts) assert.deepEqual([post.unsure, post.file, post.to], [true, undefined, undefined]);
  assert.deepEqual(listedPosts("mcp__wiki__ping", undefined, repo, []), []);
});

test("a post says which repository it goes to only in a call that's one command, its words written out", () => {
  const to = (command: string) => {
    const posts = bashPosts(command, repo, home);
    assert.ok(posts.length > 0, command);
    return posts.map((p) => p.to).find((t) => t !== undefined);
  };
  const git = { from: "git" };
  mkdirSync(join(scratch, "elsewhere", "inner"), { recursive: true });
  symlinkSync(join(scratch, "elsewhere"), join(repo, "link"));
  const full = { repos: ["github.com/example-org/example"] };
  const url = "https://github.com/example-org/example";
  const known: [string, object][] = [
    ["git commit -m M", git],
    [`git commit -am 'It costs $5, a \`b\` and (c) | d\n\nBody; more.' -m "A \\"quoted\\" \\$x"`, git],
    ["git tag -a v1 -m M", git],
    ["git -C sub commit -m M", git],
    ["git -C . -C sub commit -m M", git],
    [`git -C ${realpathSync(join(repo, "sub"))} commit -m M`, git],
    ["gh issue comment 4 -b B -R github.com/example-org/example", full],
    ["gh pr create --title 'A title' --body=B --repo=github.com/example-org/example", full],
    [`gh issue create -t T -R ${url}`, { repos: [url] }],
    [`gh pr comment ${url}/pull/4 -b B`, { repos: [url] }],
    ["  gh release create v1 -R github.com/example-org/example\n", full],
    ["gh api repos/example-org/example/issues -f title=T --hostname=github.com", full],
    ["gh api --hostname github.com /repos/example-org/example/pulls/4/comments -f 'body=B c'", full],
    ["gh api --hostname github.com repos/example-org/example/issues/4 -X PATCH -f body=B", full],
  ];
  for (const [command, expected] of known) assert.deepEqual(to(command), expected, command);

  const NAMED = `gh issue comment 4 -b B -R github.com/example-org/example`;
  const unclear = [
    // The repository isn't named in full, or is named twice.
    "gh pr create -t T -b B",
    "gh issue comment 4 -b B -R example-org/example",
    `gh pr comment ${url}/pull/4 -b B -R github.com/example-org/example`,
    `gh issue edit ${url}/issues/4 ${url}/issues/5 -t T`,
    // A part the shell fills in.
    `gh pr comment "$URL" -b B`,
    `${NAMED} $FLAGS`,
    `${NAMED} --label "$(cat label)"`,
    `${NAMED} --label \`cat label\``,
    "gh api --hostname github.com repos/example-org/example/issues/$N/comments -f body=B",
    `${NAMED} =git`,
    `${NAMED} ~/x`,
    // Another command beside it, or a part of one.
    ...[
      "cd /elsewhere && X", "cd /elsewhere; X", "cd /elsewhere\nX", "cd /elsewhere & X", "cd /elsewhere | X",
      "false || cd /elsewhere; X", "if true; then cd /elsewhere; fi; X", "pushd -n /elsewhere; X", "{ X; }", "(X)",
      "! X", "X &", "X | cat", "X > out", "X 2>&1", "X < in", "X; true", "X\ntrue", "source .env; X", ". .env; X",
      'export "$(cat .env)"; X', "export GH_HOST=example.com; X", "read GH_HOST; X", "set -a; X", "./setup.sh; X",
      "gh() { command gh; }; X", "echo x > .git/config; X", "echo x | tee .git/config; X", "gh config set a b; X",
      "gh auth switch; X", "git remote add x y; X", "git add -A && X", "GH_HOST=example.com X", "HOME=/elsewhere X",
      "env X", "sudo X", "time X", "command X", "echo 4 | xargs X", "for x in a; do X; done", "bash -c 'X'", "eval 'X'",
    ].flatMap((form) => [form.replace("X", () => NAMED), form.replace("X", () => "git commit -m M")]),
    "git -c remote.origin.url=x commit -m M",
    // A folder that could be another one once its links are followed, or that isn't there.
    "git -C link commit -m M",
    "git -C link/inner commit -m M",
    "git -C link/.. commit -m M",
    "git -C sub/.. commit -m M",
    "git -C .. commit -m M",
    "git -C link -C . commit -m M",
    "git -C missing commit -m M",
    "git --git-dir=/elsewhere commit -m M",
    // Posts with no repository, a request with no host, or an endpoint that isn't clear.
    "gh api repos/example-org/example/issues -f title=T",
    "gh gist create -d D -",
    "gh repo edit github.com/example-org/example -d D",
    "gh api --hostname github.com graphql -f 'query=mutation { x }'",
    "gh api --hostname github.com 'repos/{owner}/{repo}/../x/issues' -f title=T",
    "gh api --hostname github.com repos/example-org/example/forks -f name=N",
    "gh api --hostname github.com repos/example-org/example -X PATCH -f description=D",
    "gh api --hostname github.com repos/example-org/example/issues/../../../a/b/issues -f title=T",
    "gh api --hostname github.com repos/example-org/example/issues/%2e%2e -f title=T",
    "gh api --hostname github.com repos/example-org/example//issues -f title=T",
    "gh api --hostname github.com orgs/example-org/example/issues -f title=T",
  ];
  for (const command of unclear) assert.equal(to(command), undefined, command);
});

test("a GitHub tool's post goes to the owner and repo it's given, for the tools whose text stays there", () => {
  const to = (tool: string, input: object) => mcpPosts(`mcp__github__${tool}`, input, repo)[0]!.to;
  const at = { owner: "example-org", repo: "example" };
  const full = { repos: ["github.com/example-org/example"] };
  for (const tool of ["create_issue", "createIssue", "add_issue_comment", "create_pull_request", "create_release", "pull_request_review_write"]) {
    assert.deepEqual(to(tool, { ...at, title: "T" }), full, tool);
  }
  assert.equal(to("create_issue", { owner: "example-org", title: "T" }), undefined);
  assert.equal(to("create_issue", { ...at, owner: 1, title: "T" }), undefined);
  assert.equal(to("create_issue", { ...at, title: "T", issues: [{ repo: "another" }] }), undefined);
  for (const tool of [
    "fork_repository", "create_repository", "createRepository", "createRepositoryUsingTemplate", "create_gist",
    "createGist", "transfer_issue", "transferIssue", "forkRepository", "push_files", "a_tool_not_listed",
  ]) {
    assert.equal(to(tool, { ...at, title: "T" }), undefined, tool);
  }
});

const EVERYDAY = String.raw`
npm test
npm ci
npm run build -- --watch
npx tsc --noEmit
node dist/cli.js check --kind pr
node --test src/a.test.ts
tsc -p .
make build
pnpm install
yarn lint
python3 -m pytest -q
pip install -r requirements.txt
cargo test
go test ./...
docker compose up -d
docker ps
bash scripts/build.sh
sh -c 'ls -la'
eslint src/git.ts
prettier --check src/gh
ls -la src
rg -n "git commit" src
grep -rn "gh pr create" docs
cat README.md
head -n 20 CHANGELOG.md
tail -f app.log
wc -l src/shell.ts
sed -n 1,20p README.md
awk '{print $1}' data.txt
jq -r .version package.json
sort names.txt
diff a.txt b.txt
find . -name "*.ts" -not -path "./node_modules/*"
find . -name "*.tmp" -exec rm {} +
fd git src
xargs rm -f
xargs -n1 basename
xargs grep -l git
mkdir -p build/out
cp a.txt b.txt
rm -rf dist
chmod +x run.sh
touch notes.txt
tar czf out.tgz dist
curl -s https://example.com/health
ssh example-host uptime
which git gh
command -v gh
type git
man git
brew install gh
echo "run git status"
printf "%s" git
test -f package.json
[ -d .git ]
[[ -n "$CI" ]]
export NODE_ENV=test
sleep 1
kill 1234
pgrep -f git
date +%s
trap 'rm -f "$tmp"' EXIT
trap - EXIT
echo $(( $(date +%s) - start ))
git status
git status --short
git diff --stat
git log --oneline -5
git add src/a.ts
git fetch origin
git switch -c 12-example
git push origin 12-example
git branch --show-current
git rev-parse HEAD
git show HEAD:README.md
git stash list
gh pr view 12 --json title,body
gh pr list --state open
gh pr checks 12
gh pr diff 12
gh run list --limit 5
gh run view 123 --log-failed
gh issue view 12
gh issue list
gh repo view
gh auth status
gh api repos/example-org/example/pulls/12
gh api 'repos/example-org/example/pulls?state=open'
gh api repos/{owner}/{repo}/pulls/12/comments
cd src && git status
cd src && npm test
CI=1 npm test
GH_PAGER= gh pr view 12
NODE_ENV=test node --test
cat > notes.txt <<'EOF'\nSee git commit and cat().\nEOF\n
echo "$(git rev-parse HEAD)"
version=$(jq -r .version package.json)
for f in src/*.ts; do wc -l "$f"; done
while read -r line; do echo "$line"; done < names.txt
npx vitest -t "reads the output"
docker build -t "example:$(git rev-parse --short HEAD)" .
npm install gh
npm i -g gh
yarn add git
pnpm remove gh
pip install git
pip3 uninstall gh
dnf install git
yum install git
apk add git
cargo install gh
gem install git
npm -g install gh
dnf -y install git
apk --no-cache add git
uv add git
conda install git
go install git
pacman -S git
npx vitest -t "[unit] adds"
glab mr create --title "[WIP] x y"
shellcheck -s bash x.sh
shfmt -ln bash
killall git
lsof -c git
`.trim().split("\n").map((line) => line.replaceAll("\\n", "\n")).concat('echo "${BRANCH:-$(git branch --show-current)}"');

test("everyday commands pass, alone and in a loop, a function, a case item and a pipe", () => {
  for (const command of EVERYDAY) {
    for (const form of [
      command,
      `for f in a b; do ${command}; done`,
      `f() { ${command}; }; f`,
      `case "$1" in a) ${command};; esac`,
      `echo x | ${command}`,
      `${command} | head -5`,
    ]) {
      assert.deepEqual(bashPosts(form, repo, home), [], form);
    }
  }
});

const unreadRunner = (command: string) => bashPosts(command, repo, home)[0]?.unreadRunner;

test("a command the parser doesn't read is refused when its words name git, gh or a shell", () => {
  for (const [command, name] of [
    ["parallel git commit -m {} ::: a", "parallel"],
    ["su -c 'git commit -m M'", "su"],
    ["su -c'git commit -m M'", "su"],
    ["su --command='git commit -m M' someone", "su"],
    ["runuser -u someone -- gh pr create", "runuser"],
    ["nsenter -t 1 /usr/bin/git commit", "nsenter"],
    ["ssh example-host 'cd x && git commit -m M'", "ssh"],
    ["ssh example-host 'sudo git commit -m M'", "ssh"],
    ["ssh example-host 'echo $(git commit -m M)'", "ssh"],
    ["fd -x git commit -m M", "fd"],
    ["fd -Hx git commit -m M", "fd"],
    ["fd --exec-batch git commit -m M", "fd"],
    ["docker exec app bash", "docker"],
    ["npx GIT commit -m M", "npx"],
    ["./echo git commit -m M", "./echo"],
    ["hash -p /usr/bin/git g", "hash"],
    ["alias g=git", "alias"],
    ["alias g='env git commit'", "alias"],
    ["sudo parallel git commit", "parallel"],
    ["xargs -I{} ssh example-host git commit {}", "ssh"],
    ["f() { parallel git commit; }", "parallel"],
    ["bash -c 'parallel git commit'", "parallel"],
    ["hash git", "hash"],
    ["./npm install git", "./npm"],
    ["rg() { :; }; su -c 'rg git'", "su"],
    ["npm exec git commit", "npm"],
    ["npm -g exec git commit", "npm"],
    ["yarn git", "yarn"],
    ["cargo run git", "cargo"],
    ["uv run git commit", "uv"],
    ["npm --prefix install exec git commit", "npm"],
    ['npm() { :; }; npm install git', "npm"],
    ['log() { echo "$1"; }; log "git ok"', "log"],
    ["parallel ~/bin/git commit -m M", "parallel"],
    ['parallel "$HOME"/bin/git commit -m M', "parallel"],
    ["su -c '~/bin/git commit -m M'", "su"],
    ["su -c '\"$HOME\"/bin/git commit -m M'", "su"],
    ["alias g=~/bin/git", "alias"],
    ['alias g="$HOME"/bin/git', "alias"],
    ["./echo ~/bin/git", "./echo"],
    ["~/bin/echo git", "~/bin/echo"],
  ] as const) {
    assert.equal(unreadRunner(command), name, command);
  }
  // A script among the words is read as a command line is: what calls git, gh or a shell there, or can't be read.
  for (const script of [
    "parallel git commit -m M", 'eval "git commit -m M"', "find . -exec git commit -m M {} +", 'trap "git commit -m M" EXIT',
    "emulate sh -c true", "busybox sh -c true", "tcsh -c true", "coproc git status", "repeat 1 git status", "coproc gi\"t\" status", "coproc $G status", "coproc eval x", "coproc tcsh x", "sudo --odd true",
    "env -S true", "$G commit", "gi? commit", "/usr/bin/[g]it commit", "{git,x} commit", "GI* commit", "ls; b*h x", "/usr/bin/* commit", "{g,x}it commit", "{/usr/bin/git,x} commit",
    "{a,{b,g}i}t commit", "g{a..z}t commit", "g(i|x)t commit", "@(gi|x)t commit", "[!a]?t commit", "[gx]h pr", "* commit",
    "g[[:alpha:]]t commit", "[[:lower:]]it commit", "g[]i]t commit", "g[!]]t commit", "g[^]x]t commit", "[[.g.]x]it commit", "[(g]it commit",
    "repeat 1 g[[:alpha:]]t x", "repeat 1 g[]i]t x", "repeat 1 g[!]]t x", "*i*t commit", "g** x", "g?? x", "{{x},gi?} commit",
    `g[${"x".repeat(300)}]t commit`,
    "repeat 1 gi? status", "repeat 1 /usr/bin/[g]it status", "coproc {g,x}it status", "((gi? status) )", "((x (gi?) ) )", "((x;gi? ) )", `${"{a,b}".repeat(20)} x`, "repeat 1 true;g*t x", "echo $(git commit -m M)", "f() { git commit -m M; }", "git status",
    'eval "$X"', "(git status)", "case x in x) git status;; esac", "x=$(echo hi", "bash x.sh", "gh pr view 1", 'true; ((gi"t" status) )', "gh pr comment 1 -F /missing/body.md",
  ]) {
    const quoted = `'${script.replaceAll("'", "'\\''")}'`;
    for (const form of [`su -c ${quoted}`, `su --command=${quoted}`, `su -c${quoted}`]) assert.equal(unreadRunner(form), "su", form);
    assert.equal(unreadRunner(`alias g=${quoted}`), "alias", script);
  }
  for (const command of ['su -c "eval $X"', `su -c "$X"'$G commit'`, `su -c "$X"'* commit'`]) assert.equal(unreadRunner(command), "su", command);
  for (const command of [
    "parallel echo ::: a", "ssh example-host 'echo git'", "mytool src/git", "mytool ./sh", "mytool 'fix the hook'",
    "mytool rc es nu", "alias ll='ls -la'", "mytool --tool=git", 'mytool "$(git log -1)"', 'mytool "$X is done"', "mytool 'cat notes.md'",
    "alias ..='cd ..'", 'mytool "renders (a) list"', "mytool \"insert into t values ('a')\"", 'mytool "select count(*) from t"',
    "mytool 'items[*].{a:b, c:d}'", 'mytool --format="{{.Names}} {{.Image}}"', 'mytool "$X"', 'mytool "a$X b"',
    'log "[info] starting"', 'log "[info] (a) done"', 'mytool "[1/3] building"', 'mytool --title "[WIP] x y"', 'mytool "[info] $X is done"',
    'mytool "[].{name:name, id:id}"', 'mytool "src/**/*.{ts, tsx}"', "mytool '*/5 * * * * x'", 'mytool "{a,b} c"', 'mytool "x? (a) b"', 'mytool "[[:alpha:]] x"', 'mytool "[]a] x"', 'mytool "git? x?y"'.replace("git?", "gitt?"),
    'mytool "{x} y"', 'mytool "[ab x"', 'mytool "g[ab x"', 'mytool "?????? x"', 'mytool "{g}?t x"', 'mytool "x (a) g[t y"', 'mytool "gi?? x"', 'mytool "x* y"',
    'mytool "select * from t where a in (select (b) from c)"',
  ]) {
    assert.deepEqual(bashPosts(command, repo, home), [], command);
  }
});

test("a long glob or brace expansion among an unread command's words is decided at once", () => {
  const start = Date.now();
  for (const glob of ["*", "*?", "[a]*", "*x", "[", "[[:a", "[[:a:]", "{", "{}", "{,", "{a,b}", "(", "a,", "{a..b}", "?", "[]"]) {
    const word = glob.repeat(3000);
    const many = `${glob.repeat(9)}x `.repeat(2000);
    for (const text of [`${word}x done`, `{${word}}x done`, `(a) ${word}x`, `(a) ${many}`]) bashPosts(`mytool '${text}'`, repo, home);
  }
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
  assert.deepEqual(bashPosts(`mytool '${"*".repeat(3000)}x done'`, repo, home), []);
  bashPosts(`mytool '${"{".repeat(200_000)}x done'`, repo, home);
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
  // One past what the parser works through is taken as one that can give a run name.
  for (const word of ["*".repeat(6000) + "x", `{${"a,".repeat(101)}b}`, `{${"a,".repeat(300)}b}`, "{a,b}".repeat(8)]) {
    assert.equal(unreadRunner(`mytool '${word} done'`), "mytool");
  }
});

test("a wrapper applet, a zsh precommand modifier and each command of a find are read past", () => {
  for (const command of [
    "busybox env git commit -m M",
    "toybox env git commit -m M",
    "busybox timeout 3 git commit -m M",
    "toybox timeout 3 git commit -m M",
    "sudo busybox env git commit -m M",
    "busybox nohup busybox nice git commit -m M",
    "noglob git commit -m M",
    "nocorrect git commit -m M",
    "- git commit -m M",
    "noglob =git commit -m M",
    "noglob command git commit -m M",
    "builtin noglob git commit -m M",
    "find . -exec git commit -m M \\;",
    "find . -execdir git commit -m M ';'",
    "find . -ok git commit -m M \\;",
    "find . -okdir env git commit -m M \\;",
    "find . -exec rm {} + -exec git commit -m M \\;",
    "find . -exec ls + {} \\; -exec git commit -m M \\;",
    "sudo find . -exec sh -c 'git commit -m M' \\;",
    "trap 'git commit -m M' EXIT",
    "trap -- 'git commit -m M' INT TERM",
  ]) {
    assert.deepEqual(texts(command), [["this commit message", "M"]], command);
  }
  for (const command of ["trap -p EXIT", "trap -l", "trap - EXIT", "trap '' INT", "trap EXIT", "busybox ls git", "emulate sh"]) {
    assert.deepEqual(texts(command), [], command);
  }
  assert.ok(texts("find . -exec git commit -m {} \\;")[0]?.[1]?.includes(UNKNOWN));
  assert.ok(bashPosts("find . -exec {} \\;", repo, home)[0]?.unreadName !== undefined);
  assert.ok(unreadShell("emulate sh -c 'git commit -m M'") !== undefined);
  assert.ok(unreadShell("emulate -LR zsh -c 'git commit -m M'") !== undefined);
  assert.ok(unreadShell("emulate sh $X") !== undefined);
  assert.equal(bashPosts('trap "git commit -m $X" EXIT', repo, home)[0]?.unreadScript, "trap git commit -m $X");
  assert.deepEqual(texts("find . -exec git commit -m + \\;"), [["this commit message", "+"]]);
  // The message of a commit in the folder of each file found is checked now, whichever repository that is.
  assert.equal(bashPosts("find . -exec git commit -m M \\;", repo, home)[0]?.message, true);
  assert.equal(bashPosts("find . -execdir git commit -m M \\;", repo, home)[0]?.message, undefined);
});

test("a file a trap or find -execdir posts is read as one whose text isn't known", () => {
  for (const command of [
    "trap 'gh issue comment 1 -F sub/body.md' EXIT",
    `trap 'gh issue comment 1 -F ${join(repo, "sub", "body.md")}' EXIT`,
    "find . -execdir gh issue comment 1 -F sub/body.md \\;",
  ]) {
    assert.ok(texts(command)[0]?.[1]?.includes(UNKNOWN), command);
  }
  assert.deepEqual(texts("find . -exec gh issue comment 1 -F sub/body.md \\;"), [
    ["the body of this comment, from sub/body.md", "From a file.\n"],
  ]);
});

test("a git or gh word the shell fills in is refused where it can change the command or add options to a post", () => {
  const word = (command: string) => bashPosts(command, repo, home)[0]?.unreadWord;
  for (const [command, filled] of [
    // The subcommand.
    ["git $X -m M", "$X"],
    ["git -C sub $X -m M", "$X"],
    ["git $OPTS commit -m M", "$OPTS"],
    ["gh $X 5 --body M", "$X"],
    ["gh -R o/r pr $X 5 --body M", "$X"],
    ["gh pr \"$(echo comment | cat -n)\" 5 --body M", "$(echo comment | cat -n)"],
    ["for s in status log; do git $s; done", "$s"],
    // The script's own parameters.
    ['g() { git "$@"; }; g commit -m M', "$@"],
    ['g() { git $*; }; g commit -m M', "$*"],
    ['g() { git "$1" -m M; }; g commit', "$1"],
    ['c() { git commit "$@"; }; c -m M', "$@"],
    ['c() { git commit "${@:2}"; }; c x -m M', "${@:2}"],
    ["c() { git commit $*; }; c -m M", "$*"],
    ['t() { git tag v1 "$@"; }; t -m M', "$@"],
    ['c() { gh pr comment 5 "$@"; }; c --body M', "$@"],
    ['a() { gh api "$@"; }; a repos/o/r/issues -f title=T', "$@"],
    ['a() { gh api repos/o/r/issues "$1"; }; a -ftitle=T', "$1"],
    ["sh -c 'git \"$@\"' _ commit -m M", "$@"],
    ['set -- commit -m M; git "$@"', "$@"],
    // An array.
    ['args=(--body M); gh pr comment 5 "${args[@]}"', "${args[@]}"],
    ['args=(--body M); gh pr comment 5 "${args[*]}"', "${args[*]}"],
    ["args=(--body M); gh pr comment 5 $args", "$args"],
    ["args+=(--body M); gh pr comment 5 ${args}", "${args}"],
    ["args=(--body M); gh pr comment 5 ${(@)args}", "${(@)args}"],
    ["args=(--body M); eval 'gh pr comment 5 $args'", "$args"],
    ...[
      '${1+"$@"}', '${1:+"$@"}', "$argv", "${argv}", "${=a}", "${^a}", "${~a}", "$=a", "$=x", "$^a", "$~a", "$==a", "${a[1,2]}", "${x:-$a}",
      '${x:-"${a[@]}"}', "${(f)x}", "${a[@]:1}", "${@:1}", "${!x}", "${a[(R)-*]}", "${a[${b[1]},2]}",
    ].flatMap((list): [string, string][] => [
      [`a=(-m M); git commit ${list}`, list], [`a=(--body M); gh pr comment 5 ${list}`, list],
    ]),
  ] as const) {
    assert.equal(word(command), filled, command);
  }
  for (const command of [
    'v() { gh pr view "$1"; }; v 12', 'v() { gh pr view "$@"; }; v 12', 'l() { git log "$@"; }; l -5',
    'git -C "$DIR" status', 'gh -R "$REPO" pr list', 'gh run view "$ID"', 'gh browse "$FILE"', 'gh api "repos/o/r/pulls/$1"',
    'files=(a b); git add "${files[@]}"',
  ]) {
    assert.deepEqual(bashPosts(command, repo, home), [], command);
  }
  // A lone variable among a post's operands is the operand, and an array's one element or its length is one word.
  for (const command of [
    'gh pr comment "$PR" --body M', "gh pr comment $1 --body M", 'ids=(1 2); gh pr comment "${ids[0]}" --body M',
    'ids=(1 2); gh pr comment "${#ids[@]}" --body M', 'ids=(1 2); gh pr comment "${ids[$i]}" --body M',
    'ids=(1 2); gh pr comment "${ids[-1]}" --body M', 'gh pr comment "${PR:-5}" --body M', 'gh pr comment "$(pr "$@")" --body M',
  ]) {
    assert.deepEqual(texts(command), [["the body of this comment", "M"]], command);
  }
});

test("a name the script defines isn't read as the command it's known as", () => {
  const body = "gh issue comment 1 -F -";
  for (const command of [`echo x | ${body}`, `echo=1; echo x | ${body}`]) {
    assert.deepEqual(texts(command), [["the body of this comment", "x\n"]], command);
  }
  for (const command of [
    `echo() { :; }; echo x | ${body}`,
    `echo () { :; }; echo x | ${body}`,
    `function echo { :; }; echo x | ${body}`,
    `"echo"() { :; }; echo x | ${body}`,
    `alias echo=date\necho x | ${body}`,
    `echo() { :; }; x=\`echo x | ${body}\``,
    `alias a=b echo='date'\necho x | ${body}`,
    `g() { echo x | ${body}; }; echo() { :; }; g`,
    `echo() { :; }; eval 'echo x | ${body}'`,
    `echo() { :; }; gh issue comment 1 -b "$(echo x)"`,
    `echo() { :; }; echo x > out.md; gh issue comment 1 -F out.md`,
  ]) {
    assert.ok(texts(command)[0]?.[1]?.includes(UNKNOWN), command);
  }
  assert.equal(unreadRunner('rg() { :; }; rg git'), "rg");
  // A heredoc's body is text, so a name it mentions isn't defined, unless the shell itself runs it.
  for (const prose of ["Use cat() here", "The function cat reads"]) {
    for (const end of ["'EOF'", "EOF"]) {
      const commit = `git commit -m "$(cat <<${end}\n${prose}\nEOF\n)"`;
      for (const command of [commit, `git add . && ${commit}`]) {
        assert.deepEqual(texts(command), [["this commit message", prose]], command);
      }
    }
  }
  assert.deepEqual(texts(`git commit -m "$(cat <<'EOF'\nUse cat() in $(this)\nEOF\n)"`), [["this commit message", "Use cat() in $(this)"]]);
  for (const command of [
    `bash <<'EOF'\necho() { :; }\necho x | ${body}\nEOF`,
    `bash <<'EOF'\n:\nEOF\necho() { :; }; echo x | ${body}`,
    `echo() { :; }; cat <<'EOF'\n:\nEOF\necho x | ${body}`,
    `cat <<EOF\n$(echo() { :; }; echo x | ${body})\nEOF`,
    ...[".", "source", "builtin .", "command -p .", "X=1 .", "X=1 command source", "=source"].map((run) =>
      `${run} /dev/stdin <<'EOF'\necho() { :; }\nEOF\necho x | ${body}`),
    `eval "$(cat <<'EOF'\necho() { :; }\nEOF\n)"; echo x | ${body}`,
    `echo() { :; }; eval "cat <<'EOF'\n:\nEOF\necho x | ${body}"`,
    `alias e=eval; e "$(cat <<'EOF'\necho() { :; }\nEOF\n)"; echo x | ${body}`,
  ]) {
    assert.ok(texts(command).some(([, text]) => text?.includes(UNKNOWN)), command);
    assert.ok(!texts(command).some(([, text]) => text === "x\n"), command);
  }
  assert.deepEqual(texts("rg git"), []);
});

test("input the parser doesn't know, and output that goes to a file or comes from a pattern, is unknown text", () => {
  const body = "gh issue comment 1 -F -";
  for (const command of [
    body,
    "git commit -F -",
    "gh issue comment 1 -F /dev/stdin",
    "gh issue comment 1 -F /dev/fd/3 3< notes.md",
    "gh issue comment 1 -F /dev/fd/3 3< notes.md <<< a",
    `exec < notes.md; ${body}`,
    `echo X | bash -c '${body}'`,
    `echo X | eval '${body}'`,
    `echo a > out.md | ${body}`,
    `printf a >> out.md | ${body}`,
    `cat <<< a > out.md | ${body}`,
    'gh issue comment 1 -b "$(echo a > out.md)"',
    `echo *.md | ${body}`,
    `echo {a,b} | ${body}`,
    `echo a?.md > out.md; gh issue comment 1 -F out.md`,
  ]) {
    assert.ok(texts(command)[0]?.[1]?.includes(UNKNOWN), command);
  }
  for (const command of [`echo a 2> err | ${body}`, "gh issue comment 1 -F /dev/stdin <<< a", "echo a > out.md; gh issue comment 1 -F out.md", `echo '*' | ${body}`]) {
    assert.ok(/^[a*]\n$/.test(texts(command)[0]?.[1] ?? ""), command);
  }
});

test("a substitution that runs a command in braces, zsh's e flag and an array's comment with a quote aren't read", () => {
  const unread = (command: string) => bashPosts(command, repo, home).find((p) => p.unreadSyntax !== undefined);
  for (const command of [
    "x=${ git commit -m M; }", 'echo "${ git commit -m M; }"', "x=${| git commit -m M; }", "x=${\ngit commit -m M; }",
    "echo ${(e)x}", "echo ${(Qe)x}", 'echo "${(e)x}"',
    "a=(x # it's\n y); git commit -m M", "a=(x # (\n y); git commit -m M", "a=(x # 1)\n y); git commit -m M", 'a=(x # "\n y); git commit -m M',
    "a=(x # `\n y); git commit -m M", "a=(# $(x)\n y); git commit -m M", "a=(# $x\n y); git commit -m M", "a=(# x\\\n y); git commit -m M",
  ]) {
    assert.ok(unread(command) !== undefined, command);
  }
  for (const command of ["echo ${x}", "echo ${(L)x}", "echo ${x:-e}", "a=(x # a note\n y)", "a=(x#'y' z)"]) {
    assert.deepEqual(bashPosts(command, repo, home), [], command);
  }
  assert.deepEqual(texts("a=(x # a note\n y); git commit -m M"), [["this commit message", "M"]]);
});

test("after a cd that may not move the shell, and in a function's body, a relative file isn't known", () => {
  const post = "gh issue comment 1 -F sub/body.md";
  const full = `gh issue comment 1 -F ${join(repo, "sub", "body.md")}`;
  for (const before of [
    'cd "$X"; ', "cd -; ", "popd; ", "eval 'cd /other'; ", "eval 'eval \"cd /other\"'; ", ". /dev/stdin <<< 'cd /other'; ",
    "cd /other & ", "cd /other | true; ", "cd /other |& true; ", "true | cd /other; ", "if true; then cd /other; fi & ",
    "if true; then cd /other; fi | cat; ", "true | while read -r x; do cd /other; done; ",
  ]) {
    assert.ok(texts(before + post)[0]?.[1]?.includes(UNKNOWN), before);
    // No repository's allowlist applies there, and a full path is still read.
    const [found] = bashPosts(before + full, repo, home);
    assert.deepEqual([found?.text, found?.unsure], ["From a file.\n", true], before);
    assert.equal(texts(`${before}cd ${repo}; ${post}`)[0]?.[1], "From a file.\n", before);
  }
  for (const command of [
    `f() { ${post}; }; cd /other; f`, `f() { { ${post}; }; }`, `f() { cd sub; gh issue comment 1 -F body.md; }`,
    "f() { echo x > out.md; gh issue comment 1 -F out.md; }", "f() { echo x > out.md; }; gh issue comment 1 -F out.md",
  ]) {
    assert.ok(texts(command)[0]?.[1]?.includes(UNKNOWN), command);
  }
  for (const command of [`f() { ${full}; }`, `f() { cd ${repo}; ${post}; }`, `f() { :; }; ${post}`, `true && cd . && ${post} | cat`, `eval ':'; ${post}`, `true & ${post}`]) {
    assert.deepEqual(texts(command)[0]?.[1], "From a file.\n", command);
  }
  // A post in a function's body still goes by the folder's own allowlist.
  assert.equal(bashPosts("f() { gh issue comment 1 -b B; }", repo, home)[0]?.unsure, undefined);
});
