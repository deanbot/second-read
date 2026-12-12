// A bash command line, split into words the way bash would split it, far enough to find what a command posts. Text
// the shell fills in only when it runs, such as $BODY or $(date), is kept as its source between UNKNOWN and
// UNKNOWN_END, so a check can refuse what it can't read.

export const UNKNOWN = "\u{E000}";
export const UNKNOWN_END = "\u{E001}";

export type Stdin = { text: string } | { file: string };

// A file a command's output goes to, by redirection.
export interface Write {
  file: string;
  append: boolean;
}

export interface SimpleCommand {
  words: string[];
  // A heredoc, a here-string, a file, or the output of the command before it in a pipe.
  stdin?: Stdin;
  writes?: Write[];
  // Whether a word has an unquoted *, ?, [ or {, which a glob or brace expansion may turn into several words.
  expands?: true;
  // For each word, whether the shell reads it as a glob or a brace expansion (see pattern), when any word is one.
  patterns?: Pattern[];
  // Whether it's in a pipe or before a &, itself or with a compound command around it, where a cd may not move the
  // folder of what follows.
  apart?: true;
  // The innermost compound command around it that keeps a folder of its own (see Block).
  block?: Block | undefined;
  // On a last command with no words: shell syntax the parser doesn't read, as written, such as a reserved word where
  // it reads none or a case statement it can't read to its end. Which commands run there isn't known.
  unread?: string;
}

// A compound command: a group, a subshell, a substitution, a loop, an if, a case statement or one of its items, or a
// function's body.
export interface Block {
  parent?: Block | undefined;
  // Whether a cd in it is read as holding only to its end: in all but an if and a loop.
  scoped: boolean;
  // A subshell or a substitution, where a cd never moves the folder of what follows it.
  isolated?: boolean;
  // A function's body, which runs when it's called, with the folder and the input it has then.
  body?: boolean;
  // Whether it's in a pipe or before a &.
  apart?: boolean;
  // Whether it takes input from a pipe or a redirection, which its commands share in a way that isn't known.
  input?: boolean;
}

// Whether a block, or one around it, is or has what `test` asks.
export function around(block: Block | undefined, test: (block: Block) => boolean | undefined): boolean {
  for (let b = block; b !== undefined; b = b.parent) if (test(b)) return true;
  return false;
}

// A word with a brace expansion is "brace", whatever else it has; one with only a glob is "glob".
// "split" is a word with an unquoted part the shell fills in, which bash splits at its blanks.
export type Pattern = false | "glob" | "brace" | "split";

// Whether the shell turns a word into the names it matches or the words it lists.
export function isGlob(pattern: Pattern | undefined): boolean {
  return pattern === "glob" || pattern === "brace";
}

// Commands in the order they'd run, with subshells, lists and pipes flattened, and the commands inside $(…) and
// backticks ahead of the one they're in. A keyword such as `if` or `do` in front of a command is dropped. The commands
// of a case statement's items and of a function's body are read where they're written, as commands of their own.
// `defined` holds the names the text around it defines, and gets those this text does (see definedNames).
export function parseShell(source: string, defined = new Set<string>()): SimpleCommand[] {
  let names = new Set([...defined, ...definedNames(source)]);
  let parser = new Parser(source, names);
  let drafts = parser.list("end");
  // A heredoc's body is text, unless the shell itself runs it: what defines a name there is read with that script.
  const bodies = parser.bodies;
  if (bodies.length > 0 && !drafts.some((d) => runsText(d.words))) {
    let rest = "";
    let at = 0;
    for (const [start, end] of bodies) {
      rest += source.slice(at, start) + "\n";
      at = end;
    }
    names = new Set([...defined, ...definedNames(rest + source.slice(at))]);
    parser = new Parser(source, names);
    drafts = parser.list("end");
  }
  for (const name of names) defined.add(name);
  const commands = drafts.map((draft): SimpleCommand => {
    const { words, stdin, writes, expands, patterns, block } = draft;
    let scope = block;
    while (scope !== undefined && !scope.scoped) scope = scope.parent;
    const shared = around(block, (b) => b.input || b.body);
    const input = stdin ?? (shared ? { text: unknown("the input of the commands around it") } : undefined);
    return {
      words,
      ...(input ? { stdin: input } : {}),
      ...(writes ? { writes } : {}),
      ...(expands ? { expands } : {}),
      ...(patterns.some(Boolean) ? { patterns } : {}),
      ...(draft.apart || around(block, (b) => b.apart) ? { apart: true } : {}),
      ...(scope ? { block: scope } : {}),
    };
  });
  const [unread] = parser.unread;
  return unread === undefined ? commands : [...commands, { words: [], unread }];
}

// Whether a word is a glob or a brace expansion, from `bare`: the word with each character the shell takes as written
// (quoted, escaped, or filled in) replaced by NUL. An unquoted * or ? always counts; an unquoted [ when a ] follows it
// in the word; an unquoted { followed by an unquoted , or .. and then an unquoted }, nested pairs and all. So [, [[
// and a lone { are left alone.
function pattern(text: string, bare: string): Pattern {
  let glob = /[*?]/.test(bare);
  // With no , or .. after one {, none follows a later one either.
  let separated = true;
  for (let p = 0; p < bare.length; p++) {
    if (bare[p] === "[" && text.indexOf("]", p + 1) > 0) glob = true;
    if (separated && bare[p] === "{") {
      const separator = /,|\.\./.exec(bare.slice(p + 1));
      separated = separator !== null;
      if (separator && bare.indexOf("}", p + 1 + separator.index + separator[0].length) > 0) return "brace";
    }
  }
  return glob ? "glob" : false;
}

// NAME=( or NAME+=( as the start of a word: an array assignment, whose words aren't a command.
const ARRAY = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;
// The commands that take an array assignment as an argument.
const DECLARES = new Set(["declare", "typeset", "local", "export", "readonly"]);

// Whether a group in a glob, given as its inside in `bare` form (see pattern), can be zsh glob qualifiers that name a
// command: e with a string, or + with a name. A group with an unquoted | or ( isn't qualifiers, unless it has e: or +, or starts
// with the #q that marks them.
function namesCommand(inside: string): boolean {
  const marked = inside.startsWith("#q");
  return /^\+|e:|\+[^\d|(+]/.test(inside) || ((marked || !/[|(]/.test(inside)) && /e[^]/.test(inside));
}

// The names a script may define as a function or an alias, wherever they are in it, quoted text included: one of them
// may not be the command it's known as.
function definedNames(source: string): string[] {
  const plain = source.replace(/['"\\]/g, "");
  const functions = plain.matchAll(
    /([^\s;&|(){}<>=`$]{1,100})\s{0,20}\(\s{0,20}\)|\bfunction\s{1,20}([^\s(){};]{1,100})/g,
  );
  const aliases = /\balias\b/.test(plain) ? plain.matchAll(/([^\s=]{1,100})=/g) : [];
  return [...functions, ...aliases].map((m) => (m[1] ?? m[2])!);
}

// Words that may come before . as a command: zsh's and bash's modifiers.
const MODIFIERS = new Set(["builtin", "command", "noglob", "nocorrect", "time"]);

// Whether a command may run text in the shell itself, where a name it defines holds for the rest of the script: eval,
// source or . with any words around it, or an alias, which may stand for one.
function runsText(words: string[]): boolean {
  if (words.some((w) => ["eval", "source", "alias"].includes(equalsName(w) ?? w))) return true;
  const dot = words.indexOf(".");
  return dot >= 0 && words.slice(0, dot).every((w) => MODIFIERS.has(w) || /^-|^\w+\+?=/.test(w));
}

// The text a command prints, when it's one that only prints what it's given: cat or tee of its stdin, echo, or
// printf with a plain format.
export function output(command: SimpleCommand, defined: Set<string>): string | undefined {
  // A glob prints the files it finds, and a brace expansion the words it becomes.
  if (command.patterns?.some(isGlob)) return undefined;
  const [written, ...args] = command.words;
  const name = written === undefined ? undefined : (equalsName(written) ?? written);
  if (name !== undefined && defined.has(name)) return undefined;
  if ((name === "cat" && args.every((a) => a === "-")) || name === "tee") {
    return command.stdin && "text" in command.stdin ? command.stdin.text : undefined;
  }
  if (name === "echo") {
    let newline = true;
    let escapes: boolean | undefined;
    while (args.length > 0 && /^-[neE]+$/.test(args[0]!)) {
      const flags = args.shift()!;
      if (flags.includes("n")) newline = false;
      if (flags.includes("e")) escapes = true;
      if (flags.includes("E")) escapes = false;
    }
    const text = args.join(" ");
    // A plain echo reads backslashes in zsh, and in bash with xpg_echo, but not in bash by default, so what it prints
    // isn't known.
    if (escapes === undefined && text.includes("\\")) return undefined;
    // zsh's echo drops a lone "-" before its text, and bash's prints it.
    if (args[0] === "-") return undefined;
    return (escapes ? unescape(text) : text) + (newline ? "\n" : "");
  }
  if (name === "printf") {
    const [format, ...rest] = args;
    if (format === undefined) return undefined;
    if (rest.length === 0 && !format.includes("%")) return unescape(format);
    if (rest.length === 1 && (format === "%s" || format === "%s\\n")) return rest[0] + (format === "%s" ? "" : "\n");
  }
  return undefined;
}

export function unknown(source: string): string {
  return UNKNOWN + source + UNKNOWN_END;
}

// zsh replaces a word that starts with an unquoted =, as in =git, with the full path of the command it names, so the
// parser reads the word as text the shell fills in. As a command's name it's that command: the name without its =.
export function equalsName(word: string): string | undefined {
  return /^\u{E000}=([^()\u{E000}\u{E001}]+)\u{E001}$/u.exec(word)?.[1];
}

const META = new Set([" ", "\t", "\n", ";", "&", "|", "<", ">", "(", ")"]);
// bash's time keyword isn't among them: it takes an option, -p, so it's read as the time wrapper.
export const LEADING_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const CLOSING_KEYWORDS = new Set(["fi", "done", "esac", "}"]);
// Reserved words of bash or zsh that start a form the parser doesn't read, as a command's first word.
const UNREAD_KEYWORDS = new Set(["coproc", "repeat", "foreach", "always", "function"]);
const REDIRECT = /^(\d*)(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>|&>>|&>)/;
// What a list reads to: the end of the text, the ) that closes a $( or (, or the end of a case item's commands, at
// ;;, ;&, ;;& or ;| or before the esac (or, in zsh's case x { … }, the }) that closes the statement.
type ListEnd = "end" | ")" | "case" | "brace case";

interface Draft {
  words: string[];
  stdin?: Stdin;
  writes?: Write[];
  expands?: true;
  // Beside words, whether each is a glob or a brace expansion.
  patterns: Pattern[];
  // The command whose output it reads, or "compound" for a compound command's, which isn't known.
  pipedFrom?: Draft | "compound" | undefined;
  // Whether it's in a pipe or before a &.
  apart?: true;
  block?: Block | undefined;
  // The compound command that ended where this command would start, as in { … } > file.
  ended?: Block | undefined;
  // For zsh's function body with no braces, as in f() command, the block that's only this command.
  body?: Block;
  // The end of a [[ … ]] test or of for ((…)), as written: no word may follow it.
  closed?: string;
}

// Text the parser doesn't read, as shown in a refusal: its first line, cut short.
function brief(text: string): string {
  const line = text.trim().split("\n")[0]!;
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

// How many words come before a command's own: keywords, and bash's time with its -p and --.
function prefix(words: string[]): number {
  let k = 0;
  for (;;) {
    const word = words[k] ?? "";
    if (LEADING_KEYWORDS.has(word) || CLOSING_KEYWORDS.has(word)) k++;
    else if (word === "time") {
      k++;
      if (words[k] === "-p") k++;
      if (words[k] === "--") k++;
    } else return k;
  }
}

// Whether a command, its own words starting at `k`, starts a form the parser doesn't read: a reserved word it doesn't
// know, a word after a closing keyword, or a for or select line other than NAME, NAME in WORDS or ((…)).
function unreadForm(words: string[], k: number): boolean {
  const first = words[k]!;
  if (CLOSING_KEYWORDS.has(words[k - 1] ?? "") || UNREAD_KEYWORDS.has(first)) return true;
  return (first === "for" || first === "select") && words.length > k + 2 && words[k + 2] !== "in";
}

// Whether the word at `i` closes a case statement: esac, or the } of zsh's case x { … }.
function closesCase(s: string, i: number, brace: boolean): boolean {
  return (brace ? /^\}(?=[\s;&|()<>]|$)/ : /^esac(?=[\s;&|()<>]|$)/).test(s.slice(i, i + 5));
}

// A word that assigns, as it starts a command.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

// The keywords that open a compound command, and the one that closes each. case is read on its own.
const CLOSERS = new Map([
  ["{", "}"], ["if", "fi"], ["while", "done"], ["until", "done"], ["for", "done"], ["select", "done"],
]);

// Two characters that mean something else together than apart.
const JOINED = /^(?:&[&>]|\|[|&]|;[;&|]|\(\(|<[<>(&-]|>[>(&|]|=\(|[0-9}][<>])$/;

interface Heredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
  // The command's input, which the body fills when the heredoc is on standard input. A later redirection of the
  // command's input replaces it, as it does in the shell.
  slot?: { text: string };
}

class Parser {
  private i = 0;
  private pending: Heredoc[] = [];
  // The commands of substitutions read since the last command ended, which run ahead of the next.
  private substituted: Draft[] = [];
  private readonly s: string;
  // The compound command being read.
  private block: Block | undefined;
  // Syntax the parser doesn't read, as written, shared with the parsers of the text inside this one.
  unread: string[] = [];
  // Where each heredoc's body that's only text is, when no part of it is a command the shell fills it in with.
  bodies: [start: number, end: number][] = [];

  // The names defined in the text or around it.
  private readonly defined: Set<string>;

  constructor(source: string, defined: Set<string>) {
    this.s = source;
    this.defined = defined;
  }

  // A parser for text inside this one, such as a backtick's command.
  private child(source: string): Parser {
    const child = new Parser(source, this.defined);
    child.block = this.block;
    child.unread = this.unread;
    return child;
  }

  // The text a command gives the pipe or the substitution it's in, which isn't known when a file gets its output.
  private prints(command: Draft): string | undefined {
    return command.writes ? undefined : output(command, this.defined);
  }

  // Commands up to where `end` says.
  list(end: ListEnd): Draft[] {
    const s = this.s;
    const out: Draft[] = [];
    let current: Draft = { words: [], patterns: [] };
    const outer = this.block;
    // The compound commands open in this list, with the keyword that closes each.
    let open: { close: string; block: Block }[] = [];
    // Whether a function's header was read, and its body comes next.
    let header = false;
    // Whether the last word read was an unquoted } after a command's words, which zsh reads as closing a group.
    let brace = false;

    // The block of a compound command that starts here, which takes the input of the pipe it's in.
    const start = (scoped: boolean, isolated = false): Block => {
      const input = current.pipedFrom !== undefined;
      const block: Block = { parent: this.block, scoped: scoped || header, body: header, input, isolated, apart: input };
      header = false;
      current.pipedFrom = undefined;
      return block;
    };
    const close = (keyword: string): boolean => {
      const k = open.findLastIndex((b) => b.close === keyword);
      if (k < 0) return false;
      const { block } = open[k]!;
      open = open.slice(0, k);
      this.block = block.parent;
      current.ended = block;
      return true;
    };
    const inside = <T>(block: Block, read: () => T): T => {
      this.block = block;
      const result = read();
      this.block = block.parent;
      current.ended = block;
      return result;
    };
    const push = (text: string, pattern: Pattern) => {
      if (current.closed !== undefined) this.unread.push(brief(`${current.closed} ${text}`));
      current.words.push(text);
      current.patterns.push(pattern);
      brace = false;
    };
    // Ends the command, and gives the compound command it ended with, if any.
    const finish = (): Block | undefined => {
      out.push(...this.substituted.splice(0));
      const { words, patterns } = current;
      current.block = current.body ?? this.block;
      // The files a group closed by a } among a command's words writes, which are the group's and not the command's.
      let writes: Write[] | undefined;
      if (brace) {
        if (close("}")) {
          writes = current.writes;
          delete current.writes;
        }
        brace = false;
      }
      if (current.ended && current.stdin) {
        current.ended.input = true;
        // After a } among a command's words, whether the input is the command's or the group's isn't known.
        if (words.length > prefix(words)) delete current.stdin;
      }
      const k = prefix(words);
      if (words[k] === "function" && words.length === k + 2) {
        // A function's header on a line of its own: its body follows.
        header = true;
        words.length = k;
      }
      if (words.length === k) {
        words.length = patterns.length = 0;
      } else {
        const from = CLOSING_KEYWORDS.has(words[k - 1] ?? "") ? k - 1 : k;
        if (unreadForm(words, k)) this.unread.push(brief(words.slice(from, from + 3).join(" ")));
        // The time wrapper is read with the command's own words.
        const time = words.indexOf("time");
        const drop = time >= 0 && time < k ? time : k;
        words.splice(0, drop);
        patterns.splice(0, drop);
      }
      if (words.length > 0 || current.stdin || (current.ended && current.writes)) out.push(current);
      if (writes) out.push({ words: [], patterns: [], writes, block: this.block });
      const ended = current.body ?? current.ended;
      current = { words: [], patterns: [] };
      return ended;
    };

    const inCase = end === "case" || end === "brace case";
    while (this.i < s.length) {
      const c = s[this.i]!;
      const k = prefix(current.words);
      // Whether a command's first word comes next.
      const position = k === current.words.length;
      // A case item's commands end before the esac, or zsh's }, that closes the statement.
      if (inCase && position && closesCase(s, this.i, end === "brace case")) {
        // The } of a group open in the item closes that group.
        if (!open.some((b) => b.close === "}")) break;
      }
      if (c === " " || c === "\t") {
        this.i++;
      } else if (c === "\\" && s[this.i + 1] === "\n") {
        this.continued();
      } else if (c === "\n") {
        this.i++;
        // A line that ends in a | goes on.
        if (current.words.length > 0 || current.pipedFrom === undefined) finish();
        this.heredocs();
      } else if (c === "#") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === ")") {
        if (end !== "end") break;
        this.i++;
      } else if (c === "(") {
        const own = current.words.slice(k);
        const loop = own.length === 1 && own[0] === "for";
        if (s.startsWith("((", this.i) && (position || loop)) {
          this.arithmetic(loop);
          if (loop) current.closed = "for ((…))";
        } else if (position && !this.definition()) {
          const at = this.i++;
          out.push(...inside(start(true, true), () => this.list(")")));
          this.closes(at, ")");
        } else if (this.definition() && (own.length <= 1 || (own.length === 2 && own[0] === "function"))) {
          // A function's header, NAME (), function NAME () or zsh's (): its body, which follows, is read as commands.
          current.words.length = current.patterns.length = k;
          header = true;
          this.i = s.indexOf(")", this.i) + 1;
        } else {
          // After a word, a ( starts a form the parser doesn't read, such as zsh's for NAME (WORDS).
          this.unread.push(brief(`${own.join(" ")} (`));
          this.i++;
        }
      } else if ((c === "<" || c === ">" || c === "=") && s[this.i + 1] === "(") {
        // zsh's =(…) is a process substitution too, one that gives a file in place of a pipe.
        push(this.processSubstitution(), false);
      } else if (REDIRECT.test(s.slice(this.i, this.i + 8))) {
        this.redirect(current);
      } else if (c === ";" || c === "&" || c === "|") {
        const op = /^(;;&|;;|;&|;\||&&|\|\||\|&|[;&|])/.exec(s.slice(this.i, this.i + 3))![0];
        this.i += op.length;
        const command = current;
        const ended = finish();
        if (op === "|" || op === "|&" || op === "&") (ended ?? command).apart = true;
        if (inCase && [";;&", ";;", ";&", ";|"].includes(op)) break;
        if (op === "|" || op === "|&") current.pipedFrom = ended ? "compound" : out[out.length - 1];
      } else {
        const at = this.i;
        const own = current.words.slice(k);
        const first = own.find((w) => !ASSIGNMENT.test(w));
        const word = this.word({ array: first === undefined || DECLARES.has(first) });
        const bare = word.quoted ? undefined : word.text;
        // {name} written against a redirection has the shell open a new descriptor and name it, as in {fd}<<<'…'.
        if (bare !== undefined && /^\{[A-Za-z_]\w*\}$/.test(bare) && /^(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.test(s.slice(this.i, this.i + 3))) {
          this.redirect(current, true);
          continue;
        }
        if (bare === "{" && own[0] === "function" && own.length <= 2) {
          // function NAME { or zsh's function {: the header goes, and the { opens the body.
          current.words.length = current.patterns.length = k;
          header = true;
        } else if (!position) {
          if (brace && (bare === "always" || bare === "else" || bare === "elif")) this.unread.push(`} ${bare}`);
          push(word.text, word.pattern);
          brace = bare === "}";
          if (word.expands) current.expands = true;
          continue;
        }
        if (bare === "case") {
          out.push(...inside(start(false), () => this.caseStatement(at)));
          continue;
        }
        const closer = CLOSERS.get(bare ?? "");
        if (closer !== undefined) {
          const block = start(closer === "}");
          open.push({ close: closer, block });
          this.block = block;
        } else if (bare !== undefined && CLOSING_KEYWORDS.has(bare)) {
          close(bare);
        } else if (bare === undefined || !LEADING_KEYWORDS.has(bare)) {
          // A command of its own, which is no longer where a compound command ended.
          current.ended = undefined;
          if (header) current.body = start(true);
        }
        push(word.text, word.pattern);
        if (bare === "[[") this.test(at, push, () => (current.closed = "]]"));
        // A lone { opens a group.
        if (word.expands && bare !== "{") current.expands = true;
      }
    }
    finish();
    this.block = outer;
    for (const draft of out) {
      const from = draft.pipedFrom;
      if (from === undefined) continue;
      draft.apart = true;
      if (draft.stdin) continue;
      const known = from === "compound" ? undefined : this.prints(from);
      const source = from === "compound" ? "a compound command" : from.words.join(" ");
      draft.stdin = { text: known ?? unknown(`the output of ${source}`) };
    }
    return out;
  }

  // A [[ … ]] test, from past its [[ (which starts at `at`) to its unquoted ]], as words of one command: a ( ), |, &&,
  // ||, <, > or newline in it is the test's own.
  private test(at: number, push: (text: string, pattern: Pattern) => void, closed: () => void) {
    const s = this.s;
    for (;;) {
      this.blanks(true);
      const c = s[this.i];
      if (c === undefined || c === ";") {
        this.unread.push(brief(s.slice(at)));
        return;
      }
      if ((c === "<" || c === ">" || c === "=") && s[this.i + 1] === "(") {
        push(this.processSubstitution(), false);
      } else if (META.has(c)) {
        push(c, false);
        this.i++;
      } else {
        const word = this.word({ matches: true });
        push(word.text, word.pattern);
        if (!word.quoted && word.text === "]]") {
          closed();
          return;
        }
      }
    }
  }

  // Past a ((…)) or the ((…)) of $((…)), keeping the commands of the substitutions in it. Where the two parentheses
  // that close it aren't together, it's a subshell in a subshell, which isn't read; nor is one with a quote, unless
  // `quotes` allows it, or one with a '…' that has more than plain text in it.
  private arithmetic(quotes: boolean) {
    const s = this.s;
    const start = this.i;
    let depth = 0;
    this.i += 2;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === "$") this.dollar(true);
      else if (c === "`") this.backtick();
      else if (c === '"' && quotes) {
        this.i++;
        this.doubleQuoted(false);
      } else if (c === "'" || c === '"') {
        const plain = quotes ? /^'[^'"()$`]*'/.exec(s.slice(this.i)) : null;
        if (plain === null) break;
        this.i += plain[0].length;
      } else if (c === ")" && depth === 0) {
        if (s[this.i + 1] !== ")") break;
        this.i += 2;
        return;
      } else {
        if (c === "(") depth++;
        if (c === ")") depth--;
        this.i += c === "\\" ? 2 : 1;
      }
    }
    this.i = start;
    this.skipParens();
    this.unread.push(brief(s.slice(start, this.i)));
  }

  // Past a ${…}, from its $, keeping the commands of the substitutions in it. Inside "…" or a heredoc (`quoted`), a '
  // is plain text and <(…) is no substitution.
  private expansion(quoted: boolean) {
    const s = this.s;
    const start = this.i;
    this.i += 2;
    // bash 5.3's ${ command; } and ${| command; }, and zsh's (e) flag, which expands the value as the shell's own text.
    if (/^(?:[\s|]|\([^)]*e)/.test(s.slice(this.i))) this.unread.push(brief(s.slice(start)));
    // Whether it removes or replaces a pattern, whose '…' quotes inside "…" too.
    const removes = /^(\w*|[@*#?$!-])(\[[^\]]*\])?[#%/]/.test(s.slice(this.i));
    // The plain { in it, which zsh pairs with a } and bash doesn't.
    let braces = 0;
    // The end of the last '…' read as plain text, whose closing ' opens no other.
    let plain = 0;
    while (this.i < s.length && s[this.i] !== "}") {
      const c = s[this.i]!;
      if (c === "\\") this.i += 2;
      else if (c === "$" && s[this.i + 1] === "'" && !quoted) this.ansiC();
      else if (c === "$") this.dollar(quoted);
      else if (c === "`") this.backtick();
      else if (c === '"') {
        this.i++;
        this.doubleQuoted(false);
      } else if (c === "'" && !quoted) {
        const end = s.indexOf("'", this.i + 1);
        this.i = end < 0 ? s.length : end + 1;
      } else if (c === "'" && removes && this.i >= plain) {
        const text = /^'[^']*'/.exec(s.slice(this.i))?.[0] ?? "";
        // With no " in it, it reads the same as plain text. With one, only where nothing else in it counts.
        if (text.includes('"') && /[}$`]/.test(text)) this.unread.push(brief(s.slice(start)));
        plain = this.i + text.length;
        this.i = text.includes('"') ? plain : this.i + 1;
      } else if (!quoted && "<>=".includes(c) && s[this.i + 1] === "(") {
        this.processSubstitution();
      } else {
        if (c === "{") braces++;
        this.i++;
      }
    }
    this.closes(start, "}");
    if (quoted || braces === 0) return;
    // Both shells read the same text only where the } that zsh pairs come right after the first.
    if (s.startsWith("}".repeat(braces), this.i)) this.i += braces;
    else this.unread.push(brief(s.slice(start)));
  }

  // Whether the text from a ( is (), with blanks between, as a function's header has it.
  private definition(): boolean {
    return /^\([ \t]*\)/.test(this.s.slice(this.i, this.i + 64));
  }

  // Past the line continuations here, outside quotes. The shell reads the text around them as joined, so where that makes
  // one operator of two characters, or a redirection of a number before it, it's syntax the parser doesn't read.
  private continued() {
    const s = this.s;
    const start = this.i;
    while (s[this.i] === "\\" && s[this.i + 1] === "\n") this.i += 2;
    if (JOINED.test((s[start - 1] ?? "") + (s[this.i] ?? ""))) {
      this.unread.push(`${s[start - 1]}\\ at the end of a line, before ${s[this.i]}`);
    }
  }

  // Blanks, and when `lines`, newlines (with the heredocs they end) and comments too.
  private blanks(lines: boolean) {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === " " || c === "\t") this.i++;
      else if (c === "\\" && s[this.i + 1] === "\n") this.continued();
      else if (lines && c === "\n") {
        this.i++;
        this.heredocs();
      } else if (lines && c === "#") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else break;
    }
  }

  // A case statement, from past its word `case` (which starts at `at`): the commands of its items, each read where
  // it's written, with the patterns dropped and any substitution in them or the subject kept. One it can't read to
  // its end, as with no `in`, a pattern with no ) or no esac, is marked unread.
  private caseStatement(at: number): Draft[] {
    const s = this.s;
    const out: Draft[] = [];
    const unread = () => {
      this.unread.push(brief(s.slice(at)));
      return out;
    };
    const statement = this.block;
    this.blanks(false);
    // The subject.
    this.word();
    this.blanks(true);
    const opener = this.word();
    // zsh also takes case WORD { … }.
    if (opener.quoted || (opener.text !== "in" && opener.text !== "{")) return unread();
    const brace = opener.text === "{";
    for (;;) {
      this.blanks(true);
      if (closesCase(s, this.i, brace)) {
        this.i += brace ? 1 : 4;
        return out;
      }
      if (s[this.i] === "(") {
        this.i++;
        this.blanks(false);
      }
      for (;;) {
        const pattern = this.word({ matches: true });
        this.blanks(false);
        if (pattern.text === "" && !pattern.quoted) return unread();
        if (s[this.i] === ")") break;
        if (s[this.i] !== "|") return unread();
        this.i++;
        this.blanks(false);
      }
      this.i++;
      // The item's commands. Where they stop at the end of the text, or at a ) the statement doesn't close, no
      // pattern follows, so the statement is marked unread.
      this.block = { parent: statement, scoped: true };
      out.push(...this.list(brace ? "brace case" : "case"));
      this.block = statement;
    }
  }

  // A redirection, with any file descriptor in front of it, as in 2>&1, or a {name} that has the shell open a new
  // one. A heredoc's body is read when its line ends.
  private redirect(current: Draft, named = false) {
    const m = REDIRECT.exec(this.s.slice(this.i, this.i + 8))!;
    const fd = named ? "new" : m[1]!;
    const op = m[2]!;
    this.i += m[0].length;
    this.blanks(false);
    const target = /^[<>=]\(/.test(this.s.slice(this.i, this.i + 2))
      ? { text: this.processSubstitution(), quoted: false, expands: false, pattern: false }
      : this.word();
    const input = fd === "" || fd === "0";
    if (op === "<<" || op === "<<-") {
      const slot = input ? { text: "" } : undefined;
      if (slot) current.stdin = slot;
      this.pending.push({ delimiter: target.text, quoted: target.quoted, stripTabs: op === "<<-", ...(slot ? { slot } : {}) });
    } else if (op === "<<<") {
      if (input) current.stdin = { text: target.text + "\n" };
    } else if (op === "<" && input) {
      current.stdin = { file: target.text };
    } else if ((input && (op === "<>" || op === "<&")) || (fd === "0" && op.startsWith(">"))) {
      // Standard input from another descriptor, or a file opened another way: what it reads isn't known.
      current.stdin = { text: unknown(`the input ${fd}${op}${target.text} gives`) };
    } else if ((op === ">" || op === ">|" || op === ">>") && (fd === "" || fd === "1")) {
      (current.writes ??= []).push({ file: target.text, append: op === ">>" });
    } else if (op === "&>" || op === "&>>") {
      (current.writes ??= []).push({ file: target.text, append: op === "&>>" });
    }
  }

  // The bodies of the heredocs the line just ended opened, in order.
  private heredocs() {
    const s = this.s;
    for (const heredoc of this.pending) {
      const lines: string[] = [];
      const start = this.i;
      // The start of a line that a backslash at its end joins to the next, unless the delimiter is quoted.
      let begun = "";
      let joined = false;
      while (this.i < s.length) {
        const end = s.indexOf("\n", this.i);
        const stop = end < 0 ? s.length : end;
        let line = s.slice(this.i, stop);
        this.i = stop + 1;
        // The tabs of a joined line stay. Where the line before it is empty, bash takes them off and zsh doesn't.
        if (heredoc.stripTabs && joined && begun === "" && line.startsWith("\t")) {
          this.unread.push("<<- with a \\ at the end of an empty line, before a tab");
        } else if (heredoc.stripTabs && !joined) line = line.replace(/^\t+/, "");
        if (begun + line === heredoc.delimiter) break;
        let text = line.length;
        while (line[text - 1] === "\\") text--;
        joined = !heredoc.quoted && (line.length - text) % 2 === 1;
        begun = joined ? begun + line.slice(0, -1) : "";
        lines.push(line + "\n");
      }
      const body = lines.join("");
      let text = body;
      if (heredoc.quoted || !/\$[({]|`/.test(body)) this.bodies.push([start, Math.min(this.i, s.length)]);
      if (!heredoc.quoted) {
        const expanded = this.child(body);
        text = expanded.doubleQuoted(true);
        this.substituted.push(...expanded.substituted);
      }
      if (heredoc.slot) heredoc.slot.text = text;
    }
    this.pending = [];
  }

  // A word. NAME=( starts an array only where `array` says an assignment can be, and a word that's only matched
  // against, in a test or as a case's pattern, isn't a glob of files (`matches`).
  private word({ array = false, matches = false } = {}): { text: string; quoted: boolean; expands: boolean; pattern: Pattern } {
    const s = this.s;
    const from = this.i;
    let text = "";
    // The text with each character the shell takes as written replaced by NUL, for pattern.
    let bare = "";
    const written = (part: string) => {
      text += part;
      bare += "\0".repeat(part.length);
    };
    let quoted = false;
    let expands = false;
    let splits = false;
    // Whether the word's first character, past empty quotes such as "", is an unquoted =.
    let equals = false;
    // Whether the word has parentheses straight after text, which zsh reads as a glob's group and bash's extglob as
    // a pattern, as in gi(t) or @(git).
    let grouped = false;
    // How many of its parentheses are open, and where the inside of the outermost starts in `bare`.
    let depth = 0;
    let inside = 0;
    const assigns = () => array && bare === text && ARRAY.test(text);
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (depth > 0 && (c === "<" || c === ">") && s[this.i + 1] === "(") {
        written(this.processSubstitution());
        continue;
      }
      // Not an array assignment's NAME=(, nor the () of a function's header. Inside, every character up to the ) that
      // matches is the word's, and quotes and substitutions are read as anywhere in a word.
      if (META.has(c) && (depth > 0 || (c === "(" && (text !== "" || quoted) && !assigns() && !this.definition()))) {
        if (c === "(" && depth++ === 0) inside = bare.length + 1;
        if (c === ")" && --depth === 0) {
          const group = bare.slice(inside);
          if ((!matches || group.startsWith("#q")) && namesCommand(group)) this.unread.push(brief(s.slice(from, this.i + 1)));
        }
        text += c;
        bare += c;
        this.i++;
        grouped = true;
        continue;
      }
      if (META.has(c)) break;
      if (c === "\\") {
        const next = s[this.i + 1];
        if (next === "\n") this.continued();
        else this.i += 2;
        if (next !== undefined && next !== "\n") written(next);
        quoted = true;
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        const stop = end < 0 ? s.length : end;
        written(s.slice(this.i + 1, stop));
        this.i = stop + 1;
        quoted = true;
      } else if (c === '"') {
        this.i++;
        written(this.doubleQuoted(false));
        quoted = true;
      } else if (c === "$" && s[this.i + 1] === "'") {
        written(this.ansiC());
        quoted = true;
      } else if (c === "$" && s[this.i + 1] === '"') {
        this.i++;
      } else if (c === "$") {
        // $((…)), $#, $? and $$ give a number.
        if (!s.startsWith("$((", this.i) && /^\$(?:[\w({@*!=~^-]|\\\n)/.test(s.slice(this.i, this.i + 3))) splits = true;
        written(this.dollar(false));
      } else if (c === "`") {
        splits = true;
        written(this.backtick());
      } else {
        if ("*?[{".includes(c)) expands = true;
        if (c === "=" && text === "") equals = true;
        text += c;
        bare += c;
        this.i++;
      }
    }
    if (depth > 0) this.unread.push(brief(s.slice(from)));
    if (s[this.i] === "(" && assigns()) {
      return { text: text + this.array(), quoted, expands, pattern: false };
    }
    const isPattern = pattern(text, bare) || (grouped ? "glob" : splits ? "split" : false);
    // See equalsName. A lone = is left as it is.
    if (equals && text.length > 1) text = unknown(text);
    return { text, quoted, expands, pattern: isPattern };
  }

  // An array assignment's (…), as written with its words joined, past the ) that closes it. Its words are read as
  // words, so the commands of a $(…) in them are kept, and a zsh glob qualifier's parentheses nest.
  private array(): string {
    const s = this.s;
    const items: string[] = [];
    let depth = 0;
    this.i++;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === " " || c === "\t" || c === "\n") {
        this.i++;
      } else if (c === ")" && depth === 0) {
        this.i++;
        break;
      } else if ((c === "<" || c === ">" || c === "=") && s[this.i + 1] === "(") {
        items.push(this.processSubstitution());
      } else if (c === "#") {
        // A comment, which isn't read when it has a character that would be more than text outside one.
        const comment = /^[^\n]*/.exec(s.slice(this.i))![0];
        if (/['"`()$\\]/.test(comment)) this.unread.push(brief(comment));
        this.i += comment.length;
      } else if (c === "(" || c === ")") {
        depth += c === "(" ? 1 : -1;
        items.push(c);
        this.i++;
      } else if (META.has(c)) {
        items.push(c);
        this.i++;
      } else {
        items.push(this.word().text);
      }
    }
    return `(${items.join(" ")})`;
  }

  // The inside of "…", up to and past its closing quote. A heredoc's body reads the same way, to its end, with
  // quotes in it kept as they are.
  doubleQuoted(heredoc: boolean): string {
    const s = this.s;
    const escapable = heredoc ? "$`\\" : '$`"\\';
    let text = "";
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === '"' && !heredoc) {
        this.i++;
        return text;
      }
      if (c === "\\" && s[this.i + 1] === "\n") {
        this.i += 2;
      } else if (c === "\\" && escapable.includes(s[this.i + 1] ?? "")) {
        text += s[this.i + 1];
        this.i += 2;
      } else if (c === "$") {
        text += this.dollar(true);
      } else if (c === "`") {
        text += this.backtick();
      } else {
        text += c;
        this.i++;
      }
    }
    return text;
  }

  // $name, ${…}, $((…)) and $(…). A command substitution is read when its command only prints what it's given, as
  // in "$(cat <<'EOF' … EOF)", and shell strips the newlines it ends with.
  private dollar(quoted: boolean): string {
    const s = this.s;
    const start = this.i;
    const next = s[this.i + 1] ?? "";
    // A line continuation between the $, with zsh's flags after it, and what it fills in.
    const flags = /\$(?:[=~^]|\\\n)+/y;
    flags.lastIndex = this.i;
    const split = flags.exec(s)?.[0] ?? "";
    if (split.includes("\\\n")) {
      this.i += split.length;
      const name = /\w+|[@*#?$!-]|/y;
      name.lastIndex = this.i;
      const filled = name.exec(s)![0];
      this.i += filled.length;
      const after = s[this.i] ?? "";
      const opens = after === "(" || after === "{" || (after === "'" && !quoted);
      if (filled === "" && opens) this.unread.push(`$\\ at the end of a line, before ${after}`);
      const joined = split.replaceAll("\\\n", "");
      return filled === "" ? joined : unknown(joined + filled);
    }
    if (s.startsWith("$((", this.i)) {
      this.i++;
      this.arithmetic(true);
      return unknown(s.slice(start, this.i));
    }
    if (next === "(") {
      this.i += 2;
      const block: Block = { parent: this.block, scoped: true, isolated: true };
      const inner = this.inner(() => this.list(")"), block);
      this.closes(start, ")");
      // What a command inside a compound one prints isn't known to be all the substitution gives.
      const text = inner.length === 1 && inner[0]!.block === block ? this.prints(inner[0]!) : undefined;
      return text === undefined ? unknown(s.slice(start, this.i)) : withoutLastNewlines(text);
    }
    if (next === "{") {
      this.expansion(quoted);
      return unknown(s.slice(start, this.i));
    }
    // zsh's flags before a name with no braces, as in $=name, which bash prints as written.
    const flagged = /^\$[=~^]+(?:[A-Za-z_]\w*|[0-9@*])/.exec(s.slice(this.i, this.i + 200))?.[0];
    if (flagged !== undefined) {
      this.i += flagged.length;
      return unknown(flagged);
    }
    if (/[A-Za-z_]/.test(next)) {
      this.i++;
      while (/[A-Za-z0-9_]/.test(s[this.i] ?? "")) this.i++;
      return unknown(s.slice(start, this.i));
    }
    if (/[0-9@*#?$!-]/.test(next)) {
      this.i += 2;
      return unknown(s.slice(start, this.i));
    }
    this.i++;
    return "$";
  }

  // `…`, whose command is read with the backslashes before $, ` and \ taken out.
  private backtick(): string {
    const s = this.s;
    const start = this.i;
    let source = "";
    for (this.i++; this.i < s.length && s[this.i] !== "`"; this.i++) {
      if (s[this.i] === "\\" && "$`\\".includes(s[this.i + 1] ?? "")) this.i++;
      source += s[this.i] ?? "";
    }
    this.closes(start, "`");
    this.inner(() => this.child(source).list("end"));
    return unknown(s.slice(start, this.i));
  }

  private processSubstitution(): string {
    const start = this.i;
    this.i += 2;
    this.inner(() => this.list(")"));
    this.closes(start, ")");
    return unknown(this.s.slice(start, this.i));
  }

  // Past the character that closes what started at `start`. With none, where it ends isn't known, so it isn't read.
  private closes(start: number, close: string) {
    if (this.s[this.i] === close) this.i++;
    else this.unread.push(brief(this.s.slice(start)));
  }

  // The commands a substitution runs, kept to run ahead of the command it's in.
  private inner(
    read: () => Draft[],
    block: Block = { parent: this.block, scoped: true, isolated: true },
  ): Draft[] {
    const outer = this.substituted;
    this.substituted = [];
    this.block = block;
    const commands = read();
    this.block = block.parent;
    this.substituted = outer;
    outer.push(...commands);
    return commands;
  }

  // From an opening "(" past the ")" that closes it.
  private skipParens() {
    let depth = 0;
    for (; this.i < this.s.length; this.i++) {
      if (this.s[this.i] === "(") depth++;
      if (this.s[this.i] === ")" && --depth === 0) break;
    }
    this.i++;
  }

  // $'…', with its backslash escapes.
  private ansiC(): string {
    const s = this.s;
    let raw = "";
    for (this.i += 2; this.i < s.length && s[this.i] !== "'"; this.i++) {
      if (s[this.i] === "\\") raw += s[this.i++];
      raw += s[this.i] ?? "";
    }
    this.i++;
    return unescape(raw);
  }
}

function withoutLastNewlines(text: string): string {
  let end = text.length;
  while (text[end - 1] === "\n") end--;
  return text.slice(0, end);
}

const ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

// The backslash escapes of $'…', echo -e and printf.
function unescape(text: string): string {
  return text.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|0?[0-7]{1,3}|.)/gs, (all, code: string) => {
    if (/^[xuU]/.test(code)) return String.fromCodePoint(parseInt(code.slice(1), 16));
    if (/^[0-7]/.test(code)) return String.fromCodePoint(parseInt(code, 8));
    return ESCAPES[code] ?? all;
  });
}
