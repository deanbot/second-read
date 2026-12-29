// Feeds the Claude Code plugin's hook made-up tool calls, as Claude Code would, and reads what it decides.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTerms } from "./checks.ts";
import { fakeClaude, transcript } from "./fake-claude.test.ts";
import { MACHINE_POSTS, NO_MACHINE_DETAIL } from "./machine-posts.test.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "dist", "cli.js");

const scratch = mkdtempSync(join(tmpdir(), "second-read-plugin-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const TERM = "example-private-project";
const home = join(scratch, "home");
const config = join(scratch, "config");
const repo = join(scratch, "repo");
for (const dir of [home, config, join(repo, "src")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(config, "config.toml"), `terms = ["${TERM}"]\n`);
writeFileSync(join(repo, ".second-read.toml"), 'exempt_files = ["src/**/*.test.ts"]\n');
writeFileSync(join(scratch, "gitconfig"), "[user]\n\tname = Example\n\temail = example@example.com\n");

// The model check runs a made-up claude, which passes every post unless a test says otherwise.
const fake = fakeClaude(join(scratch, "bin"));
const USER_TURN = "Please move the cache. I want it gone before my sister visits, she says the laptop is slow.";
const transcriptPath = join(scratch, "transcript.jsonl");
writeFileSync(transcriptPath, transcript([USER_TURN]));

const env: NodeJS.ProcessEnv = {
  PATH: `${fake.dir}:${process.env.PATH ?? ""}`,
  HOME: home,
  GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  SECOND_READ_CONFIG_DIR: config,
  CLAUDE_PLUGIN_DATA: join(scratch, "data"),
};
// The repository's allowlist is read only inside a git repository.
assert.equal(spawnSync("git", ["init", "-q", repo], { env }).status, 0);

function hook(call: string | object, command = [process.execPath, cli, "claude-hook"], extra: NodeJS.ProcessEnv = {}) {
  const input =
    typeof call === "string"
      ? call
      : JSON.stringify({ hook_event_name: "PreToolUse", cwd: repo, transcript_path: transcriptPath, ...call });
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd: scratch,
    input,
    encoding: "utf8",
    env: { ...env, ...extra },
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  // Never "allow", which would skip the user's own permission prompt.
  assert.doesNotMatch(result.stdout, /"allow"/);
  if (result.stdout === "") return { denied: false, reason: "" };
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, "PreToolUse");
  assert.equal(output.permissionDecision, "deny");
  return { denied: true, reason: output.permissionDecisionReason as string };
}

const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command, description: "Post it" } });

// The same change, written once with the made-up user's private project in it and once without.
const LEAKY = `Moves the cache, so ${TERM} can share it.`;
const CLEAN = "Moves the cache to the config folder.";
// What the made-up model flags in "private" mode, from the made-up user's turn.
const FAMILY = "Moves the cache before a family visit.";
// A term's finding shows its line, with the term masked.
const MASKED = /private term\s+"Moves the cache, so \[private term\] can share it\."/;

test("the hook denies a gh post with a private term, and lets the same post without it through", () => {
  const command = (body: string) => `gh pr create --title "Move the cache" --body "$(cat <<'EOF'\n${body}\nEOF\n)"`;
  const denied = hook(bash(command(LEAKY)));
  assert.ok(denied.denied);
  assert.match(denied.reason, /1 finding in the body of this pull request/);
  // The reason goes into the session, so it shows the line to change with the term masked.
  // A column on that line would tell the term's length, so only the line is given.
  assert.match(denied.reason, /\n {2}1\s+private term\s+"Moves the cache, so \[private term\] can share it\."/);
  assert.doesNotMatch(denied.reason, new RegExp(TERM));
  assert.deepEqual(hook(bash(command(CLEAN))), { denied: false, reason: "" });
});

test("the hook refuses a detail of the author's machine in a body and in a comment, and says how to rewrite it", () => {
  const posts = [
    (text: string) => bash(`gh pr create --title "Move the cache" --body "${text}"`),
    (text: string) => bash(`gh pr comment 5 --body "${text}"`),
    (text: string) => bash(`gh pr review 5 --comment --body "${text}"`),
  ];
  for (const post of posts) {
    for (const [text, detail] of MACHINE_POSTS) {
      const { reason } = hook(post(text));
      assert.match(reason, new RegExp(`machine detail +"[^"]*${detail}"`), text);
      assert.match(reason, /drop the number, or name only the measurement target's chip and memory/);
    }
    assert.equal(hook(post(NO_MACHINE_DETAIL)).denied, false);
  }
  assert.doesNotMatch(hook(posts[0]!(LEAKY)).reason, /drop the number/);
});

test("the hook checks gh api posts, such as a reply to an inline review comment", () => {
  const reply = (body: string) => `gh api repos/example/repo/pulls/7/comments -X POST -f body="${body}" -F in_reply_to=1`;
  assert.match(hook(bash(reply("Saved to ~/notes/today.md"))).reason, /home path/);
  assert.equal(hook(bash(reply(CLEAN))).denied, false);
  assert.equal(hook(bash(`gh api repos/example/repo/pulls/7/comments --jq '.[].body'`)).denied, false);
});

test("the hook checks git commit messages, and leaves other commands alone", () => {
  assert.match(hook(bash(`git add -A && git commit -m "${LEAKY}"`)).reason, /this commit message/);
  assert.equal(hook(bash(`git commit -m "${CLEAN}"`)).denied, false);
  assert.equal(hook(bash(`grep -r ${TERM} src`)).denied, false);
  assert.equal(hook({ tool_name: "Read", tool_input: { file_path: join(repo, TERM) } }).denied, false);
});

test("the hook finds the git commit behind a wrapper and checks its message, however its options' values are given", () => {
  for (const wrapper of [
    "env -iC .",
    "env --chdir .",
    "env --unset NAME",
    "sudo --chdir .",
    "sudo --user someone",
    "sudo -nu someone",
    "/usr/bin/env -iC .",
  ]) {
    const command = `${wrapper} git commit -m "${LEAKY}"`;
    assert.match(hook(bash(command)).reason, /1 finding in this commit message/, command);
    assert.equal(hook(bash(`${wrapper} git commit -m "${CLEAN}"`)).denied, false, command);
  }
  // Past an option it doesn't know, where the command starts isn't known, so the call is refused unread, and the
  // refusal names the wrapper and option, and what to write instead.
  for (const [command, form] of [
    [`env -Z git commit -m "${CLEAN}"`, "`env -Z`"],
    [`sudo --no-such-option gh pr comment 1 -b "${CLEAN}"`, "`sudo --no-such-option`"],
    [`sudo -h host ls -la`, "`sudo -h`"],
  ] as const) {
    const reason = hook(bash(command)).reason;
    assert.ok(reason.includes(`${form} isn't an option second-read can read past`), reason);
    assert.match(reason, /Nothing was posted; run the command without (env|sudo), cd to the folder first/);
  }
  const split = hook(bash(`env -S 'git commit -m M'`)).reason;
  assert.match(split, /`env -S` isn't an option second-read can read past/);
  assert.match(split, /write the command out in full without -S/);
  // An option holding a private term is masked, as everything in a refusal is.
  const masked = hook(bash(`sudo --${TERM} git commit -m "${CLEAN}"`)).reason;
  assert.match(masked, /`sudo --\[private term\]`/);
  assert.doesNotMatch(masked, new RegExp(TERM));
});

test("the hook reads the commands find, trap, busybox and zsh's modifiers run, and refuses a command it doesn't read", () => {
  for (const command of [
    `noglob git commit -m "${LEAKY}"`,
    `nocorrect git commit -m "${LEAKY}"`,
    `- git commit -m "${LEAKY}"`,
    `busybox env git commit -m "${LEAKY}"`,
    `toybox timeout 3 git commit -m "${LEAKY}"`,
    `sudo busybox env git commit -m "${LEAKY}"`,
    ...["-exec", "-execdir", "-ok", "-okdir"].map((action) => `find . ${action} git commit -m "${LEAKY}" \\;`),
    `trap 'git commit -m "${LEAKY}"' EXIT`,
  ]) {
    assert.match(hook(bash(command)).reason, /1 finding in this commit message/, command);
    assert.equal(hook(bash(command.replace(LEAKY, CLEAN))).denied, false, command);
  }
  for (const [command, runner] of [
    ["parallel", "parallel"], ["sudo -u someone parallel", "parallel"], ["ssh example-host", "ssh"], ["fd -x", "fd"],
    ["~/bin/parallel ~/bin/git status;", "~/bin/parallel"], ["su -c 'parallel git status';", "su"],
  ] as const) {
    const reason = hook(bash(`${command} git commit -m "${CLEAN}"`)).reason;
    assert.ok(reason.includes(`it doesn't read what \`${runner}\` runs, and its words name git, gh or a shell, or hold a script it can't read`), reason);
    assert.ok(reason.includes(`Nothing was posted; run the command by itself, without ${runner}, and try again.`), reason);
  }
  const emulate = hook(bash(`emulate sh -c 'git commit -m "${CLEAN}"'`)).reason;
  assert.match(emulate, /it can't find the script `emulate sh -c/);
  for (const command of ["ssh example-host uptime", "npm install gh", `git commit -m "$(cat <<'EOF'\nUse cat() here. ${CLEAN}\nEOF\n)"`]) {
    assert.equal(hook(bash(command)).denied, false, command);
  }
});

test("the hook finds the git commit behind more wrappers, and names a command the shell fills in", () => {
  for (const command of [
    `timeout 30 git commit -m "${LEAKY}"`,
    `flock /tmp/example.lock -c 'git commit -m "${LEAKY}"'`,
    // watch joins its words and runs them with sh -c, so the message is quoted inside them.
    `watch -n 5 'git commit -m "${LEAKY}"'`,
    `time -p git commit -m "${LEAKY}" | cat`,
    `time -p { git commit -m "${LEAKY}"; }`,
    `time ! git commit -m "${LEAKY}"`,
    `bash -lc 'git commit -m "${LEAKY}"'`,
    `sh -xc 'git commit -m "${LEAKY}"'`,
    `echo 'git commit -m "${LEAKY}"' | bash`,
    `bash -s <<'EOF'\ngit commit -m "${LEAKY}"\nEOF`,
    `GIT commit -m "${LEAKY}"`,
  ]) {
    assert.match(hook(bash(command)).reason, /1 finding in this commit message/, command);
  }
  for (const [command, word] of [
    [`/bin/gi? commit -m "${CLEAN}"`, "/bin/gi?"],
    [`{git,commit} -m "${CLEAN}"`, "{git,commit}"],
    [`/bin/gi[t] commit -m "${CLEAN}"`, "/bin/gi[t]"],
    [`gi* commit -m "${CLEAN}"`, "gi*"],
    [`{{x},git} commit -m "${CLEAN}"`, "{{x},git}"],
    [`{'}',git} commit -m "${CLEAN}"`, "{},git}"],
    [`sudo -u {{x},a} git commit -m "${CLEAN}"`, "{{x},a}"],
    [`sudo -u {'}',a} git commit -m "${CLEAN}"`, "{},a}"],
    [`sudo /bin/gi? commit -m "${CLEAN}"`, "/bin/gi?"],
    [`env /bin/gi? commit -m "${CLEAN}"`, "/bin/gi?"],
    [`sudo -u a* git commit -m "${CLEAN}"`, "a*"],
    [`timeout 3* git commit -m "${CLEAN}"`, "3*"],
    [`env * commit -m "${CLEAN}"`, "*"],
    [`busybox s? -c 'git commit -m "${CLEAN}"'`, "s?"],
  ] as const) {
    const reason = hook(bash(command)).reason;
    assert.ok(reason.includes(`the command name \`${word}\` is filled in by the shell only when it runs`), command);
    assert.match(reason, /Nothing was posted; write the command's name out, and try again\./, command);
  }
  assert.equal(hook(bash(`'/bin/gi?' commit -m "${CLEAN}"`)).denied, false);
  // A word of git's or gh's own is named as a word.
  for (const [command, word] of [
    [`git c?mmit -m "${CLEAN}"`, "c?mmit"],
    [`git commit -[m] "${CLEAN}"`, "-[m]"],
    [`gh {pr,} comment 1 -b "${CLEAN}"`, "{pr,}"],
    [`gh pr comment 1 --bod[y] "${CLEAN}"`, "--bod[y]"],
    [`gh pr comment 1 {--body,hi}`, "{--body,hi}"],
    [`gh api repos/o/r/issues {-XPOST,-fbody=hi}`, "{-XPOST,-fbody=hi}"],
    [`gh api {-XPOST,x} repos/o/r/issues`, "{-XPOST,x}"],
    [`gh pr list --label bug*`, "bug*"],
    [`g() { git "$@"; }; g commit -m "${CLEAN}"`, "$@"],
    [`for s in status log; do git $s; done`, "$s"],
    [`args=(--body "${CLEAN}"); gh pr comment 5 "\${args[@]}"`, "${args[@]}"],
    [`args=(--body "${CLEAN}"); gh pr comment 5 \${=args}`, "${=args}"],
    [`c() { git commit \${1+"$@"}; }; c -m "${CLEAN}"`, '${1+"$@"}'],
  ] as const) {
    const reason = hook(bash(command)).reason;
    assert.ok(reason.includes(`the word \`${word}\` is filled in by the shell only when it runs`), command);
    assert.match(reason, /Nothing was posted; write out what the word stands for, and try again\./, command);
  }
  assert.equal(hook(bash(`gi\\? commit -m "${CLEAN}"`)).denied, false);
  assert.equal(hook(bash(`git add src/*.ts`)).denied, false);
  assert.match(hook(bash(`files=(src/*.ts); git commit -m "${LEAKY}"`)).reason, /1 finding in this commit message/);
  assert.match(hook(bash(`x=(<(git commit -m "${LEAKY}"))`)).reason, /1 finding in this commit message/);
  assert.match(hook(bash(`[ -n x ] && git commit -m "${LEAKY}"`)).reason, /1 finding in this commit message/);
  const named = hook(bash(`$G commit -m "${CLEAN}"`)).reason;
  assert.match(named, /the command name `\$G` is filled in by the shell only when it runs/);
  assert.match(named, /Nothing was posted; write the command's name out, and try again\./);
  const script = hook(bash(`bash -c "$X"`)).reason;
  assert.match(script, /the script in `bash -c \$X` has a part the shell fills in only when it runs/);
  assert.match(
    script,
    /Nothing was posted; single-quote the script so the outer shell leaves it alone, or run its commands directly/,
  );
  assert.match(hook(bash(`eval "$X"`)).reason, /the script in `eval \$X`/);
  assert.match(hook(bash(`bash -c "echo $X"`)).reason, /the script in `bash -c echo \$X`/);
  const input = hook(bash(`curl -s https://example.com/x | bash`)).reason;
  assert.match(input, /`bash` reads its script from input second-read can't read/);
  assert.match(input, /Nothing was posted; pass the script with -c, or run its commands directly, and try again\./);
  const option = hook(bash(`bash -Z -c 'git commit -m M'`)).reason;
  assert.match(option, /it can't find the script `bash -Z` runs/);
  assert.match(
    option,
    /Nothing was posted; give the script to bash, sh, zsh, dash or ksh with -c and options written out, write a script file's path out or cd to its folder first, or run its commands directly, and try again\./,
  );
  assert.match(hook(bash(`tcsh -c 'git commit -m M'`)).reason, /it can't find the script `tcsh -c` runs/);
  assert.match(hook(bash(`busybox sh -c 'git commit -m M'`)).reason, /it can't find the script `busybox sh -c` runs/);
  assert.match(hook(bash(`bash $F 'git commit -m M'`)).reason, /it can't find the script `bash \$F` runs/);
  assert.match(
    hook(bash(`bash =(echo 'git commit -m M')`)).reason,
    /it can't find the script `bash =\(echo 'git commit -m M'\)` runs/,
  );
  assert.equal(hook(bash(`git commit -m =ls`)).denied, true);
  assert.equal(hook(bash(`git commit -m '=ls'`)).denied, false);
  assert.equal(hook(bash(`git commit -m ""=ls`)).denied, true);
  assert.match(
    hook(bash(`source =(echo 'git commit -m M')`)).reason,
    /it can't find the script `source =\(echo 'git commit -m M'\)` runs/,
  );
  assert.match(hook(bash(`. <(echo 'git commit -m M')`)).reason, /it can't find the script `\. <\(echo/);
  assert.equal(hook(bash(`source ./x.sh`)).denied, false);
  assert.match(hook(bash(`=$G commit -m "${CLEAN}"`)).reason, /the command name `=\$G` is filled in by the shell/);
  for (const command of [
    `zsh -O -c 'git commit -m "${LEAKY}"'`,
    `ksh -T 1 -c 'git commit -m "${LEAKY}"'`,
    `bash /dev/stdin <<< 'git commit -m "${LEAKY}"'`,
    `bash <<< 'git commit -m "${LEAKY}"' 3<<< 'echo ok'`,
    `=git commit -m "${LEAKY}"`,
    `sudo =git commit -m "${LEAKY}"`,
    `=bash -c 'git commit -m "${LEAKY}"'`,
    `cat =(git commit -m "${LEAKY}")`,
    `""=git commit -m "${LEAKY}"`,
    `sudo ''=git commit -m "${LEAKY}"`,
    `source /dev/stdin <<< 'git commit -m "${LEAKY}"'`,
    `echo 'git commit -m "${LEAKY}"' | . /dev/stdin`,
  ]) {
    assert.match(hook(bash(command)).reason, /1 finding in this commit message/, command);
  }
  assert.match(hook(bash(`echo 'echo ok' | bash <> x.sh`)).reason, /`bash` reads its script from input/);
  assert.match(hook(bash(`echo 'echo ok\\ngit commit -m M' | bash`)).reason, /`bash` reads its script from input/);
  assert.equal(hook(bash(`bash script.sh`)).denied, false);
  assert.equal(hook(bash(`bash -c 'echo $X'`)).denied, false);
});

test("the hook checks the commands in case items and function bodies, and refuses shell syntax it doesn't read", () => {
  for (const command of [
    `case "$1" in\n  a|b) echo a ;;\n  *) git commit -m "${LEAKY}" ;;\nesac`,
    `case x { a) git commit -m "${LEAKY}";; }`,
    `echo $(case x in a) git commit -m "${LEAKY}";; esac)`,
    `(case x in a) git commit -m "${LEAKY}";; esac)`,
    `case x in a) case y in b) git commit -m "${LEAKY}";; esac;; esac`,
    `f() { case x in a) git commit -m "${LEAKY}";; esac; }; f`,
    `function f { (git commit -m "${LEAKY}"); }`,
    `for f in *.ts; do case "$f" in *.ts) git commit -m "${LEAKY}";; esac; done`,
    `case "$1" in a) if [[ $2 =~ (x|y) ]]; then git commit -m "${LEAKY}"; fi;; esac`,
    `time case x in a) git commit -m "${LEAKY}";; esac`,
    `echo x(a|')'); git commit -m "${LEAKY}"`,
    `echo "\${x:-$(git commit -m '${LEAKY}')}"`,
    `echo $(( $(git commit -m '${LEAKY}') + 1 ))`,
  ]) {
    assert.match(hook(bash(command)).reason, /1 finding in this commit message/, command);
  }
  for (const [command, form] of [
    [`case x in a) git commit -m M`, `case x in a) git commit -m M`],
    [`coproc git commit -m "${CLEAN}"`, "coproc git commit"],
    [`repeat 3 git commit -m "${CLEAN}"`, "repeat 3 git"],
    [`for x (a b) git commit -m "${CLEAN}"`, "for x ("],
    [`if [[ -n x ]] git commit -m "${CLEAN}"`, "]] git"],
    [`{ :; } always { git commit -m "${CLEAN}"; }`, "} always {"],
    [`{ : } always { git commit -m "${CLEAN}" }`, "} always"],
    [`if (false) { : } else { git commit -m "${CLEAN}" }`, "} else"],
    [`ls *(e:'git commit -m M':)`, "*(e:'git commit -m M':)"],
    [`((git commit -m M); :)`, "((git commit -m M); :)"],
  ] as const) {
    const reason = hook(bash(command)).reason;
    assert.ok(reason.includes(`it can't read the shell syntax at \`${form}\``), command);
    assert.match(reason, /Nothing was posted; write the commands out another way, and try again\./, command);
  }
  // A long one is shown cut short, at its first line.
  const long = hook(bash(`case x in a) git commit -m "${CLEAN}"\nb) c;; esac`)).reason;
  assert.match(long, /the shell syntax at `case x in a\) git commit -m "Moves the cache to the config fo…`/);
  for (const [command, word] of [
    [`/bin/gi(t) commit -m "${CLEAN}"`, "/bin/gi(t)"],
    [`sudo @(git) commit -m "${CLEAN}"`, "@(git)"],
    [`sudo /bin/gi(t) commit -m "${CLEAN}"`, "/bin/gi(t)"],
  ] as const) {
    assert.ok(hook(bash(command)).reason.includes(`the command name \`${word}\` is filled in by the shell`), command);
  }
  assert.ok(hook(bash(`git commit -m M(x)`)).reason.includes("the word `M(x)` is filled in by the shell"));
  // Everyday loops, tests and cases read as before.
  for (const command of [
    `for f in src/*.ts; do git add "$f"; done; git commit -m "${CLEAN}"`,
    `while read -r l; do echo "$l"; done < <(git log --oneline -3)`,
    `if [ -f x ]; then git commit -m "${CLEAN}"; fi`,
    `case "$1" in a) git commit -m "${CLEAN}";; esac`,
    `select x in a b; do echo "$x"; break; done`,
  ]) {
    assert.equal(hook(bash(command)).denied, false, command);
  }
});

test("a commit or tag message in a local-only repository with second-read's pre-push is left for the push", () => {
  const local = join(scratch, "local-repo");
  assert.equal(spawnSync("git", ["init", "-q", local], { env }).status, 0);
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { cwd: local, env }).status, 0);
  // `repo` has no remote either, but no second-read pre-push to check the message later, so it's checked now.
  assert.equal(hook(bash(`git commit -m "${LEAKY}"`)).denied, true);
  assert.equal(spawnSync(process.execPath, [cli, "hooks", "install"], { cwd: local, env }).status, 0);
  const at = (command: string, extra: NodeJS.ProcessEnv = {}) =>
    hook({ ...bash(command), cwd: local }, undefined, extra);

  fake.mode("private");
  assert.equal(at(`git commit -m "${LEAKY}"`).denied, false);
  assert.equal(at(`git commit -m "Moves the cache before a family visit."`).denied, false);
  assert.equal(at(`git tag -a v1 -m "${LEAKY}"`).denied, false);
  git("remote", "add", "backup", join(scratch, "backup.git"));
  git("remote", "set-url", "--add", "--push", "backup", `file://${join(scratch, "mirror.git")}`);
  assert.equal(at(`git -C . commit -m "${LEAKY}"`).denied, false);
  assert.equal(fake.calls().length, 0);
  // Anything else in the call is checked as before: here, the model check on the pull request, whose quote is in it.
  const pr = `gh pr create -t "Move the cache" -b "Moves the cache before a family visit."`;
  assert.equal(at(`git commit -m "${CLEAN}" && ${pr}`).denied, true);
  fake.mode("clean");

  // The hook reads the remotes before the command runs, so a call that could change them, or point git elsewhere,
  // is checked now.
  for (const command of [
    `git remote add origin https://example.com/example.git && git commit -m "${LEAKY}"`,
    `git config remote.origin.url git@example.com:example/example.git && git commit -m "${LEAKY}"`,
    `GIT_DIR=../other/.git git commit -m "${LEAKY}"`,
    `GIT_DIR+=../other/.git git commit -m "${LEAKY}"`,
    `export GIT_DIR=../other/.git; git commit -m "${LEAKY}"`,
    `git --git-dir=../other/.git commit -m "${LEAKY}"`,
    `git -c remote.origin.url=https://example.com/x.git commit -m "${LEAKY}"`,
    `cd "$TARGET" && git commit -m "${LEAKY}"`,
    `git -C "$TARGET" commit -m "${LEAKY}"`,
    `env -C ../public git commit -m "${LEAKY}"`,
    `env --chdir=../public git commit -m "${LEAKY}"`,
    `env -C../public git commit -m "${LEAKY}"`,
    `sudo -D ../public git commit -m "${LEAKY}"`,
    `sudo --chdir=../public git commit -m "${LEAKY}"`,
    `sudo -i git commit -m "${LEAKY}"`,
    // The option names as the wrapper reads them: a prefix of one, and sudo's chroot.
    `env --chd ../public git commit -m "${LEAKY}"`,
    `env --chd=../public git commit -m "${LEAKY}"`,
    `sudo --chd ../public git commit -m "${LEAKY}"`,
    `sudo --lo git commit -m "${LEAKY}"`,
    `sudo -R ../public git commit -m "${LEAKY}"`,
    `sudo --chroot ../public git commit -m "${LEAKY}"`,
    `sudo -nR ../public git commit -m "${LEAKY}"`,
    // bash's time runs a group or a negated pipeline as any other.
    `time { cd ../public; git commit -m "${LEAKY}"; }`,
    `time ! git -C ../public commit -m "${LEAKY}"`,
    // A shell's script is read for its commands, and a login shell runs its profile first.
    `bash -lc 'cd ../public; git commit -m "${LEAKY}"'`,
    `bash -c 'cd ../public; git commit -m "${LEAKY}"'`,
    `bash -l <<'EOF'\ngit commit -m "${LEAKY}"\nEOF`,
    // A startup file the environment names, a login shell exec makes, and zsh's .zshenv, which it reads every time.
    `BASH_ENV=../public/env.sh bash -c 'git commit -m "${LEAKY}"'`,
    `env ENV=../public/env.sh sh -i -c 'git commit -m "${LEAKY}"'`,
    `export ZDOTDIR=../public; zsh -c 'git commit -m "${LEAKY}"'`,
    `export BASH_ENV+=../public/env.sh; bash -c 'git commit -m "${LEAKY}"'`,
    `declare -x ZDOTDIR+=../public; zsh -c 'git commit -m "${LEAKY}"'`,
    // A cd in a compound command, after which the folder isn't known.
    `f() { cd ../public; }; f; git commit -m "${LEAKY}"`,
    `case x in a) cd ../public;; esac; git commit -m "${LEAKY}"`,
    `(cd ../public && git commit -m "${LEAKY}")`,
    `f() { git commit -m "${LEAKY}"; }; cd ../public; f`,
    `exec -l bash -c 'git commit -m "${LEAKY}"'`,
    `exec -a -bash bash -c 'git commit -m "${LEAKY}"'`,
    `env -a -bash bash -c 'git commit -m "${LEAKY}"'`,
    `env --argv0=-sh sh -c 'git commit -m "${LEAKY}"'`,
    `zsh -c 'git commit -m "${LEAKY}"'`,
    `ksh -E -c 'git commit -m "${LEAKY}"'`,
    // A script source or . runs in the shell itself.
    `source ../public/env.sh; git commit -m "${LEAKY}"`,
    `. ../public/env.sh && git commit -m "${LEAKY}"`,
  ]) {
    assert.equal(at(command).denied, true, command);
  }
  // So is one in a repository with a remote that leaves the machine, or when the user's own file asks for it.
  const optIn = join(scratch, "opt-in");
  mkdirSync(optIn, { recursive: true });
  writeFileSync(join(optIn, "config.toml"), `terms = ["${TERM}"]\ncheck_local_commits = true\n`);
  assert.equal(at(`git commit -m "${LEAKY}"`, { SECOND_READ_CONFIG_DIR: optIn }).denied, true);
  git("remote", "add", "origin", "https://example.com/example.git");
  assert.equal(at(`git commit -m "${LEAKY}"`).denied, true);
  git("remote", "set-url", "origin", join(scratch, "origin.git"));
  assert.equal(at(`git commit -m "${LEAKY}"`).denied, false);
  // insteadOf decides where a push goes, so it decides here too.
  git("config", `url.https://example.com/.insteadOf`, join(scratch, "origin"));
  assert.equal(at(`git commit -m "${LEAKY}"`).denied, true);
});

test("the hook checks posts inside substitutions, and files the command writes first", () => {
  assert.match(hook(bash(`PR_URL=$(gh pr create -t "Move the cache" -b "${LEAKY}")`)).reason, /body of this pull request/);
  assert.match(hook(bash(`echo \`git commit -m "${LEAKY}"\``)).reason, /this commit message/);
  writeFileSync(join(repo, "body.md"), `${CLEAN}\n`);
  const rewrite = `cat > body.md <<'EOF'\n${LEAKY}\nEOF\ngh pr create -t "Move the cache" -F body.md`;
  assert.match(hook(bash(rewrite)).reason, /private term/);
});

test("the hook refuses text from input, folders and files it can't know, and syntax it doesn't read", () => {
  for (const command of [
    "gh issue comment 1 -F -",
    "git commit -F -",
    "exec < notes.md; gh issue comment 1 -F -",
    `echo "${CLEAN}" | bash -c 'gh issue comment 1 -F -'`,
    `echo "${CLEAN}" > out.md | gh issue comment 1 -F -`,
    "echo *.md | gh issue comment 1 -F -",
    'cd "$X"; gh issue comment 1 -F notes.md',
    "eval 'cd sub'; gh issue comment 1 -F notes.md",
    "cd sub & gh issue comment 1 -F notes.md",
    "cd sub | true; gh issue comment 1 -F notes.md",
    "f() { gh issue comment 1 -F notes.md; }; f",
  ]) {
    const { denied, reason } = hook(bash(command));
    assert.equal(denied, true, command);
    assert.match(reason, /can't check what this command posts, since part of it isn't known before it runs/, command);
  }
  for (const command of [
    `x=\${ git commit -m "${CLEAN}"; }`, "echo ${(e)x}", `a=(x # it's\n y); git commit -m "${CLEAN}"`,
  ]) {
    assert.match(hook(bash(command)).reason, /it can't read the shell syntax at/, command);
  }
});

test("the hook checks comments left by close and reopen, merge commit messages, and posts behind sudo", () => {
  assert.match(hook(bash(`gh issue close 3 --comment "${LEAKY}"`)).reason, /body of this comment/);
  assert.match(hook(bash(`gh pr reopen 5 -c "${LEAKY}"`)).reason, /body of this comment/);
  assert.match(hook(bash(`gh pr merge 5 --squash --subject "${LEAKY}"`)).reason, /subject of this merge commit/);
  assert.match(hook(bash(`gh pr merge 5 -t "Move the cache" --body "${LEAKY}"`)).reason, /body of this merge commit/);
  assert.equal(hook(bash(`gh pr merge 5 --squash --subject "Move the cache" --body "${CLEAN}"`)).denied, false);
  assert.match(hook(bash(`sudo gh pr comment 5 --body "${LEAKY}"`)).reason, /private term/);
});

test("the hook checks gh release, gist, label and repo posts", () => {
  assert.match(hook(bash(`gh release create v1 --title "${LEAKY}"`)).reason, /title of this release/);
  assert.match(hook(bash(`gh release edit v1 -n "${LEAKY}"`)).reason, /notes of this release/);
  assert.match(hook(bash(`echo x | gh gist create -d "${LEAKY}" --public`)).reason, /description of this gist/);
  assert.match(hook(bash(`echo "${LEAKY}" | gh gist create -f notes.md`)).reason, /contents of this gist/);
  assert.match(hook(bash(`gh label create ${TERM} --color ff0000`)).reason, /name of this label/);
  assert.match(hook(bash(`gh label edit bug --description "${LEAKY}"`)).reason, /description of this label/);
  assert.match(hook(bash(`gh repo create example/repo -d "${LEAKY}"`)).reason, /description of this repository/);
  assert.match(hook(bash(`gh repo edit --description "${LEAKY}"`)).reason, /description of this repository/);
  assert.equal(hook(bash(`gh release create v1 -t "Version 1" -n "${CLEAN}"`)).denied, false);
  assert.equal(hook(bash(`gh label create bug -c ff0000 -d "${CLEAN}"`)).denied, false);
  assert.match(hook(bash(`cat notes.md | gh gist create`)).reason, /can't check what this command posts/);
});

test("the hook reads grouped short flags as gh does", () => {
  assert.match(hook(bash(`gh pr create -dt "${LEAKY}"`)).reason, /title of this pull request/);
  assert.match(hook(bash(`gh label create bug -fd "${LEAKY}"`)).reason, /description of this label/);
  assert.equal(hook(bash(`gh pr create -dt "Move the cache" -b "${CLEAN}"`)).denied, false);
  // Regression: gh api read -if as the switch -i alone, so the field went unchecked.
  assert.match(hook(bash(`gh api repos/example/repo/issues -if body="${LEAKY}"`)).reason, /body field of gh api/);
  assert.match(hook(bash(`gh api repos/example/repo/issues -iXPOST -f body="${LEAKY}"`)).reason, /body field/);
  assert.equal(hook(bash(`gh api repos/example/repo/issues -if body="${CLEAN}"`)).denied, false);
});

test("the hook checks the names a post gives as branch names are read, and lets a leaked name be renamed", () => {
  assert.match(hook(bash(`gh repo create example/${TERM} --public`)).reason, /name of this repository/);
  assert.match(hook(bash(`gh repo create -h https://example.com example/paid-plan`)).reason, /money \(plan\)/);
  assert.match(hook(bash(`gh repo rename -R example/repo ${TERM}`)).reason, /name of this repository/);
  assert.match(hook(bash(`gh release create ${TERM}-v1 -t "Version 1"`)).reason, /tag of this release/);
  assert.match(hook(bash(`gh release edit v1 --tag paid-plan-v1`)).reason, /tag of this release/);
  assert.match(hook(bash(`echo "${CLEAN}" | gh gist create -f ${TERM}.md`)).reason, /file name of this gist/);
  mkdirSync(join(repo, TERM), { recursive: true });
  writeFileSync(join(repo, TERM, "notes.md"), `${CLEAN}\n`);
  writeFileSync(join(repo, `${TERM}.md`), `${CLEAN}\n`);
  assert.equal(hook(bash(`gh gist create ${TERM}/notes.md`)).denied, false);
  assert.match(hook(bash(`gh gist edit abc123 --add ${TERM}.md`)).reason, /file name of this gist/);
  assert.equal(hook(bash(`gh release edit ${TERM}-v1 --tag v1`)).denied, false);
  assert.equal(hook(bash(`gh repo rename -R example/${TERM} clean`)).denied, false);
});

// The scratch git config's user.email is example@example.com.
test("the hook checks a merge commit's author email as an address in a commit", () => {
  const allowing = join(scratch, "allowing");
  assert.equal(spawnSync("git", ["init", "-q", allowing], { env }).status, 0);
  writeFileSync(join(allowing, ".second-read.toml"), 'allowed_emails = ["*@example.com"]\n');
  const merge = (args: string) => hook({ ...bash(`gh pr merge 5 --squash ${args}`), cwd: allowing });
  assert.match(merge("-A example@example.com").reason, /author email of this merge commit[^]*your email/);
  assert.match(merge("--author-email=someone@mail-example.co").reason, /email +"someone@mail-example\.co"/);
  assert.equal(merge("-A 12345+example@users.noreply.github.com").denied, false);
  assert.equal(merge("-A someone@example.com").denied, false);
  assert.match(merge(`-A "$EMAIL"`).reason, /can't check what this command posts/);
});

test("the hook applies no repository's allowlist to a post after a cd in a group, an item or a body", () => {
  const [here, other] = [join(scratch, "allows-here"), join(scratch, "allows-other")];
  for (const [folder, domain] of [[here, "here-example.co"], [other, "other-example.co"]] as const) {
    assert.equal(spawnSync("git", ["init", "-q", folder], { env }).status, 0);
    writeFileSync(join(folder, ".second-read.toml"), `allowed_emails = ["*@${domain}"]\n`);
  }
  // Which of the two folders' allowlists apply.
  const applies = (before: string, post: (body: string) => string) =>
    ["here", "other"].filter((name) => {
      const command = `${before}${post(`Ask dev@${name}-example.co about it.`)}`;
      return !hook({ ...bash(command), cwd: here }).denied;
    });
  const comment = (body: string) => `gh pr comment 5 --body "${body}"`;
  for (const before of [
    `{ cd ${other}; }; `,
    `{\n  cd ${other}\n}\n`,
    `f() { cd ${other}; }; f; `,
    `f() {\n  cd ${other}\n}\nf\n`,
    `case x in x) cd ${other};; esac; `,
    `case x in\n  x)\n    cd ${other}\n    ;;\nesac\n`,
  ]) {
    assert.deepEqual(applies(before, comment), [], before);
    assert.deepEqual(applies(before, (body) => `git commit -m "${body}"`), [], before);
  }
  for (const before of ["", `(cd ${other}); `, `ROOT=$(cd ${other} && pwd); `, `{ cd ${other}; }; cd ${here}; `]) {
    assert.deepEqual(applies(before, comment), ["here"], before);
  }
  for (const before of [`cd ${other}; `, `{ cd ${other}; }; cd ${other}; `]) {
    assert.deepEqual(applies(before, comment), ["other"], before);
  }
});

test("the hook checks each release asset's file name and label", () => {
  assert.match(hook(bash(`gh release create v1 "dist/app.tgz#${LEAKY}"`)).reason, /label of an asset of this release/);
  assert.match(hook(bash(`gh release upload v1 dist/app.tgz#${TERM}`)).reason, /label of an asset of this release/);
  assert.match(hook(bash(`gh release upload v1 dist/${TERM}.tgz`)).reason, /file name of an asset of this release/);
  assert.match(hook(bash(`gh release create v1 "dist/${TERM}.tgz#Build"`)).reason, /file name of an asset of this release/);
  assert.equal(hook(bash(`gh release upload v1 dist/${TERM}/app.tgz "dist/app.tgz#App for Linux"`)).denied, false);
  // A glob is expanded only when the command runs, past files it may make first.
  const glob = hook(bash(`npm pack --pack-destination dist && gh release upload v1 'dist/*.tgz'`)).reason;
  assert.match(glob, /can't check what this command posts[^]*file name of an asset of this release: dist\/\*\.tgz/);
  // The shell's own glob is a word it fills in.
  const shell = hook(bash(`npm pack --pack-destination dist && gh release upload v1 dist/*.tgz`)).reason;
  assert.match(shell, /the word `dist\/\*\.tgz` is filled in by the shell only when it runs/);
  assert.equal(hook(bash(`gh release upload v1 "dist/*.tgz#All builds"`)).denied, false);
});

test("the hook checks the files a gist uploads in full, even exempt ones", () => {
  const fixture = 'const saved = "~/notes/today.md";\n';
  writeFileSync(join(repo, "src", "cache.test.ts"), fixture);
  assert.match(hook(bash(`gh gist create src/cache.test.ts`)).reason, /home path/);
  assert.match(hook(bash(`gh gist edit abc123 --add src/cache.test.ts`)).reason, /home path/);
});

test("the hook refuses a post whose body file isn't a regular file, and checks one through a link", async () => {
  const at = join(scratch, "kinds");
  mkdirSync(at);
  assert.equal(spawnSync("mkfifo", [join(at, "pipe")]).status, 0);
  symlinkSync(join(at, "pipe"), join(at, "to-pipe"));
  writeFileSync(join(at, "closed"), CLEAN, { mode: 0o000 });
  writeFileSync(join(at, "leaky.md"), LEAKY);
  writeFileSync(join(at, "clean.md"), CLEAN);
  symlinkSync(join(at, "leaky.md"), join(at, "to-leaky"));
  symlinkSync(join(at, "clean.md"), join(at, "to-clean"));
  const post = (file: string) => hook({ ...bash(`gh pr comment 5 --body-file ${file}`), cwd: at });
  const server = createServer();
  await new Promise<void>((done) => server.listen(join(at, "socket"), done));
  try {
    for (const file of [
      "pipe", "to-pipe", "/dev/null", "/dev/zero", "socket", ".", "missing.md", ...(process.getuid?.() === 0 ? [] : ["closed"]),
    ]) {
      const { reason } = post(file);
      assert.ok(reason.includes(`: ${file}, which isn't a regular file it can open\nNothing was posted; write the text out`), reason);
    }
  } finally {
    server.close();
  }
  for (const file of ["leaky.md", "to-leaky"]) assert.match(post(file).reason, MASKED, file);
  for (const file of ["clean.md", "to-clean"]) assert.equal(post(file).denied, false, file);
});

test("the hook reads a settings file only when it is a regular file", () => {
  const at = join(scratch, "settings");
  mkdirSync(join(at, "repo"), { recursive: true });
  mkdirSync(join(at, "config"));
  assert.equal(spawnSync("git", ["init", "-q", join(at, "repo")], { env }).status, 0);
  for (const path of [join(at, "repo", ".second-read.toml"), join(at, "config", "config.toml")]) {
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
  }
  const call = bash(`gh pr comment 5 --body "${CLEAN}"`);
  assert.match(hook({ ...call, cwd: join(at, "repo") }).reason, /\.second-read\.toml: it isn't a regular file/);
  assert.match(hook(call, undefined, { SECOND_READ_CONFIG_DIR: join(at, "config") }).reason, /config\.toml: it isn't a regular file/);
  assert.equal(spawnSync("mkfifo", [join(at, "transcript")]).status, 0);
  assert.match(hook({ ...call, transcript_path: join(at, "transcript") }).reason, /it isn't a regular file/);
});

test("the hook refuses a relative body file after chdir, which only some shells have", () => {
  const at = join(scratch, "chdir");
  mkdirSync(join(at, "sub"), { recursive: true });
  writeFileSync(join(at, "body.md"), LEAKY);
  writeFileSync(join(at, "sub", "body.md"), CLEAN);
  const post = (command: string) => hook({ ...bash(command), cwd: at });
  for (const command of ["chdir sub; gh pr comment 5 -F body.md", "builtin chdir sub; gh pr comment 5 -F body.md"]) {
    assert.ok(post(command).denied, command);
  }
  assert.equal(post(`chdir sub; gh pr comment 5 -F ${join(at, "sub", "body.md")}`).denied, false);
  assert.match(post(`chdir sub; gh pr comment 5 -F ${join(at, "body.md")}`).reason, MASKED);
});

test("the hook reads a heredoc whose lines are joined to the end the shell gives it", () => {
  const post = (body: string) => hook(bash(`gh pr comment 5 -F - <<-EF\n${body}\n\tEF`));
  assert.match(post(`\tE\\\n\tF\n\t${LEAKY}`).reason, MASKED);
  assert.equal(post(`\tE\\\n\tF\n\t${CLEAN}`).denied, false);
  // A line continuation inside the operator.
  assert.ok(hook(bash(`cat <<\\\n-E\n\ta\n\tE\ngit commit -m "${LEAKY}"`)).denied);
});

test("the hook refuses a gh api field whose key the shell fills in", () => {
  assert.match(hook(bash('gh api repos/o/r/issues -f "$F"')).reason, /a field of gh api repos\/o\/r\/issues: \$F/);
});

test("the hook reads a shortened long option of git in full, and names the fix for one that fits none or several", () => {
  writeFileSync(join(repo, "leaky.md"), LEAKY);
  for (const command of [
    `git commit --mess="${LEAKY}"`, `git commit --mess "${LEAKY}"`, "git commit --fil leaky.md", "git commit --fil=leaky.md",
    `git commit -m "${CLEAN}" --trail "Note: ${LEAKY}"`, `git tag v1 --mess "${LEAKY}"`, `git tag v1 --mess="${LEAKY}"`,
    "git tag v1 --fil leaky.md", `git tag v1 -m "${CLEAN}" --trail="Note: ${LEAKY}"`,
  ]) {
    assert.match(hook(bash(command)).reason, /\[private term\]/, command);
  }
  assert.equal(hook(bash(`git commit --mess "${CLEAN}"`)).denied, false);
  for (const option of ["--a", "--zzz"]) {
    assert.match(
      hook(bash(`git commit ${option} -m "${CLEAN}"`)).reason,
      new RegExp(`\`${option}\` isn't the full name[^]*Nothing was posted; write the option out in full`),
    );
  }
});

test("the hook names double quotes as the fix for a word bash can split", () => {
  assert.match(
    hook(bash("git commit -m M $X")).reason,
    /the word `\$X` is filled in[^]*Nothing was posted; put it in double quotes, or write out what the word stands for/,
  );
  assert.match(hook(bash("xargs git commit -m M")).reason, /`the arguments xargs adds`[^]*Nothing was posted; write out/);
});

test("the hook refuses a post it can't read, or whose check fails", () => {
  assert.match(hook(bash(`gh pr comment 5 --body "$BODY"`)).reason, /can't check what this command posts[^]*\$BODY/);
  assert.match(hook(bash(`xargs gh pr comment 5 --body < notes.txt`)).reason, /the arguments xargs adds/);
  assert.match(hook(bash(`gh pr comment 5 --body-file missing.md`)).reason, /missing\.md, which isn't a regular file it can open\nNothing was posted; write the text out/);
  assert.match(hook("not json").reason, /the check failed/);
});

test("the hook checks GitHub tools from MCP servers, whatever the server is called", () => {
  const comment = (body: string) => ({
    tool_name: "mcp__plugin_example_github__add_issue_comment",
    tool_input: { owner: "example", repo: "repo", issue_number: 3, body },
  });
  assert.match(hook(comment(LEAKY)).reason, /body of add_issue_comment/);
  assert.equal(hook(comment(CLEAN)).denied, false);
  assert.equal(hook({ tool_name: "mcp__memory__create_entities", tool_input: { name: TERM } }).denied, false);
});

test("the hook checks a file a GitHub tool writes as the lines it adds, exempt files included", () => {
  const push = (path: string, content: string) => ({
    tool_name: "mcp__github__push_files",
    tool_input: { owner: "example", repo: "repo", branch: "topic", message: "Add a test", files: [{ path, content }] },
  });
  const fixture = 'const saved = "~/notes/today.md";\n';
  assert.equal(hook(push("src/cache.test.ts", fixture)).denied, false);
  assert.match(hook(push("src/cache.ts", fixture)).reason, /home path/);
  assert.match(hook(push("src/cache.test.ts", `// ${TERM}\n`)).reason, /private term/);
});

const prBody = (body: string) => bash(`gh pr create --title "Move the cache" --body "${body}"`);

test("the model check runs once for a post the word check passes, and never for other calls", () => {
  fake.mode("clean");
  assert.equal(hook(bash(`ls -la && npm test`)).denied, false);
  assert.equal(hook(bash(`gh pr view 5`)).denied, false);
  assert.equal(hook(bash(`gh pr create --title "Move the cache" --body "${LEAKY}"`)).denied, true);
  assert.equal(fake.calls().length, 0);
  assert.equal(hook(bash(`gh pr create --title "Move the cache" --body "${CLEAN}"`)).denied, false);
  const calls = fake.calls();
  assert.equal(calls.length, 1);
  const input = JSON.parse(calls[0]!.input);
  assert.deepEqual(input.user_turns, [USER_TURN]);
  assert.deepEqual(input.post, [
    { where: "the title of this pull request", text: "Move the cache" },
    { where: "the body of this pull request", text: CLEAN },
  ]);
});

test("the model check refuses what it flags, and anything it can't judge", () => {
  fake.mode("private");
  const flagged = hook(prBody(FAMILY)).reason;
  assert.match(flagged, /the model check found what the user said in private[^]*"before my sister visits"/);
  fake.mode("fail");
  assert.match(hook(prBody(CLEAN)).reason, /the model check couldn't run[^]*529 overloaded[^]*model_check option/);
  assert.equal(fake.calls().length, 2);
  fake.mode("malformed");
  assert.match(hook(prBody(CLEAN)).reason, /the model check couldn't run[^]*wasn't JSON/);
  fake.mode("clean");
  assert.match(hook({ ...prBody(CLEAN), transcript_path: join(scratch, "missing.jsonl") }).reason, /model check couldn't run/);
});

test("the model check judges only what is posted, never a body file's path, --repo or other flags", () => {
  fake.mode("reads-post");
  // A body file in a scratch folder under the home folder, and one in the system's temp folder.
  const drafts = join(home, "scratchpad", "drafts");
  mkdirSync(drafts, { recursive: true });
  const files = [join(drafts, "body.md"), join(scratch, "body.md")];
  const said = "Moves the cache before my sister visits.";
  for (const file of files) {
    const commands = [
      `gh issue create --repo example/repo --title "Move the cache" --label bug --body-file ${file}`,
      `git commit -q -F ${file}`,
      `gh api repos/example/repo/issues --input ${file}`,
    ];
    for (const command of commands) {
      writeFileSync(file, `${CLEAN}\n`);
      assert.equal(hook(bash(command)).denied, false, command);
      const input = fake.calls()[0]!.input;
      for (const part of [home, scratch, "scratchpad", "drafts", "body.md", "example/repo", "--label"]) {
        assert.ok(!input.includes(part), `${command}: ${part} in ${input}`);
      }
      assert.ok(input.includes(CLEAN), command);
      writeFileSync(file, `${said}\n`);
      const { reason } = hook(bash(command));
      assert.match(reason, /the model check found what the user said[^]*"Moves the cache before my sister visits\."/, command);
      fake.mode("reads-post");
    }
  }
  // The word check's own refusal still says which file to fix.
  writeFileSync(files[0]!, `${LEAKY}\n`);
  assert.match(hook(bash(`gh issue create -t "Move the cache" -F ${files[0]}`)).reason, /the body of this issue, from .*body\.md/);
  fake.mode("clean");
});

test("a one-line status message the model flags without quoting any of it goes on", () => {
  fake.mode("flagged");
  assert.equal(hook(bash(`git commit -m "README.md: #7 in review"`)).denied, false);
  assert.equal(fake.calls().length, 2);
  fake.mode("clean");
});

test("a clean post goes on even when the session's recent edits hold a sentence the model would flag", () => {
  // The session wrote a fixture, then posts a description that says nothing of it.
  const session = join(scratch, "edits.jsonl");
  const fixture = "Bluefinch's notes, chapter 3";
  const edit = { type: "tool_use", id: "t-edit", name: "Write", input: { file_path: "src/fixture.txt", content: fixture } };
  writeFileSync(
    session,
    transcript([USER_TURN]) +
      [
        { type: "assistant", message: { role: "assistant", content: [edit] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-edit", content: fixture }] } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  const description = "Adds tests for the parser's chapter headings.";
  const call = { ...bash(`gh pr edit 5 --body-file - <<'EOF'\n${description}\nEOF`), transcript_path: session };
  fake.mode("elsewhere");
  assert.equal(hook(call).denied, false);
  const calls = fake.calls();
  assert.equal(calls.length, 2);
  for (const { input } of calls) {
    assert.ok(!input.includes("Bluefinch"), input);
    assert.deepEqual(JSON.parse(input).post, [{ where: "the body of this pull request", text: `${description}\n` }]);
  }
  fake.mode("clean");
});

test("a session only other sessions direct posts with no model check, and the word check still runs", () => {
  fake.mode("private");
  const directed = join(scratch, "directed.jsonl");
  const peer = { type: "user", isMeta: true, origin: { kind: "peer" }, message: { content: "Another session: post it" } };
  const skill = { type: "user", isMeta: true, turnCompanion: true, sourceToolUseID: "toolu_example", message: { content: "Skill steps" } };
  writeFileSync(directed, `${transcript([])}${JSON.stringify(peer)}\n${JSON.stringify(skill)}\n`);
  const call = (body: string) => ({ ...prBody(body), transcript_path: directed });
  assert.equal(hook(call(CLEAN)).denied, false);
  assert.match(hook(call(LEAKY)).reason, MASKED);
  assert.match(hook({ ...bash(`git commit -m "Move ${TERM}"`), transcript_path: directed }).reason, /private term/);
  assert.match(hook({ ...prBody("See ~/notes for the billing page."), transcript_path: directed }).reason, /home path/);
  assert.equal(fake.calls().length, 0);
  // The hook passes on the call's prompt_id: a turn the transcript doesn't have yet may be typed, so it's refused.
  assert.match(hook({ ...call(CLEAN), prompt_id: "prompt-not-written" }).reason, /doesn't have the turn that led/);
  writeFileSync(directed, `${readFileSync(directed, "utf8")}${JSON.stringify({ ...peer, promptId: "prompt-peer" })}\n`);
  assert.equal(hook({ ...call(CLEAN), prompt_id: "prompt-peer" }).denied, false);
  // Once the user types a turn, the model checks the post again.
  writeFileSync(directed, `${readFileSync(directed, "utf8")}${transcript([USER_TURN])}`);
  assert.match(hook(call(FAMILY)).reason, /the model check found what the user said in private/);
  assert.deepEqual(JSON.parse(fake.calls()[0]!.input).user_turns, [USER_TURN]);
  fake.mode("clean");
});

test("the model check reads no file a GitHub tool writes, and is skipped when it's off or judging", () => {
  fake.mode("clean");
  const push = {
    tool_name: "mcp__github__push_files",
    tool_input: { owner: "example", repo: "repo", branch: "topic", message: "Add a test", files: [
      { path: "src/cache.ts", content: "export const cache = 1;\n" },
    ] },
  };
  assert.equal(hook(push).denied, false);
  assert.deepEqual(JSON.parse(fake.calls()[0]!.input).post.map((p: { text: string }) => p.text), ["topic", "Add a test", "src/cache.ts"]);
  fake.mode("private");
  assert.equal(hook(prBody(CLEAN), undefined, { CLAUDE_PLUGIN_OPTION_MODEL_CHECK: "false" }).denied, false);
  assert.equal(hook(prBody(CLEAN), undefined, { SECOND_READ_JUDGING: "1" }).denied, false);
  assert.equal(fake.calls().length, 0);
  assert.equal(hook(prBody(FAMILY), undefined, { CLAUDE_PLUGIN_OPTION_MODEL: "sonnet" }).denied, true);
  const args = fake.calls()[0]!.args;
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  fake.mode("clean");
});

test("the plugin's options and the hook's timeout leave the model check room to answer", () => {
  const plugin = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(plugin.userConfig.model_check.type, "boolean");
  assert.equal(plugin.userConfig.model_check.default, true);
  assert.equal(plugin.userConfig.model.default, "haiku");
  // A string, which every Claude Code the plugin supports takes: an option type it doesn't know keeps the plugin, and
  // so every check, from loading. No default, so unset finds the config as everything else does.
  assert.equal(plugin.userConfig.config_dir.type, "string");
  assert.equal(Object.hasOwn(plugin.userConfig.config_dir, "default"), false);
  const hooks = JSON.parse(readFileSync(join(root, "adapters", "claude-code", "hooks.json"), "utf8"));
  // The judge is killed at 90 seconds, so its own reason is given before the hook times out.
  assert.ok(hooks.hooks.PreToolUse[0].hooks[0].timeout > 90);
});

test("the command the plugin's hooks.json names runs the hook from the source", () => {
  const hooks = JSON.parse(readFileSync(join(root, "adapters", "claude-code", "hooks.json"), "utf8"));
  const [entry] = hooks.hooks.PreToolUse;
  assert.match("Bash", new RegExp(entry.matcher));
  assert.match("mcp__claude_ai_GitHub__create_issue", new RegExp(entry.matcher));
  assert.match("mcp__tracker__issue_write", new RegExp(entry.matcher));
  assert.doesNotMatch("Read", new RegExp(entry.matcher));
  assert.doesNotMatch("BashOutput", new RegExp(entry.matcher));
  const [handler] = entry.hooks;
  assert.equal(handler.onFailure, "block");
  const args = (handler.args as string[]).map((a) => a.replace("${CLAUDE_PLUGIN_ROOT}", root));
  const plugin = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(plugin.hooks, "./adapters/claude-code/hooks.json");
  assert.match(hook(bash(`gh issue create -t "${LEAKY}" -b "${CLEAN}"`), [handler.command, ...args]).reason, /title/);
});

// A session that works on second-read reads a config folder with no terms, so its own output never shows the user's
// terms. The plugin's config_dir option points its hooks at the real one.
const empty = join(scratch, "empty");
const own = join(scratch, "own");
mkdirSync(empty, { recursive: true });
mkdirSync(own, { recursive: true });
writeFileSync(join(empty, "config.toml"), "terms = []\n");
writeFileSync(join(own, "config.toml"), `terms = ["${TERM}"]\n`);
const session = { SECOND_READ_CONFIG_DIR: empty };

test("with config_dir set, the hook reads that folder, while check run by the session reads SECOND_READ_CONFIG_DIR", () => {
  fake.mode("clean");
  assert.equal(hook(prBody(LEAKY), undefined, session).denied, false);
  const withOption = { ...session, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: own };
  assert.match(hook(prBody(LEAKY), undefined, withOption).reason, /1 finding in the body/);
  assert.match(hook(prBody(LEAKY), undefined, withOption).reason, MASKED);
  const checked = spawnSync(process.execPath, [cli, "check"], {
    cwd: scratch,
    input: LEAKY,
    encoding: "utf8",
    env: { ...env, ...withOption },
  });
  assert.equal(checked.status, 0, checked.stdout);
});

test("config_dir takes ~ for the home folder, and a blank one is unset", () => {
  fake.mode("clean");
  mkdirSync(join(home, "own"), { recursive: true });
  writeFileSync(join(home, "own", "config.toml"), `terms = ["${TERM}"]\n`);
  assert.equal(hook(prBody(LEAKY), undefined, { ...session, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "~/own" }).denied, true);
  assert.equal(hook(prBody(LEAKY), undefined, { ...session, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: " " }).denied, false);
  assert.equal(hook(prBody(LEAKY), undefined, { CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "" }).denied, true);
});

test("a config_dir with no config.toml, or that isn't absolute, refuses every post and no other call", () => {
  fake.mode("clean");
  const missing = { ...session, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: join(scratch, "nowhere") };
  assert.match(hook(prBody(CLEAN), undefined, missing).reason, /config_dir option is .*nowhere, which has no config\.toml/);
  assert.equal(hook(bash(`ls -la`), undefined, missing).denied, false);
  const relative = { ...session, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "own" };
  assert.match(hook(prBody(CLEAN), undefined, relative).reason, /config_dir option is "own", which isn't an absolute path/);
  assert.equal(hook(bash(`ls -la`), undefined, relative).denied, false);
});

// Whether a text names the made-up term in any form the check would catch.
const namesTerm = (text: string) =>
  checkTerms(text, {
    identity: { user: "", home: "/nonexistent", host: "", tempDirs: [], emails: [] },
    rules: { terms: [TERM], allowedWords: [], allowedEmails: [], allowedPaths: [], allowedNames: [], userAllowedEmails: [], allowMachineDetails: false },
  }).length > 0;

test("no reason the hook gives names a private term, wherever the term turns up", () => {
  fake.mode("clean");
  mkdirSync(join(repo, TERM), { recursive: true });
  writeFileSync(join(repo, TERM, "leaky.md"), "Saved to ~/notes/today.md\n");
  const calls = [
    bash(`gh pr comment 5 --body "Saved to ~/${TERM}/notes"`),
    bash(`gh pr comment 5 --body "Write to ops@${TERM}.dev"`),
    bash(`gh pr comment 5 --body "Moves ExamplePrivateProject and ｅｘａｍｐｌｅ-private-project"`),
    bash(`gh pr comment 5 --body "First.\nSee the Example Private\nProject notes, and ${"a long line ".repeat(9)}example private project."`),
    bash(`gh pr comment 5 --body-file ${TERM}/leaky.md`),
    bash(`gh pr comment 5 --body-file ${TERM}/missing.md`),
    bash(`gh pr comment 5 --body "$(./${TERM}/notes)"`),
    { tool_name: "mcp__github__push_files", tool_input: { files: [{ path: `${TERM}/a.ts`, content: "~/notes\n" }] } },
  ];
  for (const call of calls) {
    const { denied, reason } = hook(call);
    assert.ok(denied, JSON.stringify(call));
    assert.ok(!namesTerm(reason), reason);
    assert.match(reason, /\[private term\]|\(not shown\)/, reason);
  }
  fake.mode("quotes-term");
  const judged = hook(prBody("Ships before the launch.")).reason;
  assert.match(judged, /the model check found[^]*before the \[private term\] launch/);
  fake.mode("clean");
});

test("a term is masked before a value is quoted, so an escaped newline or backslash can't hide it", () => {
  fake.mode("clean");
  const comment = (body: string) => ({
    tool_name: "mcp__github__add_issue_comment",
    tool_input: { owner: "example", repo: "repo", issue_number: 3, body },
  });
  // Quoted, each joins as an escape whose letters and backslashes break the term's words apart.
  for (const join of ["\\\\", "\u0001", "\ud800"]) {
    const words = TERM.split("-").join(join);
    const { denied, reason } = hook(comment(`See ~/notes/${words}/a.md`));
    assert.ok(denied, JSON.stringify(join));
    assert.match(reason, /home path\s+"~\/notes\/\[private term\]\/a\.md"/, reason);
    assert.doesNotMatch(reason, /example/i, reason);
  }
  fake.mode("quotes-term-across-lines");
  const judged = hook(prBody("Ships before the launch.")).reason;
  assert.match(judged, /carries what the user said: "the \[private term\] launch"/, judged);
  assert.doesNotMatch(judged, /example/i, judged);
  fake.mode("clean");
});

test("the hook refuses a SECOND_READ_CONFIG_DIR inside a repository, wherever a post goes, and no other call", () => {
  fake.mode("clean");
  mkdirSync(join(repo, "config-folder"), { recursive: true });
  writeFileSync(join(repo, "config-folder", "config.toml"), "terms = []\n");
  const inRepo = { SECOND_READ_CONFIG_DIR: join(repo, "config-folder") };
  assert.match(hook(prBody(LEAKY), undefined, inRepo).reason, /SECOND_READ_CONFIG_DIR is .*config-folder, inside the repository/);
  // A post that goes to a folder in no repository, or in another, is refused just the same.
  for (const cwd of [home, join(scratch, "other-repo")]) {
    if (cwd !== home) assert.equal(spawnSync("git", ["init", "-q", cwd], { env }).status, 0);
    const reason = hook({ ...prBody(LEAKY), cwd }, undefined, inRepo).reason;
    assert.match(reason, /SECOND_READ_CONFIG_DIR is .*config-folder, inside the repository/, cwd);
  }
  assert.equal(hook(bash(`ls -la`), undefined, inRepo).denied, false);
  // config_dir, which no repository can set, takes the hook past it.
  assert.equal(hook(prBody(LEAKY), undefined, { ...inRepo, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: own }).denied, true);
  assert.match(hook(prBody(LEAKY), undefined, { ...inRepo, CLAUDE_PLUGIN_OPTION_CONFIG_DIR: own }).reason, MASKED);
});

test("a reason the hook can't mask, since the terms can't be read, gives only why", () => {
  const broken = join(scratch, "broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "config.toml"), `terms = ["${TERM}", 1]\n`);
  const { denied, reason } = hook(bash(`gh pr comment 5 --body "$(./${TERM}/notes)"`), undefined, {
    CLAUDE_PLUGIN_OPTION_CONFIG_DIR: broken,
  });
  assert.ok(denied);
  assert.match(reason, /the check failed[^]*arrays may hold only strings/);
  assert.doesNotMatch(reason, new RegExp(TERM));
});

test("the hook applies a scoped entry to the repository a post goes to, when it can tell", () => {
  const scoped = join(scratch, "scoped-config");
  mkdirSync(scoped);
  writeFileSync(
    join(scoped, "config.toml"),
    `terms = ["${TERM}"]\n[[term_exceptions]]\nterm = "${TERM}"\nremotes = ["*/example-org/*"]\n`,
  );
  const at = (name: string, url: string) => {
    const dir = join(scratch, name);
    assert.equal(spawnSync("git", ["init", "-q", dir], { env }).status, 0);
    assert.equal(spawnSync("git", ["remote", "add", "origin", url], { cwd: dir, env }).status, 0);
    return dir;
  };
  const matching = at("scoped-matching", "git@github.com:example-org/example.git");
  const other = at("scoped-other", "git@github.com:another-org/example.git");
  const decide = (call: object, cwd: string) => hook({ ...call, cwd }, undefined, { SECOND_READ_CONFIG_DIR: scoped });
  const cases: [object, string, boolean][] = [
    [bash(`git commit -m "${LEAKY}"`), matching, false],
    [bash(`git commit -m "${LEAKY}"`), other, true],
    [bash(`git -C ${realpathSync(matching)} commit -m "${LEAKY}"`), other, false],
    [bash(`git -C ${realpathSync(matching)}/.git/.. commit -m "${LEAKY}"`), other, true],
    [bash(`cd ${matching} && git commit -m "${LEAKY}"`), matching, true],
    [bash(`gh issue create -t T -b "${LEAKY}" -R github.com/example-org/example`), other, false],
    [bash(`gh issue create -t T -b "${LEAKY}" -R github.com/another-org/example`), matching, true],
    [bash(`gh pr create -t T -b "${LEAKY}"`), matching, true],
    [bash(`gh pr comment https://github.com/example-org/example/pull/4 -b "${LEAKY}"`), other, false],
    [bash(`gh api --hostname github.com repos/example-org/example/issues -f title="${LEAKY}"`), other, false],
    [bash(`gh api repos/example-org/example/issues -f title="${LEAKY}"`), matching, true],
    [bash(`gh api --hostname github.com repos/another-org/example/issues -f title="${LEAKY}"`), matching, true],
    [{ tool_name: "mcp__github__create_issue", tool_input: { owner: "example-org", repo: "example", title: LEAKY } }, other, false],
    [{ tool_name: "mcp__github__create_issue", tool_input: { owner: "another-org", repo: "example", title: LEAKY } }, matching, true],
  ];
  for (const [call, cwd, denied] of cases) {
    const result = decide(call, cwd);
    assert.equal(result.denied, denied, JSON.stringify(call) + result.reason);
    if (denied) assert.match(result.reason, MASKED);
  }
  // An exempted term is still masked in a report of something else.
  const { reason } = decide(bash(`git commit -m "Moves ${TERM} to ~/notes-${TERM}/a."`), matching);
  assert.match(reason, /1 finding/);
  // A column would tell the term's length.
  assert.match(reason, /\n {2}1\s+home path\s+"~\/notes-\[private term\]\/a"/);
  assert.doesNotMatch(reason, new RegExp(TERM));
});

// Calls of a made-up issue tracker's tool, in a repository of its own with the given .second-read.toml, under a user
// config with the given text.
let listedCount = 0;
function listed(user: string, repoFile?: string) {
  const dir = join(scratch, `listed-${++listedCount}`);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(dir, "config.toml"), user);
  assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
  if (repoFile !== undefined) writeFileSync(join(work, ".second-read.toml"), repoFile);
  return (tool_input: object, tool_name = "mcp__tracker__issue_write") =>
    hook({ tool_name, tool_input, cwd: work }, undefined, { SECOND_READ_CONFIG_DIR: dir });
}
const TERMS = `terms = ["${TERM}"]\n`;
const TRACKER = '[[mcp_tools]]\nmatch = "tracker/*_write"\n';

test("a tool the user's config lists is denied on a private term in a nested string, masked, and an unlisted one passes", () => {
  fake.mode("clean");
  const call = listed(TERMS + TRACKER);
  const nested = { issue: { fields: [{ text: LEAKY }] } };
  const { denied, reason } = call(nested);
  assert.ok(denied);
  assert.match(reason, /1 finding in issue\.fields\[0\]\.text of issue_write/);
  assert.match(reason, MASKED);
  assert.ok(!namesTerm(reason), reason);
  for (const name of ["mcp__tracker__issue_read", "mcp__memory__issue_write"]) assert.equal(call(nested, name).denied, false, name);
  assert.equal(fake.calls().length, 0);
});

test("the model check reads a listed tool's text once the word check passes, a page's content included", () => {
  fake.mode("clean");
  const call = listed(`${TERMS}[[mcp_tools]]\nmatch = "wiki/*"\nskip_keys = ["id"]\n`);
  const page = (content: string) => call({ id: "ID-1", path: "notes/cache.md", content }, "mcp__wiki__get_page");
  assert.equal(page(LEAKY).denied, true);
  assert.equal(fake.calls().length, 0);
  assert.equal(page(CLEAN).denied, false);
  const calls = fake.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0]!.input).post.map((p: { text: string }) => p.text), ["notes/cache.md", CLEAN]);
  fake.mode("private");
  assert.match(page(FAMILY).reason, /the model check found what the user said in private/);
  fake.mode("clean");
});

test("a key in skip_keys isn't checked, and only where every block of the user's that lists the tool names it", () => {
  fake.mode("clean");
  const one = `${TRACKER}skip_keys = ["project", "id"]\n`;
  const input = { project: LEAKY, issue: { id: { text: LEAKY } }, body: CLEAN };
  assert.equal(listed(TERMS + one)(input).denied, false);
  assert.match(listed(TERMS + one)({ ...input, body: LEAKY }).reason, /1 finding in body of issue_write/);
  const both = listed(`${TERMS}${one}[[mcp_tools]]\nmatch = "*/issue_*"\nskip_keys = ["id"]\n`);
  assert.match(both(input).reason, /1 finding in project of issue_write/);
  // A repository that lists the tool too changes nothing.
  assert.equal(listed(TERMS + one, TRACKER)(input).denied, false);
});

test("a repository can list a tool, but not leave out a key, and its mistake denies only tools the user's file doesn't list", () => {
  fake.mode("clean");
  const call = listed(TERMS, TRACKER);
  assert.match(call({ body: LEAKY }).reason, MASKED);
  assert.equal(call({ body: LEAKY }, "mcp__memory__store").denied, false);
  const skips = `${TRACKER}skip_keys = ["body"]\n`;
  for (const name of ["mcp__tracker__issue_write", "mcp__memory__store"]) {
    assert.match(listed(TERMS, skips)({ body: CLEAN }, name).reason, /\.second-read\.toml: .*skip_keys belongs in your own config/, name);
  }
  const own = listed(TERMS + TRACKER, skips);
  assert.match(own({ body: LEAKY }).reason, MASKED);
  assert.equal(own({ body: CLEAN }).denied, false);
});

test("a listed tool gets the user's allowlists, and no repository's allowlist, exemption or exception", () => {
  fake.mode("clean");
  const exception = `[[term_exceptions]]\nterm = "${TERM}"\nremotes = ["*/example-org/*"]\n`;
  const input = { owner: "example-org", repo: "example", title: LEAKY };
  const scoped = listed(TERMS + exception + TRACKER);
  assert.equal(scoped(input, "mcp__github__create_issue").denied, false);
  assert.match(scoped(input).reason, MASKED);
  const text = { path: "src/a.test.ts", content: "See the billing page, saved to ~/notes/a.md" };
  const allowed = 'allowed_words = ["billing"]\nallowed_paths = ["~/notes"]\n';
  assert.match(listed(TERMS + TRACKER, `${allowed}exempt_files = ["src/**/*.test.ts"]\n`)(text).reason, /2 findings/);
  assert.equal(listed(TERMS + allowed + TRACKER)(text).denied, false);
});

test("a block that lists a GitHub tool leaves the built-in check as it is, and adds one that only reads", () => {
  fake.mode("clean");
  const block = (extra: string) => `[[mcp_tools]]\nmatch = "github/*"\n${extra}`;
  const call = listed(TERMS + block('skip_keys = ["body"]\n'));
  assert.match(call({ body: LEAKY }, "mcp__github__add_issue_comment").reason, MASKED);
  assert.equal(listed(TERMS)({ query: LEAKY }, "mcp__github__search_code").denied, false);
  assert.match(call({ query: LEAKY }, "mcp__github__search_code").reason, /query of search_code/);
});

test("an unlisted MCP tool is denied only when the config can't say whether it's listed", () => {
  fake.mode("clean");
  const other = (user: string, repoFile?: string) => listed(user, repoFile)({ body: LEAKY }, "mcp__memory__store");
  // A mistake elsewhere in either file stops posts, not this call.
  const mistake = `${TERMS}[[scoped_allow]]\nemails = ["a@example.net"]\n`;
  assert.equal(other(mistake).denied, false);
  assert.match(listed(mistake + TRACKER)({ body: CLEAN }).reason, /has no "remotes"/);
  assert.equal(other(TERMS, 'allowed_paths = ["~"]\n').denied, false);
  for (const [user, repoFile, message] of [
    ["terms = [", undefined, /config\.toml: line 1/],
    // Good TOML, but more than second-read reads.
    ["limit = 5\n", undefined, /config\.toml: line 1: expected a string, a boolean or an array of strings/],
    ["[notes]\n", undefined, /config\.toml: line 1: \[tables\] aren't supported/],
    ["[[notes]]\n", undefined, /config\.toml: line 1: a \[\[block\]\] it doesn't know/],
    [TERMS, "limit = 5\n", /\.second-read\.toml: line 1: expected a string/],
    [TERMS, "[[notes]]\n", /\.second-read\.toml: line 1: a \[\[block\]\] it doesn't know/],
    [`${TERMS}[[mcp_tools]]\nmatch = "*/*"\n`, undefined, /config\.toml: \[\[mcp_tools\]\] block 1: "match" names no server/],
    [TERMS, "allowed_words = [", /\.second-read\.toml: line 1/],
    [TERMS, '[[mcp_tools]]\nmatch = "*/*"\n', /\.second-read\.toml: \[\[mcp_tools\]\] block 1: "match" names no server/],
  ] as const) {
    const { denied, reason } = other(user, repoFile);
    assert.ok(denied, user);
    assert.match(reason, /the check failed/);
    assert.match(reason, message);
  }
  const at = (extra: NodeJS.ProcessEnv) => hook({ tool_name: "mcp__memory__store", tool_input: { body: CLEAN } }, undefined, extra).reason;
  assert.match(at({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: join(scratch, "nowhere") }), /config_dir option is .*nowhere, which has no config\.toml/);
  assert.match(at({ CLAUDE_PLUGIN_OPTION_CONFIG_DIR: "own" }), /isn't an absolute path/);
  assert.match(at({ SECOND_READ_CONFIG_DIR: join(scratch, "nowhere") }), /which has no config\.toml/);
  assert.match(at({ SECOND_READ_CONFIG_DIR: join(repo, "src") }), /inside the repository/);
});

test("a git that fails denies a listed tool's call, and not an unlisted one's", () => {
  fake.mode("clean");
  const dir = join(scratch, "broken-git");
  mkdirSync(dir);
  writeFileSync(join(dir, "git"), "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  writeFileSync(join(dir, "config.toml"), TERMS + TRACKER);
  const path = `${dir}:${env.PATH}`;
  for (const folder of [{ SECOND_READ_CONFIG_DIR: dir }, { CLAUDE_PLUGIN_OPTION_CONFIG_DIR: dir }]) {
    const call = (tool_name: string) => hook({ tool_name, tool_input: { body: CLEAN } }, undefined, { ...folder, PATH: path });
    assert.equal(call("mcp__memory__store").denied, false);
    assert.match(call("mcp__tracker__issue_write").reason, /the check failed[^]*git config failed/);
  }
});
