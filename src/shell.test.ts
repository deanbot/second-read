import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShell, UNKNOWN, UNKNOWN_END } from "./shell.ts";

const words = (source: string) => parseShell(source).map((c) => c.words);

test("parseShell splits words the way bash quotes them", () => {
  assert.deepEqual(words(`gh pr create --title 'It''s "done"' --body "a \\"b\\" \\$c" x\\ y $'l1\\nl2'`), [
    ["gh", "pr", "create", "--title", `Its "done"`, "--body", `a "b" $c`, "x y", "l1\nl2"],
  ]);
  assert.deepEqual(words(`echo "one \\\n two"`), [["echo", "one  two"]]);
});

test("parseShell splits lists, pipes and subshells into commands, in order", () => {
  assert.deepEqual(words(`cd sub && gh issue list; (git status) | cat || true & echo done # a comment`), [
    ["cd", "sub"],
    ["gh", "issue", "list"],
    ["git", "status"],
    ["cat"],
    ["true"],
    ["echo", "done"],
  ]);
  assert.deepEqual(words(`if true; then git commit -m x; fi\nfor f in a; do echo $f; done`).slice(0, 3), [
    ["true"],
    ["git", "commit", "-m", "x"],
    ["for", "f", "in", "a"],
  ]);
});

test("parseShell reads a heredoc in a command substitution, as agents write bodies", () => {
  const [cat, command] = parseShell(`gh pr create --title T --body "$(cat <<'EOF'\nFirst line.\n\nSecond, $NOT_A_VAR.\nEOF\n)"`);
  assert.deepEqual(cat?.words, ["cat"]);
  assert.deepEqual(command?.words, ["gh", "pr", "create", "--title", "T", "--body", "First line.\n\nSecond, $NOT_A_VAR."]);
});

test("parseShell keeps the commands inside substitutions, ahead of the command they're in", () => {
  assert.deepEqual(words(`PR_URL=$(gh pr create -t T -b "B") && echo "$PR_URL"`), [
    ["gh", "pr", "create", "-t", "T", "-b", "B"],
    [`PR_URL=${UNKNOWN}$(gh pr create -t T -b "B")${UNKNOWN_END}`],
    ["echo", `${UNKNOWN}$PR_URL${UNKNOWN_END}`],
  ]);
  assert.deepEqual(words("echo `git commit -m \"Inside \\`nested\\`\"`").slice(0, 2), [
    ["nested"],
    ["git", "commit", "-m", `Inside ${UNKNOWN}\`nested\`${UNKNOWN_END}`],
  ]);
  assert.deepEqual(words(`cat <<EOF\nNow: $(gh issue close 3)\nEOF`).slice(0, 2), [["cat"], ["gh", "issue", "close", "3"]]);
  assert.deepEqual(words(`diff <(gh pr view 1) b`)[0], ["gh", "pr", "view", "1"]);
});

test("parseShell records the files a command's output goes to", () => {
  assert.deepEqual(parseShell(`cat > body.md <<'EOF'\nB\nEOF`)[0], {
    words: ["cat"],
    stdin: { text: "B\n" },
    writes: [{ file: "body.md", append: false }],
  });
  assert.deepEqual(parseShell(`echo x >> log 2> err &> all`)[0]?.writes, [
    { file: "log", append: true },
    { file: "all", append: false },
  ]);
});

test("parseShell gives a command its heredoc, here-string, file or piped input", () => {
  const [heredoc] = parseShell(`gh issue comment 4 --body-file - <<-EOF\n\tHello\n\tEOF\n`);
  assert.deepEqual(heredoc?.stdin, { text: "Hello\n" });
  assert.deepEqual(parseShell(`gh pr review 5 -F - <<< "Looks good"`)[0]?.stdin, { text: "Looks good\n" });
  assert.deepEqual(parseShell(`gh pr comment 5 -F - < notes.md 2>&1`)[0]?.stdin, { file: "notes.md" });
  const piped = parseShell(`cat <<'EOF' | gh pr comment 5 -F -\nPiped body\nEOF`);
  assert.deepEqual(piped[1]?.stdin, { text: "Piped body\n" });
  assert.deepEqual(parseShell(`echo -n "short" | gh pr comment 5 -F -`)[1]?.stdin, { text: "short" });
  assert.deepEqual(parseShell(`printf '%s\\n' "line" | gh pr comment 5 -F -`)[1]?.stdin, { text: "line\n" });
});

test("parseShell marks what the shell fills in only when it runs", () => {
  const marked = (source: string) => UNKNOWN + source + UNKNOWN_END;
  assert.deepEqual(words(`gh pr create --body "Fix for $USER in \${HOME}" --title "$(date)" -t \`whoami\``), [
    ["date"],
    ["whoami"],
    ["gh", "pr", "create", "--body", `Fix for ${marked("$USER")} in ${marked("${HOME}")}`, "--title",
      marked("$(date)"), "-t", marked("`whoami`")],
  ]);
  const [heredoc] = parseShell(`gh issue comment 4 -F - <<EOF\nCost: $AMOUNT, not \\$5\nEOF`);
  assert.deepEqual(heredoc?.stdin, { text: `Cost: ${marked("$AMOUNT")}, not $5\n` });
  const [piped] = parseShell(`git log -1 | gh pr comment 5 -F -`).slice(1);
  assert.deepEqual(piped?.stdin, { text: marked("the output of git log -1") });
  assert.deepEqual(words(`echo $((1 + 2)) <(ls)`), [["ls"], ["echo", marked("$((1 + 2))"), marked("<(ls)")]]);
});

test("parseShell marks each word that is an unquoted glob or brace expansion, and leaves quoted ones as written", () => {
  const patterns = (source: string) => parseShell(source).map((c) => c.patterns);
  assert.deepEqual(patterns(`/bin/gi? a* b`), [["glob", "glob", false]]);
  assert.deepEqual(patterns(`x <(y) a*`), [undefined, [false, false, "glob"]]);
  for (const word of [`gi*`, `gi?`, `gi[t]`, `"$HOME"/bin/gi?`, `/b?n/git`, `gi[t"]"`]) {
    assert.deepEqual(patterns(`${word} commit`), [["glob", false]], word);
  }
  // A brace expansion is one whatever else the word has.
  for (const word of [`{git,x}`, `{a..b}`, `{{x},git}`, `{'}',git}`, `{x},y}`, `{a*,b}`, `*{a,b}`]) {
    assert.deepEqual(patterns(`${word} commit`), [["brace", false]], word);
  }
  // Quoted, escaped or filled-in parts are taken as written, and a [ or { that opens nothing isn't a pattern.
  for (const word of [`'gi?'`, `gi\\?`, `gi'?'`, `"gi*"`, `$'gi?'`, `'['x]`, `"{"a,b}`, `{a','b}`, `{a},`, `gi{t}`, `{}`, `gi[`, `[`, `[[`, `\${x}`]) {
    assert.deepEqual(patterns(`${word} commit`), [undefined], word);
  }
  // A lone { opens a group, which is dropped with the flag beside it.
  assert.deepEqual(parseShell(`{ a* x; }`)[0], { words: ["a*", "x"], expands: true, patterns: ["glob", false] });
  assert.deepEqual(parseShell(`if [ -f x ]; then y; fi`).map((c) => c.patterns), [undefined, undefined]);
});

test("parseShell reads an array assignment as one word, and keeps the commands of a substitution in it", () => {
  assert.deepEqual(parseShell(`files=(src/*.ts "a b")`), [{ words: ["files=(src/*.ts a b)"] }]);
  assert.deepEqual(words(`x+=(a*) y`), [["x+=(a*)", "y"]]);
  assert.deepEqual(words(`x=($(gh pr view 1) b); z`), [["gh", "pr", "view", "1"], [`x=(${UNKNOWN}$(gh pr view 1)${UNKNOWN_END} b)`], ["z"]]);
  // zsh's glob qualifiers nest inside, and the array ends at its own ), inside a subshell too.
  assert.deepEqual(words(`(x=(*(.)); y)`), [["x=(* ( . ))"], ["y"]]);
  // Quoted, or with a space before the (, it isn't an array.
  assert.deepEqual(words(`"x"=(a)`), [["x=", "a"]]);
  // A process substitution's commands are kept too.
  for (const sub of [`<(gh pr view 1)`, `>(gh pr view 1)`, `=(gh pr view 1)`]) {
    assert.deepEqual(words(`x=(a ${sub})`), [["gh", "pr", "view", "1"], [`x=(a ${UNKNOWN}${sub}${UNKNOWN_END})`]], sub);
  }
});

test("parseShell keeps going past text it can't finish, so nothing is skipped", () => {
  assert.deepEqual(words(`gh pr comment 5 --body "never closed`), [["gh", "pr", "comment", "5", "--body", "never closed"]]);
  assert.deepEqual(parseShell(`git commit -F - <<EOF\nno end`)[0]?.stdin, { text: "no end\n" });
});
