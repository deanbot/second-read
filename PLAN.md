# second-read: plan

## 1. The problem

An agent working for one person posts far more prose than that person can read: every commit message, issue, PR
body and comment. The agent has also heard everything the person said while working, so a post can carry their
private conversation along with the work: a reason, a frustration, a decision about money. A rule in the agent's
instructions ("never post paths on my machine") holds most of the time. When it doesn't, the slip is public at
once, and it's hard to take back:

- an edited issue or comment keeps its old revisions, and each one has to be deleted by hand;
- a commit stays public until the history is rewritten and force-pushed.

So the check has to run **before** a post goes out, and it can't rely on the person reading every line.

## 2. Principles

- **Refuse, don't rewrite.** A post with a finding is stopped, with what was found and where. Nothing is silently
  changed, so what goes out is always what the author or agent wrote.
- **Private words stay private.** The list of private words lives on the user's machine, outside every repository.
  A repository may check in only an allowlist of words that are fine to post there.
- **Local only.** The check reads text on stdin and answers. The check, the git hooks and the `gh` shim send
  nothing anywhere. Only the sweep reads from GitHub, through the user's own `gh`. Only the Claude Code adapter's model
  check sends text: the post and the user's turns, to the model provider the session already uses. The user can
  turn it off.
- **Tool-neutral core, thin adapters.** One command does the checking. git, `gh` and each agent tool call it.
- **A safety net, not a boundary.** It catches slips by agents and people acting in good faith. It is not meant to
  stop someone set on getting text past it.

## 3. The core: `second-read check`

- Reads text on stdin. `--kind commit|issue|pr|comment|review` is recorded in the report, and lets a rule apply to one
  kind only.
- **Exit codes:** `0` clean, `1` findings, `2` the check itself failed. A guard treats `2` as a refusal, so a broken
  check never waves a post through.
- **The report** names each finding's category, the line, and the matched text. It is printed locally only. The
  Claude Code plugin's report goes into the agent's session, so it never names a private term (section 5).
- **Checks:**
  - paths under the home folder, written with the real account name or as `~/` followed by something other than an
    allowed generic name;
  - temporary and scratch folders;
  - the account name, the machine name, and email addresses outside the allowlist. A machine name a system gives
    by default, or a word for the kind of computer, isn't flagged. Only the user's own file can allow any other
    name, since a repository that names it posts it. The user's own addresses, git's `user.email` unless it's a
    noreply address, are checked whatever a repository allows, even in exempt files; only the user's own file can
    allow one, by naming it exactly;
  - a hardware detail of the author's machine: its core count, model year, OS version or free disk space. It's found
    by its wording, never by values read from the OS, since those would refuse a requirement that happens to match
    and give each machine its own answer. A core count or model year counts on any single computer the text names; an
    OS version or free space only in a sentence that names the author's own machine. A requirement and a hosted
    computer (a CI runner, a virtual machine, a container, a server) pass, and so do a chip and memory. Only the
    user's own file can switch it off (`allow_machine_details`);
  - money and accounts: words for plans, billing, payments, subscriptions, spending and usage limits, and amounts
    of money. These are the most likely to give false alarms in some repositories, so a repository's allowlist
    can switch off single words;
  - every term on the user's list, matched case-insensitively at word boundaries, after Unicode normalisation.
- **Configuration:**
  - the user's file in the platform's config folder (`~/.config/second-read/` where there is no other convention),
    or in the folder `SECOND_READ_CONFIG_DIR` names (the guards and the plugin can each be given another, sections 4
    and 5): private terms, allowed emails, allowed paths, allowed account and machine names, and whether machine
    details are let through. A repository's own settings can set that variable, and the ones that choose the
    platform's folder (`XDG_CONFIG_HOME`, `APPDATA`, `HOME`), since Claude Code's checked-in project settings can
    set any but a few named variables. So whichever variable chose it, the folder must be absolute, outside every
    git repository (walking up from the folder itself, not from where the check runs), and hold a `config.toml`: a
    missing one there would mean no terms, and a folder every machine has, such as `/var/empty`, would switch the
    term check off. A folder meant to have no terms holds a file without any, which `init` writes. The one exception
    is the account's own default folder, built from the home folder the OS account names rather than `HOME`, which
    no repository can choose: there a missing file means no terms yet, and a home folder that's a git repository is
    fine;
  - `[[term_exceptions]]` and `[[scoped_allow]]` blocks in the user's file let a private term, or emails and paths,
    through to named repositories only. `remotes` globs are matched against each remote's URL reduced to
    `host/owner/repo`, and have to write out some of the owner or repository. An entry applies only when every
    repository the text can reach matches: for a push, every fetch and push URL of its remote; for a commit message or
    `check`, those of every remote; for a post through the shim, the repository it names, or when it names none, every
    remote and saved default. The plugin sees a call before the shell does, so it applies one only to a call that's a
    single literal `gh` or `git` command, a `gh` one naming its repository and host, or to a listed GitHub tool. No
    remote, a local one, a URL that can't be read, or a post whose repository isn't clear means no exception. An
    exception covers all its term matches, and an excepted term is still masked in a report. An error in a block gives
    its number or line, never a name, term or glob written there;
  - `[[mcp_tools]]` blocks, in either file, list more MCP tools for the Claude Code plugin to check (section 5);
  - a repository's `.second-read.toml`: an allowlist and `mcp_tools` only, never private terms. Anyone with write
    access can change it, so an entry that switches a whole check off is an error, and `pre-push` refuses a change
    to it until the new version's blob id, or the id of the commit that deletes it, is given. Its `exempt_files`
    globs name files whose added lines `pre-push` checks for private terms only, such as the repository's tests; a
    glob that takes in nearly every file is an error. Messages, tags and posts are still checked in full;
  - `second-read init` writes the user's file with comments and no terms, and says how to add them.
- **Runtime:** TypeScript on Node 22, zero runtime dependencies, published as one npm package. It must start fast
  enough to run on every commit.

## 4. Guards anyone can use

- **git:** `commit-msg` checks the message. `pre-push` checks the messages and added lines of the commits being
  pushed, and the names the remote's branches and tags get; a deletion is never refused. It leaves out commits the
  remote's tracking refs have only when all the remote's URLs name one repository. A merge's added lines are
  the ones in none of its parents, as in a conflict resolution. `second-read hooks install` adds them to a
  repository, alongside any hooks already there. In a repository whose remotes all stay on the machine (none, or
  only plain paths and `file://` URLs, read through `git remote get-url` so `insteadOf` counts), `commit-msg` and
  the plugin's commit and tag message check skip, the plugin only where `pre-push` is second-read's; a push to a
  local URL is skipped too. Anything unreadable counts as leaving. `pre-push` checks every message a push sends out,
  so a skipped one is checked when it first leaves. `check_local_commits = true` in the user's own file turns the
  skip off.
- **`gh` shim:** a `gh` placed ahead of the real one on `PATH`. For `issue|pr create|edit|comment` and
  `pr review`, it checks `--title`, `--body`, `--body-file` and stdin bodies, then runs the real `gh` unchanged.
  It checks the `--comment` of `issue|pr close|reopen` and the merge commit message and `--author-email` of
  `pr merge` too, and for `release`, `gist`, `label` and `repo` `create|edit`, the title, notes, description, label
  name and gist files. An author email is checked as an address in a commit is, so the user's own is refused
  whatever a repository allows, unless it's a noreply address. The label of each asset `release create|upload`
  sends (`<file>#<label>`) is checked as text. A gist's files are checked in full, since a gist is a new post, not
  lines added to the repository's files.
  The names these give are checked as branch names are: a repository's on `create` and `rename`, a release's tag,
  each gist file's name (its basename, or `--filename` for stdin), and each release asset's file name, labeled or
  not, since it's in the asset's download URL. gh expands an asset without a label as a glob, so the shim matches
  it at least as widely as Go's `filepath.Glob` does, and the Claude Code hook refuses it unread, since the files
  may not be there until the command runs. An edit checks only the new name, so a leaked one can be renamed away.
  Grouped short flags are read as gh reads them, from each command's flags that take a value.
  Every other command passes straight through.

- **Their own config folder:** `SECOND_READ_GUARD_CONFIG_DIR` points the git hooks and the shim at a config folder
  that `check` and the plugin never read. It's for a session whose commands read a `SECOND_READ_CONFIG_DIR` with no
  terms: the guards run there too, and would otherwise check its pushes by patterns only. It's a variable, so the
  session's commands see it, but it names a folder, not the terms, which an empty `SECOND_READ_CONFIG_DIR` only keeps
  out of what second-read prints. A repository's settings can set it, so it has `SECOND_READ_CONFIG_DIR`'s rules
  (section 3), and a missing `config.toml` refuses even in the account's default folder. Set but blank refuses too:
  settings can set a variable but not unset it, so a repository's blank value would otherwise turn off the user's,
  and the user sets the pair in local settings, which sit above the project's shared ones. While it's set, a guard's
  output goes into the session, so it names no private term: a term's finding gives its line and rule, and its line
  with every term masked, and a term anywhere else, an error included, is masked, as in the plugin's deny reasons
  (section 5). Unset, a guard prints what it found, for the person at the terminal.

These catch every agent that posts through `git` and `gh`, and the user too.

## 5. Agent adapters

What the guards can't see: an agent that posts through its own GitHub tool, or text it shapes before calling `gh`.

- **Claude Code:** a plugin with a hook on tool calls. It runs the core on Bash commands that post, and on GitHub
  tool calls from MCP servers, and on the MCP tools the config lists. It adds a model-judged check, using what
  Claude Code's hooks offer at the time it is built. The check's main target is **private dialog**: what the user
  told the agent in conversation, quoted or paraphrased. That covers their reasons, feelings, frustrations,
  preferences, money and life outside the work. A post says what changed, not why the user personally decided it,
  unless that reason is about the work. The check also looks for other paraphrased details: a description of the
  user's machine, home, accounts or private projects.
  - **How it runs:** the plugin's command hook runs it only on a call whose posts the word check passes, so other
    calls never wait on a model. A prompt hook can't see the conversation, and an agent hook is experimental, with
    no documented behaviour on failure. The hook runs `claude -p` with no tools, MCP servers or hooks, from an
    empty folder, and asks for a verdict that fits a JSON schema.
  - **Listed MCP tools:** `[[mcp_tools]]` blocks add tools by a `server/tool` glob, whose only wildcard is `*`. A
    listed tool has every string checked, whatever its name, but for the user's `skip_keys`. Nothing says surely where
    it posts, so it gets only the user's own allowlists: no scoped exception, no repository's allowlist and no exempt
    file. A repository's blocks can only add tools, so `skip_keys` there is an error. The hook's matcher takes in every
    MCP tool, since one made from the user's file couldn't follow the repository a session works in, and an unlisted
    tool returns at once. The cost is a hook start per MCP call, and that a hook that can't run, or a config that can't
    say whether a tool is listed, denies every MCP call. A mistake elsewhere in a file that can still be read doesn't.
  - **What it reads:** the text turns the user typed, from the session's transcript, newest first up to 60,000
    characters, and each text the call posts apart from file contents, which are code. Both are given as JSON, as
    data. Each text is labelled with where it goes and nothing that stays on the machine: no body file's path,
    `--repo`, `gh api` endpoint or other flag. The session's own work (its edits, tool calls and their results) isn't
    given. A user-role entry marked as something else isn't a typed turn: a skill's text or a hook's output
    (`isMeta`, `turnCompanion`, `sourceToolUseID`), a tool's result, a subagent's prompt, and a message from another
    session (`origin.kind` or `turnOrigin` of `peer`). An entry also marked as typed (`human`, or a `promptSource`
    of `typed`) counts despite a skill's or another session's marker. Any other user entry counts as typed, so a
    marker the format renames leaves the check stricter, not off.
  - **No typed turn:** a session that only other sessions direct has nothing private to carry, so its posts go on
    without the model. The word check still runs. A message from another session that quotes the user is the
    sending session's to check.
  - **A finding the writer can fix:** a finding counts only when the words the model quotes as the post's are in a
    post text, matched without case, spacing or punctuation. The refusal quotes the post's own lines that hold them,
    with the user's words they carry. A verdict that flags the post without such a quote is asked once more, told
    to copy the post's words exactly; if the second answer has none either, the post goes on, since the writer
    would have nothing to change. Both askings share the 90 seconds.
  - **Fails closed:** a verdict with a finding refuses the post. So does a timeout (90 seconds), a crash, output that
    doesn't fit the schema, a missing transcript, or one where no line reads as an entry, since its format isn't
    documented. With no typed turn read, so does a typed entry whose text the check can't read, and a transcript with
    no user entry at all. With no typed turn, a call whose own turn (the hook input's `prompt_id`) has no user entry
    in the transcript yet is refused too, since that turn may be typed. Each of these says the check couldn't run
    and that there's nothing in the text to change. A quick crash is tried once more, since it's more likely the API
    than the post.
  - **Options:** `model_check` turns it off, and `model` picks the model, `haiku` by default. `config_dir` points
    the hooks at a config folder of their own, for a session whose commands read a `SECOND_READ_CONFIG_DIR` with
    no terms, so their output never shows the user's. Claude Code gives plugin options only to the plugin's hooks, and
    reads them only from user, `--settings` and managed settings, so neither the session's commands nor a
    repository can see or set it. A folder without a `config.toml`, or a path that isn't absolute, refuses every
    post.
  - **What it tells Claude:** a deny reason never names a private term, but names the fix. A term's finding gives its
    line and rule, and its line with every term masked as `[private term]`, which keeps the term's length out too; a
    long line is cut around the term. No finding on a line a term is on gives its column, which would be counted past
    the term's letters. A term anywhere else in the reason, in a path, a file name, a quoted
    command or the model check's answer, is masked. A reason that can't be masked, since the terms can't be read, is
    replaced by why they couldn't.
  - **Its limits:** once the account reaches its usage limit, every post is refused until the limit resets or
    the check is turned off. A reason given before the cap, or before a compaction or `/clear`, isn't seen. The
    transcript is written asynchronously, so the newest turn, the likeliest to lead to a post, may be missing. It was
    there in each headless run tried on Claude Code 2.1.302: a new session, a resumed one, and a call from a subagent,
    whose hook is given the main session's transcript. Interactive sessions weren't tried. The hook input's
    `prompt_id` matched the newest turn's `promptId` in the transcript, so a missing turn can be detected. The check
    does so only when the transcript has no typed turn, where a missing one would otherwise mean no model check;
    with earlier typed turns, the newest may still be missing. A Claude Code that sends no `prompt_id` gets no such
    check. A format change that marked typed turns as one of the kinds skipped above would turn the model check off
    without a word. A paraphrase the model misses goes out, and so does one it flags without quoting the post's
    words, even when asked again. Text the user pasted from elsewhere can try to steer it,
    which fits a safety net, not a boundary.
- **Others** (Gemini CLI, Codex, Kiro, …): one adapter each, written from that tool's current hook or extension docs
  when someone uses it. Where a tool has no hook, the git and `gh` guards still apply.

## 6. The sweep: `second-read sweep <owner/repo>`

- Reads a repository's issues, PRs, comments, reviews and commit messages through `gh`, and runs the core on each.
- **Edit histories too.** An edit's diff shows only what changed, so the sweep rebuilds each revision's full text
  before checking it. A detail that never changed is still inside every revision.
- Reports each finding with a link. For revisions, it says to delete every older revision, not just the ones that
  show the detail.
- Fixes nothing itself.

## 7. Milestones

- **M1 Core and guards:** `check`, the config files, `init`, the git hooks, the `gh` shim.
- **M2 Claude Code adapter:** the plugin, MCP GitHub tools, the paraphrase check.
- **M3 Sweep.**
- **Later:** an adapter for each other agent tool, when it's needed.

## 8. Out of scope

- Secrets and keys: use a secrets scanner beside it.
- Rewriting or redacting text.
- Checking code for private data. Added lines are checked for the same words and paths, but data files and fixtures
  are the repository's own business, exempted through `.second-read.toml`. A private term is found in them anyway.
