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

test("parseShell reads a line continuation as joining the text around it", () => {
  const words = (source: string) => parseShell(source).map((c) => c.words);
  const X = "\u{E000}$X\u{E001}";
  assert.deepEqual(words('c "a $\\\nX b"'), [["c", `a ${X} b`]]);
  assert.deepEqual(words("c a$\\\n\\\nX"), [["c", `a${X}`]]);
  assert.deepEqual(parseShell("c $\\\nX")[0]?.patterns, [false, "split"]);
  assert.deepEqual(words("c $=\\\nX $\\\n@"), [["c", "\u{E000}$=X\u{E001}", "\u{E000}$@\u{E001}"]]);
  assert.deepEqual(words("gi\\\nt status &&\\\ngit log |\\\n cat"), [["git", "status"], ["git", "log"], ["cat"]]);
  assert.deepEqual(words("c '$\\\nX' \"$\\\n b\""), [["c", "$\\\nX", "$ b"]]);
  assert.deepEqual(parseShell("c <<< \\\n a")[0]?.stdin, { text: "a\n" });
  assert.deepEqual(parseShell("c < \\\n a")[0]?.stdin, { file: "a" });
  // Where it joins two characters into one operator, it's syntax the parser doesn't read.
  for (const source of ['c "$\\\n(d)"', "c $\\\n{X}", "c $\\\n'a'", "c <\\\n<E\na\nE", "c <\\\n(d)", "c 3\\\n<a", "c <<\\\n-E\n\ta\n\tE\nd", "c &\\\n>a", "c >\\\n>a"]) {
    assert.ok(parseShell(source).some((c) => c.unread !== undefined), source);
  }
});

test("parseShell ends a heredoc at its delimiter as the shell joins its lines", () => {
  const read = (source: string) => parseShell(source).map((c) => [c.words.join(" "), c.stdin && "text" in c.stdin ? c.stdin.text : undefined]);
  assert.deepEqual(read("c <<E\na \\\nE\nb\nE\nd"), [["c", "a E\nb\n"], ["d", undefined]]);
  assert.deepEqual(read("c <<EOF\na\nEO\\\nF\nd"), [["c", "a\nEO"], ["d", undefined]]);
  assert.deepEqual(read("c <<E\na \\\\\nE\nd"), [["c", "a \\\n"], ["d", undefined]]);
  assert.deepEqual(read("c <<'E'\na \\\nE\nd"), [["c", "a \\\n"], ["d", undefined]]);
  // With <<-, a joined line keeps its tabs.
  assert.deepEqual(read("c <<-EF\n\ta\n\tE\\\n\tF\nb\n\tEF\nd"), [["c", "a\nE\tF\nb\n"], ["d", undefined]]);
  assert.deepEqual(read("c <<-EF\n\ta\n\tE\\\nF\nd"), [["c", "a\nE"], ["d", undefined]]);
  // After an empty line the shells differ, so it's syntax the parser doesn't read.
  const unread = (source: string) => parseShell(source).some((c) => c.unread !== undefined);
  assert.equal(unread("c <<-EF\n\t\\\n\tEF\nb\nEF"), true);
  assert.equal(unread("c <<-EF\n\\\nEF"), false);
  assert.equal(unread("c <<EF\n\\\n\tEF\nEF"), false);
});

test("parseShell drops a command substitution's trailing newlines in time linear in their number", () => {
  const start = performance.now();
  const [command] = parseShell(`c "$(printf '%s' '${"\n".repeat(200_000)}a\n\n')"`).slice(-1);
  assert.ok(performance.now() - start < 2000);
  assert.equal(command?.words[1]?.length, 200_001);
});

test("parseShell reads a long run of backslashes in a heredoc at once", () => {
  const start = performance.now();
  parseShell(`c <<E\n${"\\".repeat(200_000)}a\nE`);
  assert.ok(performance.now() - start < 2000);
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
  for (const word of [`'gi?'`, `gi\\?`, `gi'?'`, `"gi*"`, `$'gi?'`, `'['x]`, `"{"a,b}`, `{a','b}`, `{a},`, `gi{t}`, `{}`, `gi[`, `[`, `"\${x}"`]) {
    assert.deepEqual(patterns(`${word} commit`), [undefined], word);
  }
  // An unquoted part the shell fills in can be split, but a number can't.
  for (const word of ["${x}", "$x", "a$(b)", "`b`", '"a"$1', "$@", "$=x"]) assert.deepEqual(patterns(`c ${word}`).at(-1), [false, "split"], word);
  for (const word of ['"$x"', "$((1))", "$#", "$?", "$$", "$'a'", '$"a"', "a$", "\\$x", "'$x'"]) assert.deepEqual(patterns(`c ${word}`), [undefined], word);
  // A lone { opens a group, which is dropped with the flag beside it.
  const { block: _, ...group } = parseShell(`{ a* x; }`)[0]!;
  assert.deepEqual(group, { words: ["a*", "x"], expands: true, patterns: ["glob", false] });
  assert.deepEqual(parseShell(`if [ -f x ]; then y; fi`).map((c) => c.patterns), [undefined, undefined]);
});

test("parseShell reads an array assignment as one word, and keeps the commands of a substitution in it", () => {
  assert.deepEqual(parseShell(`files=(src/*.ts "a b")`), [{ words: ["files=(src/*.ts a b)"] }]);
  assert.deepEqual(parseShell("files=(a # a note\n b)"), [{ words: ["files=(a b)"] }]);
  assert.deepEqual(words(`x+=(a*) y`), [["x+=(a*)", "y"]]);
  assert.deepEqual(words(`x=($(gh pr view 1) b); z`), [["gh", "pr", "view", "1"], [`x=(${UNKNOWN}$(gh pr view 1)${UNKNOWN_END} b)`], ["z"]]);
  // zsh's glob qualifiers nest inside, and the array ends at its own ), inside a subshell too.
  assert.deepEqual(words(`(x=(*(.)); y)`), [["x=(*(.))"], ["y"]]);
  assert.deepEqual(words(`x=(a (b) c); y`), [["x=(a ( b ) c)"], ["y"]]);
  // Quoted, it isn't an array, but a word with parentheses after its text.
  assert.deepEqual(parseShell(`"x"=(a) b`), [{ words: ["x=(a)", "b"], patterns: ["glob", false] }]);
  // A process substitution's commands are kept too.
  for (const sub of [`<(gh pr view 1)`, `>(gh pr view 1)`, `=(gh pr view 1)`]) {
    assert.deepEqual(words(`x=(a ${sub})`), [["gh", "pr", "view", "1"], [`x=(a ${UNKNOWN}${sub}${UNKNOWN_END})`]], sub);
  }
});

test("parseShell reads the commands of each case item as commands, and marks a case it can't read to its end", () => {
  const unread = (source: string) => parseShell(source).filter((c) => c.unread !== undefined).map((c) => c.unread);
  assert.deepEqual(words(`case x in *) git commit -m M;; esac`), [["git", "commit", "-m", "M"]]);
  // Several patterns, a leading (, items over several lines, and a last item with no ;;.
  assert.deepEqual(words(`case "$1" in\n  a|b) echo a ;;\n  (c)\n    git commit -m M\n    ;;\n  *) true\nesac\nnext`), [
    ["echo", "a"],
    ["git", "commit", "-m", "M"],
    ["true"],
    ["next"],
  ]);
  // Every way an item ends, bash's and zsh's, and zsh's case x { … }, with a group in an item.
  assert.deepEqual(words(`case x in a) b;& c) d;;& e) f;| g) h;; esac`), [["b"], ["d"], ["f"], ["h"]]);
  assert.deepEqual(words(`case x { a) { b; } ;; c) d;; }; e`), [["b"], ["d"], ["e"]]);
  assert.deepEqual(unread(`case x { a) { b; } ;; c) d;; }; e`), []);
  assert.deepEqual(words(`case x { a) { b; } }; e`), [["b"], ["e"]]);
  // A function's body in an item is a group too.
  assert.deepEqual(words(`case x { a) function f { b; } ;; c) d;; }`), [["b"], ["d"]]);
  assert.deepEqual(words(`case x { a) function { b; } ;; c) d;; }`), [["b"], ["d"]]);
  // esac as a command's word, and a comment between items.
  assert.deepEqual(words(`case x in a) echo esac;; esac`), [["echo", "esac"]]);
  assert.deepEqual(words(`case x in # c\n a) b;; # d\nesac`), [["b"]]);
  // A pattern's ) doesn't close the substitution or subshell the statement is in, and | in a pattern is no pipe.
  assert.deepEqual(words(`echo $(case x in a|b) git commit -m M;; esac) y`)[0], ["git", "commit", "-m", "M"]);
  assert.deepEqual(words(`(case x in a) b;; esac); c`), [["b"], ["c"]]);
  // Substitutions in the subject and the patterns run, and are read.
  assert.deepEqual(words(`case $(s) in $(p)|@(q|r)) b;; esac`), [["s"], ["p"], ["b"]]);
  // Nested in another case, in a function's body, and in a loop, as agents write it.
  assert.deepEqual(words(`case x in a) case y in b) c;; esac;; d) e;; esac`), [["c"], ["e"]]);
  assert.deepEqual(words(`f() { case x in a) b;; esac; }`), [["b"]]);
  assert.deepEqual(words(`for f in *.ts; do case "$f" in *.test.ts) continue;; *) echo "$f";; esac; done`), [
    ["for", "f", "in", "*.ts"],
    ["continue"],
    ["echo", `${UNKNOWN}$f${UNKNOWN_END}`],
  ]);
  // A heredoc in an item.
  assert.deepEqual(parseShell(`case x in a) cat <<EOF;;\nbody\nEOF\nb) c;; esac`).map((c) => c.stdin), [{ text: "body\n" }, undefined]);
  // The word case anywhere but first is a word.
  assert.deepEqual(words(`echo case a) b`), [["echo", "case", "a", "b"]]);
  assert.deepEqual(unread(`echo case a) b`), []);
  for (const source of [
    `case x in a) b`,
    `case x in a) b;;`,
    `case x a) b;; esac`,
    `case x in a b;; esac`,
    `case x in a bc) d;; esac`,
    `case x on a) b;; esac`,
    `case x in a) b ) c;; esac`,
    `case`,
    `case x in a) b;; esac;; esac`.slice(0, 18),
    `echo $(case x in a) b)`,
  ]) {
    assert.deepEqual(unread(source).length, 1, source);
  }
  assert.deepEqual(unread(`case x in a) git commit -m M`), ["case x in a) git commit -m M"]);
});

test("parseShell reads a function's body as commands, past its header", () => {
  for (const source of [
    `f() { git commit -m M; }`,
    `f () { git commit -m M; }`,
    `f( ) { git commit -m M; }`,
    `function f { git commit -m M; }`,
    `function f() { git commit -m M; }`,
    `function f\n{\n  git commit -m M\n}`,
    `f()\n{\n  git commit -m M\n}`,
    `f() ( git commit -m M )`,
    `function { git commit -m M; }`,
    `() { git commit -m M; }`,
  ]) {
    assert.deepEqual(words(source), [["git", "commit", "-m", "M"]], source);
  }
  assert.deepEqual(words(`if :; then f() { git commit -m M; }; fi`), [[":"], ["git", "commit", "-m", "M"]]);
  // A body's first command is in command position, past function NAME { or function {.
  for (const source of [`function f { (a); }`, `function { (a); }`, `function f { case x in y) a;; esac; }`]) {
    assert.deepEqual(words(source), [["a"]], source);
  }
  // A call of the function is a command of its own.
  assert.deepEqual(words(`f() { a; }; f x`), [["a"], ["f", "x"]]);
});

test("parseShell reads a word with parentheses straight after its text as one glob", () => {
  const read = (source: string) => parseShell(source).map(({ words, patterns }) => ({ words, patterns }));
  assert.deepEqual(read(`/bin/gi(t) commit`), [{ words: ["/bin/gi(t)", "commit"], patterns: ["glob", false] }]);
  for (const [source, word] of [
    [`"/bin/gi"(t) x`, "/bin/gi(t)"],
    [`@(git) x`, "@(git)"],
    [`!(x) x`, "!(x)"],
    [`gi(t|x)y x`, "gi(t|x)y"],
    [`gi((t)) x`, "gi((t))"],
    [`""(git) x`, "(git)"],
  ] as const) {
    assert.deepEqual(read(source), [{ words: [word, "x"], patterns: ["glob", false] }], source);
  }
  assert.deepEqual(read(`x a(b) c`), [{ words: ["x", "a(b)", "c"], patterns: [false, "glob", false] }]);
  // Quoted or escaped parentheses, a subshell, a ( after a blank and $(…) are read as before.
  assert.deepEqual(words(`x 'a(b)' a\\(b\\) "(" $(y)z`), [["y"], ["x", "a(b)", "a(b)", "(", `${UNKNOWN}$(y)${UNKNOWN_END}z`]]);
  assert.deepEqual(parseShell(`x 'a(b)'`)[0]?.patterns, undefined);
  assert.deepEqual(words(`(a) && b`), [["a"], ["b"]]);
  // Quotes, escapes and substitutions in the group are read as anywhere in a word.
  for (const [source, word] of [
    [`echo x(a|')'); b`, "x(a|))"],
    [`echo x(a|'('); b`, "x(a|()"],
    [`echo x(a|\\)); b`, "x(a|))"],
    [`echo x(a|\\(); b`, "x(a|()"],
    [`echo x(a|")"); b`, "x(a|))"],
  ] as const) {
    assert.deepEqual(words(source), [["echo", word], ["b"]], source);
  }
  for (const source of [`echo x(a|$(b))`, "echo x(a|`b`)", `echo x(a|<(b))`, `case x in y(a|$(b))) c;; esac`]) {
    assert.deepEqual(words(source)[0], ["b"], source);
  }
  assert.deepEqual(words(`case x in y(a|')')) b;; esac`), [["b"]]);
});

test("parseShell marks a reserved word in a place where it reads none, and reads everyday loops and tests as before", () => {
  const unread = (source: string) => parseShell(source).find((c) => c.unread !== undefined)?.unread;
  for (const [source, form] of [
    [`coproc git commit -m M`, "coproc git commit"],
    [`coproc N { git commit -m M; }`, "coproc N {"],
    [`coproc N ( git commit -m M )`, "coproc N ("],
    [`repeat 3 git commit -m M`, "repeat 3 git"],
    [`foreach x (a b) git commit -m M; end`, "foreach x ("],
    [`foreach x in a b; git commit -m M; end`, "foreach x in"],
    [`{ a; } always { git commit -m M; }`, "} always {"],
    [`function f g { git commit -m M; }`, "function f g"],
    [`function`, "function"],
    [`for x (a b) git commit -m M`, "for x ("],
    [`select x (a b) git commit -m M`, "select x ("],
    [`for ((i = 0; i < 1; i++)) git commit -m M`, "for ((…)) git"],
    [`for ((i = 0; i < 1; i++)) b <<< x`, "for ((…)) b"],
    [`if [[ -n x && -n y ]] b`, "]] b"],
    [`if [[ -n x ]] (b)`, "[[ -n x ]] ("],
    [`[[ -n x; b`, "[[ -n x; b"],
    [`[[ -n x`, "[[ -n x"],
    // time, with its -p, comes before any of them.
    [`time repeat 3 b`, "repeat 3 b"],
    [`time -p coproc b`, "coproc b"],
    // zsh closes a group at a } with no ; before it.
    [`{ a x } always { b }`, "} always"],
    [`if (a) { b } else { c }`, "} else"],
    [`if (a) { b } elif (c) { d }`, "} elif"],
    // A group, a substitution or a subshell that never closes, a ) in a comment being the comment's.
    [`echo x(a; b`, "x(a; b"],
    [`echo "$(a #)"; b`, `$(a #)"; b`],
    [`echo $(a x(b) #)`, "$(a x(b) #)"],
    [`cat <(a; b`, "<(a; b"],
    [`(a; b`, "(a; b"],
    ["echo `a; b", "`a; b"],
    // zsh's e and + glob qualifiers, which name a command, in any word that's a glob of files.
    [`echo xa(e:'b':)`, "xa(e:'b':)"],
    [`echo xa(+f)`, "xa(+f)"],
    [`ls *(.e{'b'})`, "*(.e{'b'})"],
    [`ls *(N+f)`, "*(N+f)"],
    [`ls *(N+'f')`, "*(N+'f')"],
    [`ls *(+1)`, "*(+1)"],
    [`ls x(a|e:b:)`, "x(a|e:b:)"],
    [`for x do c; done`, "for x do"],
    [`a ((b))`, "a ("],
    [`[[ -n x; b ]]`, "[[ -n x; b ]]"],
    [`ls (a|b)*(e:b:)`, "ls ("],
    [`x=(*(e:'b':))`, "*(e:'b':)"],
    [`echo x=(e:'b':)`, "x=(e:'b':)"],
    [`[[ -n *(#qe:b:) ]]`, "*(#qe:b:)"],
    // With #q, e takes any delimiter.
    [`echo xa(#qe|'b'|)`, "xa(#qe|'b'|)"],
    [`echo xa(#qe('b'))`, "xa(#qe('b'))"],
    // Parentheses that aren't arithmetic, a quote in ((…)), and expansions whose end isn't known.
    [`echo $(( 'a)' ))`, "(( 'a)' )"],
    [`echo $((b`, "((b"],
    [`echo \${x:-a; b`, "${x:-a; b"],
    [`echo \${x:-{}; b}`, "${x:-{}; b}"],
    [`echo "\${x#'"}'}" b`, `\${x#'"}'}" b`],
    [`echo $((b); c)`, "((b); c)"],
    [`((b); c)`, "((b); c)"],
    [`((b) )`, "((b) )"],
    [`((b) | (c))`, "((b) | (c))"],
    [`(("a"))`, `(("a"))`],
    [`(('a'))`, "(('a'))"],
    ["echo `coproc b`", "coproc b"],
    [`cat <<EOF\n$(coproc b)\nEOF`, "coproc b"],
    [`if [[ -n x ]] git commit -m M`, "]] git"],
    [`if [[ -n x ]] git commit -m ]]`, "]] git"],
    [`while [[ -n x ]] { git commit -m M; }`, "]] {"],
    [`done git commit -m M`, "done git commit"],
    [`a b () { c; }`, "a b ("],
  ] as const) {
    assert.equal(unread(source), form, source);
  }
  for (const source of [
    `for f in *.ts; do git add "$f"; done`,
    `for f in a b\ndo\n  echo "$f"\ndone`,
    `for f; do echo "$f"; done`,
    `for ((i = 0; i < 3; i++)); do echo $i; done`,
    `while read -r l; do echo "$l"; done < <(git log)`,
    `until false; do break; done`,
    `if [ -f x ]; then echo y; elif [[ -d z ]]; then echo z; else echo n; fi`,
    `[[ $x =~ ^(a|b)$ ]] && echo y`,
    `[[ x == "]]" ]] && echo y`,
    `[[ ( -n x ) ]] || echo y`,
    `select x in a b; do echo "$x"; break; done`,
    `if (cd x && git status); then echo y; fi`,
    `time (git status)`,
    `! (git status)`,
    `{ a; } > out; b`,
    `{ a; } && b`,
    `for ((i = 0, j = 1; i < 3 && j; i++)); do echo $i; done`,
    `if { a; } then b; fi`,
    `while { a; } do b; done`,
    `{ { a; } }`,
    `echo a } b`,
    `echo or else`,
    `x=$(a # it's one (b\n)`,
    `echo "$(cat <<'EOF'\nit's (one\nEOF\n)"`,
    `ls x@(jpeg|png) @(c++|d) x@(a|+(b))`,
    `time -p (git status)`,
    `ls *(.) *(/) *(om[1]) *(.N) *(Lk+10) x@(a|b).ts`,
    `[[ $x =~ ^(release|e+x)$ ]] && echo y`,
    `case x in v(ersion)) b;; esac`,
    `declare -a x=(e2e/*.ts)`,
    `((i++)); if ((i > 3)); then b; fi`,
    `(( a || b )) && c`,
    `if (( a > 0 && b > 0 )); then c; fi`,
    `((a, (b | c); d))`,
    `ls *(#qN) *(#q.)`,
    `echo "\${1:-{}}" \${1:-{}} "\${1:-{"a": 1}}" "\${1:-{} }" "\${x#'"'}" "\${x%'}'}" "\${1:?it's missing}" \${x//\\'/}`,
    `echo "\${x#'('}" 'a"}' "\${x%x(a|')')}" 'b"}'`,
    `echo $((1 + (2 * 3))) "\${x:$((i + 1)):2}" "\${x:-y}"`,
  ]) {
    assert.equal(unread(source), undefined, source);
  }
  // The commands of a substitution in an expansion or in arithmetic are read, past quotes in it.
  for (const source of [
    `echo "\${x:-$(b)}"`,
    "echo ${x:-`b`}",
    `echo \${x:-<(b)}`,
    `echo \${x:-=(b)}`,
    `echo \${x:-'}'$(b)}`,
    `echo \${x:-"}"$(b)}`,
    `echo \${x:-\\}$(b)}`,
    `echo \${x:-$'\\'}'$(b)}`,
    `echo \${x:-\${y:-$(b)}}`,
    `echo "\${x:-"}$(b)"}"`,
    `echo "\${x:-'$(b)'}"`,
    `echo "\${x#'"'}$(b)"`,
    `echo "\${x#'$(b)'}"`,
    `cat <<EOF\n\${x:-$(b)}\nEOF`,
    `echo $(( $(b) + 1 ))`,
    `echo "$(( ( $(b x) ) + 1 ))"`,
    "echo $((`b` + 1))",
    `echo $(( "$(b)" + 1 ))`,
    `echo $(( \${x:-$(b)} ))`,
    `(( $(b) > 1 ))`,
    `for ((i = $(b); ;)); do c; done`,
  ]) {
    assert.ok(words(source).some((w) => w[0] === "b"), source);
    assert.equal(unread(source), undefined, source);
  }
  assert.equal(words(`echo "\${x:-<(b)}"`).length, 1);
  for (const [source, read] of [
    [`ROOT="\${ROOT:-$(git rev-parse --show-toplevel)}"`, ["git", "rev-parse", "--show-toplevel"]],
    [`echo $(( $(date +%s) - START ))`, ["date", "+%s"]],
    [`echo "$(( $(wc -l < f) + 1 ))"`, ["wc", "-l"]],
  ] as const) {
    assert.deepEqual(words(source)[0], read, source);
    assert.equal(unread(source), undefined, source);
  }
  // What follows one is read as before.
  for (const source of [`(( a && b )); c`, `echo \${x:-'}'}; c`, `echo "\${x:-'}"; c`, `echo "\${1:-{}}"; c`, `echo \${1:-{}}; c`, `echo $(( (1) )); c`]) {
    assert.deepEqual(words(source).at(-1), ["c"], source);
  }
  for (const source of [`time case x in a) b;; esac`, `time -p (b)`, `{ a; } then b; fi`]) {
    assert.deepEqual(words(source).at(-1), ["b"], source);
  }
  // time stays in front of a plain command, for its own options.
  assert.deepEqual(words(`if time -v b; then c; fi`), [["time", "-v", "b"], ["c"]]);
  // A test is one command, its groups and operators its own.
  const test = ["[[", "$", "]]"];
  for (const source of [
    `case "$1" in a) if [[ x =~ (x|y) ]]; then b; fi;; esac`,
    `case x in a) [[ ( -n y ) ]] && b;; esac`,
    `[[ -d sub && main =~ (main|dev) ]] && b`,
    `if [[ -n "$f" && "$f" == x\n|| a < b ]]; then b; fi`,
    `[[ $x =~ ^(a|"(")$ ]] && b`,
  ]) {
    const commands = words(source);
    assert.equal(commands.length, 2, source);
    assert.deepEqual([commands[0]![0], commands[0]!.at(-1)], [test[0], test[2]], source);
    assert.deepEqual(commands[1], ["b"], source);
    assert.equal(unread(source), undefined, source);
  }
  assert.deepEqual(words(`[[ -n $(a) && b < <(c) ]]`).slice(0, 2), [["a"], ["c"]]);
  assert.deepEqual(words(`if (cd x && git status); then echo y; fi`), [["cd", "x"], ["git", "status"], ["echo", "y"]]);
});

test("parseShell reads a compound command's input and output as unknown", () => {
  const stdin = (source: string, name: string) => {
    const input = parseShell(source).find((c) => c.words[0] === name)?.stdin;
    return input && "text" in input ? input.text : input;
  };
  // What one gives a pipe, or a substitution, isn't what its last command prints.
  for (const source of [
    `case $x in a) echo one;; b) echo two;; esac | c`,
    `case $x in a) echo one;; esac | c`,
    `f() { echo one; } | c`,
    `f() { echo one } | c`,
    `f() echo one | c`,
    `function f { echo one; } | c`,
    `f() ( echo one ) | c`,
    `if a; then echo one; fi | c`,
    `for x in a; do echo one; done | c`,
    `while a; do echo one; done | c`,
    `{ echo one; echo two; } | c`,
    `(echo one; echo two) | c`,
    `(echo one) |\nc`,
  ]) {
    assert.equal(stdin(source, "c"), UNKNOWN + "the output of a compound command" + UNKNOWN_END, source);
  }
  assert.deepEqual(words(`c "$(case x in a) echo one;; esac)"`)[1], ["c", `${UNKNOWN}$(case x in a) echo one;; esac)${UNKNOWN_END}`]);
  assert.deepEqual(words(`c "$(echo one)"`)[1], ["c", "one"]);
  // Nor is what echo prints of a glob with a group, which may be files' names.
  assert.equal(stdin(`echo x(a|b) | c`, "c"), UNKNOWN + "the output of echo x(a|b)" + UNKNOWN_END);
  assert.deepEqual(words(`c "$(echo x(a|b))"`)[1], ["c", `${UNKNOWN}$(echo x(a|b))${UNKNOWN_END}`]);
  assert.equal(stdin(`echo 'x(a|b)' | c`, "c"), "x(a|b)\n");
  // What goes into one isn't known for any command in it, nor is a function's input when it's called.
  for (const source of [
    `echo X | (b; c)`,
    `echo X | { c; }`,
    `echo X |\n{ c; }`,
    `echo X | case x in a) c;; esac`,
    `echo X | while a; do c; done`,
    `echo X | if a; then c; fi`,
    `{ b; c; } <<EOF\nX\nEOF`,
    `{ b; c } <<< X`,
    `echo X | () { c; }`,
    `echo X | () { c }`,
    `echo X | function { c; }`,
    `(c) <<< X`,
    `while a; do c; done < x`,
    `case x in a) c;; esac <<< X`,
    `{ { c; }; } <<< X`,
    `f() { c; }`,
    `f() c`,
  ]) {
    assert.equal(stdin(source, "c"), UNKNOWN + "the input of the commands around it" + UNKNOWN_END, source);
  }
  // A command's own input is kept, and so is one after a compound command.
  for (const source of [`echo X | c`, `echo X |\nc`, `{ a; echo X | c; } <<< Y`, `{ a; }; echo X | c`, `if { a; } then echo X | c; fi`]) {
    assert.equal(stdin(source, "c"), "X\n", source);
  }
  for (const source of [`(c)`, `{ c; }`, `{ a; } <<< X; c`]) assert.equal(stdin(source, "c"), undefined, source);
  // A file a compound command writes, the } that closes it with no ; before it or not.
  for (const source of [`{ echo a; echo b } > x`, `f() { echo a; echo b } > x`]) {
    assert.deepEqual(parseShell(source).at(-1), { words: [], writes: [{ file: "x", append: false }] }, source);
    assert.ok(parseShell(source).slice(0, -1).every((c) => c.writes === undefined), source);
  }
  assert.deepEqual(parseShell(`echo a } > x`), [{ words: ["echo", "a", "}"], writes: [{ file: "x", append: false }] }]);
  assert.deepEqual(parseShell(`{ a; b; } > x`).at(-1), { words: [], writes: [{ file: "x", append: false }] });
});

test("parseShell keeps going past text it can't finish, so nothing is skipped", () => {
  assert.deepEqual(words(`gh pr comment 5 --body "never closed`), [["gh", "pr", "comment", "5", "--body", "never closed"]]);
  assert.deepEqual(parseShell(`git commit -F - <<EOF\nno end`)[0]?.stdin, { text: "no end\n" });
});
