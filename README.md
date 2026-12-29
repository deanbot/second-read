# second-read

_A privacy check on agent-written commits, issues, PRs and comments, for any coding agent._

Coding agents write a lot of prose on your behalf: commit messages, issue and PR bodies, review comments. Some of it
mentions things about you that you'd never post yourself, such as a path on your machine, the name of a private
project, or a detail about your accounts. Nobody can read every line an agent posts, and a rule in a prompt is
followed most of the time, not every time. Once a slip is posted, it's hard to take back: edit histories keep old
revisions, and a commit is public until the history is rewritten.

second-read reads what's about to go out and stops it when it finds something private. It doesn't rewrite your text.
It refuses, names what it found, and leaves the fix to you or your agent.

What it catches is meant to be fixed by whoever wrote it, so a refusal names the fix: the words to change and where
they are, without printing a private term. A check that couldn't run says so, and never reads as a finding about
the text.

> **Status:** early. The check, the git and `gh` guards and the Claude Code plugin with its model check run; other
> agent adapters and the sweep are planned.
> [PLAN.md](./PLAN.md) is the design.

## What it checks

- **Paths on your machine:** anything under your home folder, temporary and scratch folders.
- **Who you are on this machine:** your account name, your machine's name and email addresses, apart from the
  ones you allow (such as GitHub's `noreply` address). Your own address, git's `user.email`, is checked whatever a
  repository allows.
- **Details of your machine's hardware:** its core count, model year, OS version and free disk space. A requirement, a
  CI runner's size, and the chip and memory a measurement names are fine.
- **Money and accounts:** plans, billing, payments, spending, usage limits, what you will or won't pay for, and
  credentials.
- **Your own list of private words:** project, folder, character or client names, in a file on your machine that is
  never checked in anywhere.
- **What you told the agent in private**, where an agent tool can run a model check. That means your reasons,
  feelings, frustrations and preferences, and your life outside the work, quoted or paraphrased. A post should say
  what changed, not why you personally decided it, unless that reason is about the work.
- **Other paraphrases**, by the same model check: "your disk is nearly full", a description of your accounts or
  your setup.

It isn't a secrets scanner. Tools like gitleaks find keys and tokens, and second-read is meant to run beside one.

## Where it runs

- **git hooks:** commit messages, and the lines a push adds.
- **A `gh` shim:** the text of issues, pull requests, comments, releases, gists, labels and repositories, and the
  names they're given, before the real `gh` sends it.
- **Agent adapters**, for posts that don't go through `git` or `gh`, such as a GitHub tool an agent calls directly.
  Claude Code comes first. Other agents follow, each written from its tool's own hook docs.
- **A sweep** of what's already posted to a repository, edit histories included.

The check, the git hooks and the `gh` shim run on your machine, and the text they read goes nowhere else. Only the
Claude Code plugin's model check sends text: the post and your turns in the conversation, to the model provider your
session already uses. You can turn it off.

## Install

second-read needs Node 22 or newer.

```sh
npm install -g second-read
second-read init
```

`init` writes your config file and says how to add your private terms. To update later, run
`npm install -g second-read` again.

## Using the check

```sh
second-read init                                  # writes your config file, with no terms in it
echo "$MESSAGE" | second-read check --kind commit
```

`check` exits `0` when the text is clean, `1` with findings and `2` when the check itself fails, so a guard can
refuse on anything but `0`. The report names each finding's category, line and text, and is printed only on your
machine.

Your config file is `~/.config/second-read/config.toml` (`$XDG_CONFIG_HOME`, or `%APPDATA%` on Windows), or
`config.toml` in the folder `SECOND_READ_CONFIG_DIR` names:

```toml
terms = ["example-private-project"]       # never posted; see below
allowed_words = ["billing"]               # money words that are fine to post
allowed_emails = ["*@example.com"]
allowed_paths = ["~/.config/some-tool"]
allowed_names = ["juniper"]               # your account or machine name, when it's an ordinary word
allow_machine_details = false             # true lets your machine's hardware details through; see below
```

A term matches in any case, with or without accents, in fullwidth forms, with invisible characters inside it, and
with its words joined by spaces, hyphens or nothing. It doesn't catch misspellings.

These paths are allowed by default: `~/.config`, `~/.local`, `~/.cache`, `~/.ssh`, `~/.gitconfig`, `~/.npmrc`,
`~/.bashrc`, `~/.bash_profile`, `~/.zshrc` and `~/.profile`, and everything under each. A path is matched with `.`
and `..` resolved and repeated slashes collapsed, and it's allowed only when it stays inside the allowed folder it
starts in: with `<folder>` allowed, `<folder>/a/../b` is allowed, and `<folder>/../x` isn't.

### `SECOND_READ_CONFIG_DIR`

`SECOND_READ_CONFIG_DIR` names another config folder, for tests, or for an agent session whose own output should
never show your terms. The guards and the plugin can each be given your real one: see
[the guards' own folder](#a-config-folder-of-the-guards-own) and
[the plugin's](#a-config-folder-of-the-plugins-own). Agent tools can set variables from settings checked into a
repository: Claude Code's project `.claude/settings.json` applies to "everyone working in the project, checked into
source control", its `env` key can be set in any settings file, and only a few named variables are kept from
project settings. So a repository could point the variable at a config of its own choosing. The same goes for the
variables that choose the platform's folder: `XDG_CONFIG_HOME`, `APPDATA`, and `HOME` or `USERPROFILE`. Whichever
of them chose the folder, the check refuses the forms that would let a repository pick it:

- **A folder inside any git repository**, its work tree or `.git`, through symlinks too, wherever the check runs
  from. Point the variable at a folder outside every repository, or unset it.
- **A relative path**, which would be read from wherever the check runs. A leading `~` is your home folder, since
  settings files hand the value over with no shell to expand it.
- **A folder with no `config.toml`.** A missing file would mean no terms, so a folder every machine has, such as
  `/`, `/var/empty` or the system's temp folder, would switch the term check off. A folder that's meant to have no
  terms holds a file without any, which `init` writes, with the variable set as the check sees it:

  ```sh
  SECOND_READ_CONFIG_DIR=/path/to/folder second-read init
  ```

Each makes the check fail, so the guards refuse until it's fixed. Your account's own default folder is the one
exception: `~/.config/second-read` (`AppData\Roaming\second-read` on Windows), with `~` the home folder your
account has on the system rather than `HOME`, which no repository's settings can change. It's read even when your
home folder is itself a git repository, and a missing file there still means no terms yet.

**Upgrading:** run `init` once, with the same variables set, or every check fails, if your config folder has no
`config.toml` and any of these is true:

- `SECOND_READ_CONFIG_DIR` names it;
- `XDG_CONFIG_HOME` or `APPDATA` points somewhere other than your account's default;
- `HOME` isn't your account's home folder, as under `sudo` without `-H` or in some CI containers.

The machine name isn't flagged when it's one a system gives by default, such as `MacBook-Pro`, `raspberrypi` or
`penguin`, or a word for the kind of computer, such as `laptop`. Any other name is, even an ordinary word, since a
name someone chose can say who they are. If yours is a word that's fine to post, put it in `allowed_names`, and
the same goes for an account name. Paths with your account name in them are still flagged.

A detail of your machine is found by how it's written, never by reading your machine:

- **A core count or a model year** counts on a computer the text names, such as a laptop or a Mac, whoever's it is.
- **An OS version or free disk space** counts only in a sentence that names your machine: `my`, `our`, `this`,
  `the local`, `the author's`, `the maintainer's` or `the reviewer's`, then a word for a computer or a disk. Naming
  the machine in one sentence or list item doesn't carry into the next.
- **A requirement and a hosted computer pass:** what something needs, supports or is recommended for, a CI runner, a
  virtual machine, a container, a server or a cloud instance.

So it also refuses an example that names a computer by its core count, or a bug seen on one model year. It misses an OS
version with none of those words, since that reads the same as what a release was tested on, and a core count beside
words for a server, a container or a CI runner. To rewrite one, drop the number, or name only the chip and memory of
what you measured. `allow_machine_details = true` in your own file switches this check off; `allowed_words` doesn't.

A repository can check in a `.second-read.toml` with the same `allowed_*` keys, but for `allowed_names`: naming
your machine there would post it. `allow_machine_details` there is an error too. It can't hold `terms`, and it's an
error if it names one of your private terms. Since anyone who can change the repository can change it, it also can't
switch a whole check off: `allowed_paths` can't take in all of `~` or a temp folder (with `..` resolved, so not a path
that climbs back up to `~` either), and each `allowed_emails` pattern needs a fixed domain (`*@example.com` or
`*@*.example.com`, not `*@*` or `*@*.com`). Your own file has none of these limits.

A `.second-read.toml` can also list more MCP tools for the Claude Code plugin to check: see
[other MCP tools](#other-mcp-tools).

A pattern with a fixed domain can still take in a lot, such as `*@*.co.uk`, or `*@gmail.com` and everyone there. So
your own addresses, each `user.email` git uses where the check runs, are checked whatever a repository allows,
unless one is a noreply address. Your own file allows one only by naming it exactly, as `git commit -s` needs: a
pattern such as `*@gmail.com` is for other people's addresses, and doesn't take in yours.

A repository whose code or tests hold paths, emails or money words on purpose can list those files in its
`.second-read.toml`:

```toml
exempt_files = ["src/**/*.test.ts", "fixtures/"]
```

`pre-push` checks the lines a push adds to them for your private terms only. Each glob is a path from the top of the
repository: `*` and `?` stay within one folder, `**` takes in any number of them, and a trailing `/` takes in a
whole folder. A glob made only of wildcards and dots, such as `**` or `**/*.*`, is an error, since it takes in nearly
every file; one for dotfiles, such as `**/.*`, is fine. Commit and tag messages, branch and tag names, and everything
the `gh` shim sends are still checked in full, a gist's files included: a gist is a post of its own.

### Exceptions for named repositories

A private project's name is fine to post in that project's own repository. Your own `config.toml` can let a private
term, an email or a path through to the repositories it names, and nowhere else:

```toml
[[term_exceptions]]
term = "example-private-project"
remotes = ["*/example-org/example-private-project"]

[[scoped_allow]]
remotes = ["*/example-org/*"]
emails = ["first.last@example.com"]
paths = ["~/.config/example-tool"]
```

These blocks go last in the file, since a key below one belongs to it. A repository's `.second-read.toml` can't hold
either, and still can't name an excepted term.

- **`term`** is one of your `terms`. The exception covers everything that term matches, in any case and with its words
  joined any way. Your other terms are still checked, even where they overlap it.
- **`emails`** works as `allowed_emails` does: your own address has to be written out in full. **`paths`** works as
  `allowed_paths` does, but can't take in all of `~` or a temp folder.
- **`remotes`** are globs over `host/owner/repo`, in any case. A remote's URL is read as that whichever form it has:
  `https://`, `ssh://` or `git@host:`, with or without a user and `.git`. `*` and `?` stay within one part, and `**`
  takes in any number of them. Some of the owner or repository has to be written out, so `*/*/*` and
  `github.com/**` are errors.

An entry applies only when every repository the text can reach matches one block's `remotes`:

- **A push:** the URL it goes to, and every other fetch and push URL of the remote it names.
- **A commit or tag message, and `second-read check`:** every fetch and push URL of every remote. With no remote yet,
  or one that's a folder, nothing is let through.
- **A `gh` post, in the shim:** the repository `--repo` or an issue's or pull request's URL names; one without its
  host is on `GH_HOST`, or else `github.com`. When the command names none, `GH_REPO`, or else every remote and the
  default `gh repo set-default` saved.
- **A call in the plugin:** one that's a single `gh` or `git` command, its words written out, and nothing else: no `cd`,
  variable, `$(…)`, glob, pipe, redirection, wrapper or second command. A `git commit` or `git tag` goes by every
  remote, as above. A `gh` post has to name its repository once, with its host (`--repo github.com/<owner>/<repo>`, or
  an issue's or pull request's URL), or be a `gh api --hostname <host> repos/<owner>/<repo>/…` call. A `git -C` folder
  has to be written without `..` and with no link in it.
- **A GitHub tool's post, in the plugin:** the `owner` and `repo` it's given, on `github.com`, for the tools for issues,
  pull requests, comments, reviews and releases.

Anything else is checked as usual, such as gists, `gh repo`, GraphQL, other `gh api` endpoints, and in the plugin, a
`gh` call that doesn't write out its host.

Some limits:

- `pre-push` checks only commits the remote doesn't have yet, going by the branches git last saw there. To point a
  remote at another repository, remove it and add it again (`git remote remove`, then `git remote add`) rather than use
  `git remote set-url`, which keeps the old repository's branches.
- `gh` logged in to a single host other than `github.com` takes that host by default, which isn't read: set
  `GH_HOST`, or write the host in `--repo`.
- A remote or `--repo` with an SSH alias for its host, as in `git@work:<owner>/<repo>`, is read as on a host of that
  name.
- A GitHub tool's post is taken as going to its `owner` and `repo`, whatever its other arguments name.
- The plugin's model check doesn't read these blocks, so it can still refuse a post that names a private project.

## The guards

```sh
second-read hooks install    # in a repository: adds the commit-msg and pre-push hooks
second-read shim install     # writes a gh shim, and says which folder to put ahead of gh on PATH
```

- **`commit-msg`** checks the message git is about to commit, in a repository with a remote that leaves the machine
  (see below).
- **`pre-push`** checks the message and the added lines of every commit the remote doesn't have yet (for a merge, the
  lines in none of its parents, such as a conflict resolution's), and the name each branch and tag gets on the remote,
  with the same checks as a message: a branch called `fix-billing-page` or `paid-plan` is refused for the money words
  unless the allowlist lets them through. An annotated tag's own name is checked too, since it goes with the tag
  whatever the remote calls it. Deleting a branch or tag is never refused, since that's how a leaked name is taken
  back. It also refuses a push that changes a `.second-read.toml`, and prints an id for each change: the new version's
  blob, or the commit that deletes the file. Once you've read the change, push again with
  `SECOND_READ_ALLOWLIST_REVIEWED="<id>"`. An id covers only that change, so a later one is refused again.
  Which commits the remote already has comes from what git last saw on it: the old tip of each branch pushed, and the
  remote's tracking refs. Those refs are used only when every fetch and push URL of the remote names one repository
  (the same host, owner and repository), and no other remote's name nests with its own, as `a` and
  `a/b` do. Otherwise every commit the push sends is checked.
- **The `gh` shim** checks `--title`, `--body`, `--body-file` and a body read from stdin, for `gh issue` and
  `gh pr` `create`, `edit` and `comment`, and `gh pr review`. It also checks the `--comment` that `close` and
  `reopen` leave, and the `--subject`, body and `--author-email` of `gh pr merge`'s merge commit. It checks a
  release's title, notes and tag, and the file name and any label of each asset `gh release create` or
  `gh release upload` sends, a gist's description and the files it uploads, stdin included, with the name
  each is uploaded under, a label's name and description, and a repository's name and description, on
  `gh repo rename` too. A name is checked as a branch name is, and only the new one, so a leaked name can be renamed
  away. Then it runs the real `gh` with the same arguments and input. Every other command, `gh api` included, passes
  straight through.

Each guard refuses on a finding, and also when the check itself fails. A hook that was already in place is set aside
and still runs after the check; `second-read hooks uninstall` removes only second-read's hooks and puts it back. The
repository's `.second-read.toml` is read from the repository the hook runs in, or from the folder the shim runs in.

When `core.hooksPath` points at a checked-in folder, the hooks go into a folder inside `.git` instead, and this
clone's `core.hooksPath` points there. The repository's hooks still run, including ones added later: each hook
githooks(5) lists, except `push-to-checkout`. git runs `reference-transaction` and `post-index-change` very often, so
they run only if the repository had them when you installed; install again after adding one. `hooks uninstall` puts
`core.hooksPath` back. Running the repository's own setup step again, if it sets `core.hooksPath`, turns the guards
off until you install them again.

### Repositories that never leave the machine

A message is checked when it's made only where it can be published from: a repository with at least one remote
that leaves the machine. Where every remote is a folder on this machine (a plain path or a `file://` URL), or there's
no remote at all, nothing written there goes out, so a finding would cost a rewrite and protect nothing.

- **What's skipped:** `commit-msg`, and the plugin's check of `git commit` and `git tag` messages, in a repository
  whose remotes all stay on the machine and whose `pre-push` is second-read's, since that's what checks the messages
  later. A repository without it is checked as before. A push to a folder on the machine isn't checked at all
  (messages, added lines, names, or a change to `.second-read.toml`), since it sends nothing out.
- **What the plugin still checks now:** a commit or tag message in a call that could change the remotes or point git
  at another repository before the commit runs, since the plugin reads the remotes first: `git remote`, `config`,
  `init`, `clone`, `submodule` or `worktree` in the same call, `-c`, `--git-dir` or another option before the
  command, a `GIT_*` variable, a `cd` or `-C` to a folder the shell fills in, or a wrapper that changes folder
  (`env -C`, `sudo -D`, `sudo -i`).
- **What counts as leaving:** every fetch and push URL git would use, with `insteadOf` and `pushInsteadOf` applied.
  Anything but a plain path or a `file://` URL with no host leaves: `https://`, `ssh://`, `git@example.com:…`, a
  host alias such as `example:repo.git`, a `transport::` URL, or a network path such as `//server/share`. A URL that
  can't be read, or a git that can't answer, counts as leaving, so the check runs.
- **When a message does leave:** `pre-push` checks the message of every commit and tag a push sends to a remote that
  leaves, and lists every one with a finding in one refusal. Fixing an old commit means rewriting history, so rewrite
  them all at once: `git rebase -i <oldest listed commit>^`, mark each listed commit `reword`, and push again (add
  `--rebase-merges` if the range has merges). A tag is fixed with `git tag -f -a`.
- **The opt-in:** to check every message when it's made, and every push, as before, set this in your own
  `config.toml` (a repository's `.second-read.toml` can't):

  ```toml
  check_local_commits = true
  ```

Two limits:

- A local repository pushed onward is checked only if its own hooks run: a push into a bare repository on the
  machine sends its commits unchecked, and a push from there goes out under that repository's hooks. Run
  `second-read hooks install` in the bare repository too, and its `pre-push` checks every message it sends out.
- A plain path counts as local even when it's on a network mount.

### A config folder of the guards' own

A session whose commands read a `SECOND_READ_CONFIG_DIR` with no terms runs its `git commit`, `git push` and `gh`
there too, so the guards would read that folder and check by patterns only. `SECOND_READ_GUARD_CONFIG_DIR` points
the git hooks and the gh shim at your real config, set beside the other variable, for example in the session's
settings:

```json
"env": {
  "SECOND_READ_CONFIG_DIR": "/path/to/folder-with-no-terms",
  "SECOND_READ_GUARD_CONFIG_DIR": "~/.config/second-read"
}
```

- **What reads it:** only `commit-msg`, `pre-push` and the shim. `second-read check` and the plugin's hooks keep
  reading `SECOND_READ_CONFIG_DIR`, and the plugin its `config_dir` option.
- **What a guard prints:** while it's set, the guard's report goes into the session, so it never names a private
  term, as the plugin's deny reasons don't. A term's finding gives its line and rule, and the line itself with each
  term as `[private term]`, and a term anywhere else, in a branch's name, a file's name, a path or an error, reads
  `[private term]` too. Unset, a guard prints what it found, for you at your terminal.
- **The rules:** the same as `SECOND_READ_CONFIG_DIR`'s, since a repository's settings can set it too. The folder
  has to hold a `config.toml`, the path has to be absolute or start with `~`, and it can't be inside a git
  repository, unless it's your account's own default folder. If any is wrong, every guard refuses until it's fixed;
  a `gh` command that posts nothing still runs.
- **Set but blank refuses too.** A repository's settings can set a variable but not unset it, so a blank value
  there would otherwise turn yours off, and the guards would fall back to the folder with no terms.
- **Where to set the pair:** in `.claude/settings.local.json` or with `--settings`, never in settings checked into
  a repository. A project's shared `.claude/settings.json` overrides the same variable in your
  user settings; the local file and `--settings` sit above it.
- **What it doesn't hide:** the session's commands can see the variable, as they see every other. It names a folder,
  not your terms, and your default folder is as easy to find. An empty `SECOND_READ_CONFIG_DIR` keeps your terms out
  of what second-read prints into the session; it never kept the file from being read.

Unset, the guards find your config as everything else does.

## The Claude Code plugin

The plugin checks what Claude Code is about to post, before the tool call runs. When it finds something, it denies
the call and gives Claude the report as the reason, so Claude can fix the text and try again. It needs Claude Code
2.1.295 or newer and Node 22.18 or newer on `PATH`, and it reads the same config files as the guards.

1. Add this repository as a plugin marketplace:

   ```sh
   claude plugin marketplace add deanbot/second-read
   ```

2. Install the plugin:

   ```sh
   claude plugin install second-read@second-read
   ```

3. Check that it's installed and enabled:

   ```sh
   claude plugin list
   ```

It checks:

- **Bash commands that post through `gh`:** the same `gh` commands as the shim, behind `env`, `sudo` and the like,
  and `gh api` calls that send fields (`-f`, `-F`, including `@file`) or an `--input` body, unless they're `GET`. A
  GraphQL query is checked when it's a mutation.
- **`git commit` and `git tag` messages**, from `-m`, `-F` and `--trailer`, except in a repository whose remotes
  never leave the machine (see the guards). What a push sends is the `pre-push` hook's to check. A long option written
  shorter than its name is read as the one option it's short for, as git reads it (`--mess` for `--message`). One that
  fits none of the command's options, or several, is denied: write it out. `gh` takes only full names.
- **GitHub tools from MCP servers:** any tool with `github` in its name, in any case, apart from the ones that only
  read (`get_`, `list_`, `search_`, `_read`). Every string it's given is checked, except `owner` and `repo`. A
  file's contents are checked like the lines a push adds, so `exempt_files` applies to them.
- **Any other MCP tool your config lists:** see [other MCP tools](#other-mcp-tools).

A body can come from a heredoc (`--body "$(cat <<'EOF' … EOF)"`), a here-string, a file, or `cat`, `echo` or
`printf` piped in. A file the same command writes first, as in `cat > body.md <<'EOF'`, is read from the command,
since the hook runs before it does. Posts inside `$(…)` and backticks are checked too. A body the shell fills in
only when the command runs, such as `--body "$BODY"` or what `xargs` adds, can't be read beforehand, so the call is
denied. So is a release asset given as a glob, such as `dist/*.tgz`, whose files may not be there yet. Put the text
in the command, or in a file and pass its path, and name each asset. A body read from `-` or `/dev/stdin` is denied
when the command's input isn't known, as inside `bash -c` or after `exec <`, and so is what `echo` or `printf` pipes in
when its output also goes to a file or it's given an unquoted glob or brace expansion. A body file is read only when
it's a regular file, or a link to one. A pipe, a device, a socket, a folder and a path that can't be opened are text
that isn't known, so a post with one is denied: pass a regular file's path. A settings file is read only when it's a
regular file too, and otherwise the post is denied.

A wrapper's options are read as its own documentation gives them: `env` (GNU and BSD), `sudo`, `xargs`, `time`
(bash's `time -p` included), `exec`, `command`, `nohup`, `nice`, `timeout`, `stdbuf`, `caffeinate`, `doas`,
`setsid`, `ionice`, `flock`, `script`, `chronic`, `watch` and zsh's `noglob`, `nocorrect` and `-`, by name or path,
with a value joined on, after `=`, or as the next word. `busybox` and `toybox` are read past to the applet they name.
bash's `time` may also time a `{ … }` group or a `!` pipeline. A command `flock -c`, `script -c` or `watch` runs
through `sh -c` is read as that script, and the command `xargs` runs is read on past any wrapper in front of it. Each
command `find` runs with `-exec`, `-execdir`, `-ok` or `-okdir` is read, with `{}` as text filled in when it runs, and
so is the script `trap` is given, whose files can't be read beforehand, since it runs later.
A command's name is matched in any case, so `GIT` is read as `git`. A command whose name the shell fills
in, such as `$G` or `$(which git)`, is denied as one it can't read; a name whose last part is written out, such as
`"$TOOLS"/git`, is read as that command. A command's name with an unquoted glob or brace expansion anywhere in it
(`/bin/gi?`, `gi[t]`, `{git,x}`) is denied the same way, since the shell fills it in from the files it finds; so is
a wrapper's own name or a `busybox` or `toybox` command's name written so, and a glob or brace expansion among a
wrapper's options or words before its command (`sudo -u a* …`, `timeout 3* …`), in `git`'s or `gh`'s options or
subcommand words (`git c?mmit`, `gh pr comment 1 --bod[y] …`), anywhere in a call that posts (`git commit -m M
src/*.ts`), anywhere in a `gh` call (quote `'repos/<owner>/<repo>/pulls?state=open'`), or, for a brace expansion,
anywhere in a `git` call. A glob among another `git` call's operands, as in `git add src/*.ts`, is left alone.
Quoted or escaped (`'gi?'`, `gi\?`), a word is read
as written; `[`, `[[` and a lone `{` aren't patterns, and the words of an array assignment, as in
`files=(src/*.ts)`, aren't a command. A word with parentheses straight after its text, as in `/bin/gi(t)` or
`@(git)`, is a pattern in zsh and in bash's `extglob`, so it's read as a glob too. The commands in each item of a
`case` statement (zsh's `case x { … }` and `;|` included) and in a function's body (`f() { … }`, `function f { … }`)
are read where they're written, and so are those of a `$(…)` inside `${…}`, `$((…))` or `((…))`. A `cd` in a
function's body, a case item or a `{ … }` group holds to its end, and after it the folder counts as one that isn't
known: a file named by a relative path there can't be read beforehand, so give its full path, and no repository's
`.second-read.toml` applies to a post made there until a `cd` to a full path. The same goes after a `cd` to a folder the
shell fills in (`cd "$X"`, `cd -`), in `eval`, in a pipe or before a `&`, for a command that a wrapper's option
runs in another folder or `git -C` runs in one the shell fills in, and after `chdir`, which zsh has and bash doesn't. A
function's body runs in the folder it's called from, so a relative path in one can't be read beforehand either. A `cd`
in a subshell or a `$(…)` leaves the folder after it as it was. What a pipe or a redirection gives a compound command,
and what one gives the next command or a file, is text that can't be read beforehand. A form it doesn't read is denied
as syntax it can't read; write the commands out another way. Those are a `case` it can't read to its end, a line
continuation inside an operator or between a `$` and the bracket or quote it opens, `coproc`, zsh's
`repeat`, `foreach` and `always`, a `for` or `select` with its words in parentheses or with no `;` before its `do`, a
command straight after a `[[ … ]]` test or a `for ((…))`, zsh's `e` and `+` glob qualifiers (`*(e:…:)`), a `((…))`
with a quote in it or whose closing parentheses aren't together, bash's `${ command; }`, zsh's `${(e)name}`, a comment
with a quote, a parenthesis, a `$` or a backslash inside an array's `(…)`, and a subshell, a substitution or a
`${…}` that never closes (a `)` in a comment doesn't close one). A command line is read by bash's syntax, plus the
zsh forms above and two more. A word that starts with an unquoted `=`, empty quotes before it aside (`""=git`),
which zsh replaces with a command's full path, is text the shell fills in, and as a command's name, as in `=git`,
it's that command. `=(…)` is read as `<(…)`: its commands are read and its file's text isn't known, so a shell
given one as its script is denied as one it can't find.
A script for `sh -c`, `eval`, `watch`, `flock -c` or `script -c` with any part the outer shell fills in, such as
`bash -c "echo $X"`, is denied the same way, since that part becomes script text; single-quote the script so the
outer shell leaves it alone, or run its commands directly. A shell's options are read before its `-c` script, as in
`bash -lc '…'` or `zsh -oerrexit -c '…'`, each as that shell's own documentation gives them: bash (3.2 and 5.x),
dash, zsh and ksh. `sh` may be any of them, so its options are read only where they all read them alike. A shell
given no `-c` and no script file reads its script from its input, which is read when it's a here-document, a
here-string or what `echo -e`, `echo -E` or `printf` prints, after every redirection of the command's input; other
input, or none, is denied as a script it can't read. A plain `echo` with a backslash, or a lone `-` before its text,
prints differently in zsh and bash, so its text isn't known. A script file (`bash script.sh`) isn't read, unless it
names the shell's input, as `/dev/stdin` does. The script `source` or `.` runs is read the same way, and since it runs
in the shell itself, it can change folder. An option a shell doesn't document, a word before the script with any part
the shell fills in (`bash -o $X`, or a script file's path such as `"$D"/x.sh`; write the path out, or `cd` to its
folder first) or an unquoted brace expansion or glob (`bash *`), and a shell whose options aren't read (`tcsh`,
`fish`, `busybox sh` and others) given an option or its input are denied as scripts it can't find. A login or
interactive shell, one given a startup file by option or by `BASH_ENV`, `ENV` or `ZDOTDIR`, and every zsh, which reads
its `.zshenv`, run a file first that can change folder. Past an option it doesn't know, or `env -S`, which builds the
command from a string, where the command starts isn't known, so the call is denied as one it can't read, whatever
follows. The reason names the wrapper and option, and what to write instead: the command without the wrapper, a `cd`
first in place of an option that changes folder, the option's value as `--name=value`, or for `env -S`, the command
written out in full.

A `git` or `gh` subcommand the shell fills in is denied too, as in `git $X`, `for s in status log; do git $s; done` or a
function that runs `git "$@"`: write the subcommand out. So is a call that posts and is given all of a script's
parameters or more than one element of an array, anywhere in a `${…}` (`gh pr comment 5 "${args[@]}"`), which can hold
options: write the options out. zsh's flags (`${=name}`, `${(f)name}`) and bash's `${!name}` count as more than one. A
lone variable or one element among the operands, as in `gh pr comment "$PR" --body …`, is read as the operand it stands
for. In a call that posts, any other word with an unquoted part the shell fills in is denied, since bash splits it at
its blanks and a piece can be an option. `git tag $V` and `gh pr edit 5 --add-label $L` are denied; put the word in
double quotes. So is one among the options of a wrapper in front of it. A lone `$PR` given as the one issue or pull
request needs no quotes, and neither does a number such as `$((n + 1))`, or a word after `--`, unless the option just
before the `--` may take it as its value. A word `xargs` adds to a call that posts is denied the same way, unless it's
added one at a time, with `-n 1` or `-I`, as the issue or pull request, or after `--`. Any `gh api` call is read as one
that posts here, but for its endpoint (`gh api repos/$O/$R/pulls/$N`). A word that starts with `-` and whose option the
shell fills in, as in `"--$X"`, is denied in quotes too: write the option out.
A name the script defines, such as a function called `echo`, isn't read as the command it's known as; a name that a
heredoc's text only mentions isn't defined.

A command it doesn't read, such as `parallel`, `su -c`, `ssh` or `fd -x`, is denied when one of its words is `git`,
`gh`, `sh`, `bash`, `zsh`, `dash`, `ksh` or `fish`, by name or full path (one under `~` or `"$HOME"` too), or is a
script that calls one or that it can't read, since it may run that word: run the command by itself instead. Such a
script is read as a command line is, so one whose own command isn't read is denied when it names `git`, as in
`npx vitest -t "reads git output"`. So is one with a glob that can match such a name, as text that starts with `* `, or
`f(x) returns 1`, does. Text that only reads as odd syntax or as a glob, and names nothing that could run, passes, as in
`log "[info] (a) done"`. An `alias` for one of them is denied too. A relative path, as in
`eslint src/git`, isn't such a word. Commands known not to run their arguments, such as `echo`, `grep`, `which` and
`brew`, are left alone, and so is a package manager's install or uninstall (`npm install gh`), with no option
before the verb but `-g`, `-y`, `-q` and their like. Where another command that doesn't run its arguments is denied,
the fix is to add its name to that list. Others that mention a shell, such as `docker exec app bash`, are denied. So
is a call of a function the script defines when an argument is `git` or starts with it, as in `log "git ok"`. A
`trap`'s script with a part the shell fills in, as in `trap "rm -f $tmp" EXIT`, is denied; single-quote it. zsh's
`emulate … -c` is denied as a script it can't find.

Its limits:

- **What a program or a script file does by itself isn't read,** including a command `git` or `gh` runs because of an
  option. Neither is code given to an interpreter.
- **A file is read as it is before the command runs.** One that another program writes earlier in the same command,
  and the command then posts, is read as it was. Write it in one call and post it in the next.
- **Names are followed only where the script defines them in plain sight.** A name given its meaning by a file, or by
  assigning to the shell's own tables, isn't, and a file a function's body reads is read as it is before the command
  runs.
- **A script given to a command it doesn't read is read only as far as the plugin can tell it is one.**
- **Some syntax inside a string given to a command it doesn't read is read as plain text.**
- **Some plain text is denied:** in double quotes, a `$` straight before `=`, `~` or `^` is read as zsh's expansion.
  Single quotes work.
- **Arrays set in some forms aren't known as arrays.**
- **A filled-in word among a wrapper's options is refused only where the wrapper runs the post itself.**
- **A program the plugin runs reads its own settings,** and the plugin waits for it.
- **Long text is slow to read** when it's a word of a command the plugin doesn't read, or has many parts the shell
  fills in: about two seconds for 200 KB, and ten for 400 KB.
- **Which commands of a list run isn't followed:** each is read as one that runs.

### Other MCP tools

An issue tracker, a code host or a wiki can post too. List the tools you post through in your own `config.toml`, after
the file's own keys:

```toml
[[mcp_tools]]
match = "tracker/*_write"
skip_keys = ["project", "id"]
```

- **`match`** is a glob over `server/tool`, the two parts of the name Claude Code gives the tool: `tracker/issue_write`
  is `mcp__tracker__issue_write`. A plugin's server is `plugin_<plugin>_<server>`, and a character a name can't have,
  such as a space or a dot, is `_`. `*` stands for any run of characters within one part, and case doesn't count. A
  glob made only of wildcards, such as `*/*`, is an error, and so is one that isn't written this way.
- **`skip_keys`** leaves out arguments by key, spelled exactly, at any depth, with everything under them. When several
  of your blocks list a tool, a key is left out only if each of them names it.

Every other string the tool is given is checked, nested ones included, and then goes to the model check. That holds for
a tool that only reads too, so a narrow glob such as `tracker/*_write` keeps the model check from slowing down each
read. GitHub tools keep their own check, which no block narrows; listing one that only reads adds it.

A listed tool may post anywhere, so only your own `allowed_*` lists apply to it: not those of the repository you're
working in, nor its `exempt_files`, nor your `term_exceptions` and `scoped_allow`.

A repository's `.second-read.toml` can hold `[[mcp_tools]]` blocks too, which only add tools. `skip_keys` there is an
error, and its blocks change nothing for a tool yours list.

**Before you add a block,** update second-read everywhere it reads the file: the npm package, which the git hooks and
the shim run, and the plugin. A version that doesn't know `mcp_tools` refuses every post until it's updated. A block in
a repository's file does that to everyone who works there with an older version.

**What can deny every MCP call:** the plugin's hook starts on each MCP call, which takes about a tenth of a second, and
reads the config to see whether the tool is listed. When it can't tell, it denies the call, whichever tool it is:

- your `config.toml` or the repository's `.second-read.toml` can't be opened, has a mistake in an `[[mcp_tools]]` block,
  or holds something second-read can't parse. That's more than broken TOML: it reads only strings, `true` and `false`,
  arrays of strings, and the `[[blocks]]` it knows, so a number, a `[table]` or any other `[[block]]` counts. The
  reason names the file. Fix it: reading and editing files, and commands that don't post, still work. Any other
  mistake, such as a key it doesn't know, stops only posts and listed tools when it's in your own file, and only posts
  when it's in the repository's;
- the config folder isn't one the check takes: it has no `config.toml`, unless it's your account's default folder, it
  isn't an absolute path, or it's inside a repository. The reason names the setting to fix;
- the hook can't run, crashes or times out. See [how to get out of that](#when-the-hook-cant-run).

### The model check

A post the word check passes then goes to a small model, which reads it beside what you typed in the conversation.
It refuses a post that carries what you told the agent in private, quoted or in other words: why you personally
decided something, rather than what changed, or a description of your machine, home, accounts or private projects.
A reason about the work, such as a bug, a release or a code style you prefer, is fine.

- **When it runs:** only on a call that posts, after the word check passes it, so other calls never wait on it. It
  adds a few seconds to each post. With no turn you typed in the session, such as one only other sessions direct,
  there's nothing private to carry, so the post goes on without it. The word check still runs.
- **What counts as your turn:** only what you typed, a slash command included. A skill's text, a hook's output, a
  tool's result, a subagent's prompt and a message from another session are recorded in the conversation too, but
  aren't yours, so the model check neither reads them nor counts them as a turn.
- **What it sends:** your typed turns, newest first, up to 60,000 characters, and the post's text apart from file
  contents. It runs `claude -p` with no tools, so they go only to the model provider your session already uses, and
  each check counts toward your usage limit or API billing.
- **What it judges:** only what's posted: a title, a body, a body file's contents, a comment, a message. Never what
  stays on your machine: a body file's path, `--repo`, a `gh api` endpoint or other flags. The session's own work,
  its edits, tool calls and their results, isn't sent.
- **What it refuses:** a finding counts only when the words the model quotes are in the post, and the refusal quotes
  the post's own line that holds them, so the writer knows what to change. When the model flags a post without
  quoting it, it's asked once more; if it still quotes nothing from the post, the post goes on.
- **When it fails:** a timeout (90 seconds, both askings together), a crash, or an answer it can't read refuses the
  post, and the reason says why, and that there's nothing in the text to change. So does a conversation it can't
  read, such as a turn you typed whose text it can't find. A crash within a few seconds, such as an overloaded API,
  is tried once more first. Once your account reaches its usage limit, every post is refused until the limit resets
  or you turn the model check off.
- **What it misses:** a reason you gave earlier than the 60,000 characters, or before a compaction or `/clear`. A
  paraphrase the model doesn't spot, or flags without quoting words from the post. Text you pasted from elsewhere
  can try to steer it. A message from another session that quotes you: what you typed there is the sending
  session's to check, with its own guards.

To turn it off, or pick another model than `haiku`, change second-read's **Model check** or **Model check's model**
in `/config`, or in `/plugin` under second-read. The word check keeps running either way.

### What the plugin tells Claude

A deny reason goes into the session, so it never names one of your private terms. A term's finding gives its line
and rule, and the line itself with each term as `[private term]`, which says nothing of the term's length:
`"We keep [private term] true."`. A long line is cut around the term, with `…`. No finding on a line a term is on
gives its column, which would tell the term's length. A term anywhere else in the reason,
such as inside a path, a file name or the model check's answer, reads `[private term]` too. Claude can still find
the words and fix them.
The reason is all that's masked: the post itself is checked as it is, and never changed.

### A config folder of the plugin's own

A session that works on a repository where `second-read check` runs all day, such as second-read's own, can set
`SECOND_READ_CONFIG_DIR` to a folder with no terms, so its commands' output never shows yours. The plugin's hooks
run in that session and would read that folder too. Point them at your real config with the **Config folder**
option, `config_dir`, in `/config` or in `/plugin` under second-read:

```json
"pluginConfigs": {
  "second-read@second-read": { "options": { "config_dir": "~/.config/second-read" } }
}
```

That's the entry it writes to your user settings. Claude Code gives the option only to the plugin's hooks: commands
Claude runs never see it, and `second-read check` keeps reading `SECOND_READ_CONFIG_DIR`. It reads plugin options
only from your user settings, a `--settings` file and managed settings, so a repository can't set it. Set, it wins
over `SECOND_READ_CONFIG_DIR` for the hooks. Left empty, the hooks find your config as everything else does.

The folder has to hold a `config.toml`, and the path has to be absolute or start with `~`. If either is wrong,
every post is refused until it's fixed, since the hooks would otherwise go on without your terms. So is every MCP
call, since the folder is also where [the tools you list](#other-mcp-tools) are. Other calls that don't post aren't
affected.

The git hooks and the gh shim don't read the option: they run outside Claude Code, which gives it only to the
plugin. The plugin checks every commit and tag message and gh post a session makes, but what a push adds is the
`pre-push` hook's to check. Point the guards at your config with
[`SECOND_READ_GUARD_CONFIG_DIR`](#a-config-folder-of-the-guards-own), or in such a session they read the folder
with no terms.

The plugin never approves a call. A clean post goes on to Claude Code's usual permission check. Its deny holds in
`bypassPermissions` mode too: a session run with `--permission-mode bypassPermissions` on Claude Code 2.1.302 had
its leaking post refused.

### When the hook can't run

If the hook itself fails or times out, the call is denied. A hook that can't run at all, because `node` isn't on
`PATH` or is older than 22.18, denies every Bash call and every MCP call, not only posts. To get out of that:

1. Turn the plugin off, from a terminal:

   ```sh
   claude plugin disable second-read@second-read
   ```

2. Install Node 22.18 or newer.

3. Turn the plugin back on:

   ```sh
   claude plugin enable second-read@second-read
   ```

If `claude` isn't on the hook's `PATH`, or can't reach the model, the model check refuses every post and every call of a
listed MCP tool, but no other call. Turn the model check off in `/config` until it can.

Before Claude Code 2.1.295, the hook's `onFailure` setting is ignored, so a hook that crashes or times out lets the
call through.

A setup script can tell whether the plugin is in place with `claude plugin list --json`, which lists it as
`"id": "second-read@second-read"` with `"enabled": true`.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](./CONTRIBUTING.md) says how to run the tests, how an issue
or PR is handled, and how to report a security problem privately.

## License

[MIT](./LICENSE)
