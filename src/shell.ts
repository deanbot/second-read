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
}

// A word with a brace expansion is "brace", whatever else it has; one with only a glob is "glob".
export type Pattern = false | "glob" | "brace";

// Commands in the order they'd run, with subshells, lists and pipes flattened, and the commands inside $(…) and
// backticks ahead of the one they're in. A keyword such as `if` or `do` in front of a command is dropped.
export function parseShell(source: string): SimpleCommand[] {
  return new Parser(source).list(false).map(({ words, stdin, writes, expands, patterns }) => ({
    words,
    ...(stdin ? { stdin } : {}),
    ...(writes ? { writes } : {}),
    ...(expands ? { expands } : {}),
    ...(patterns.some(Boolean) ? { patterns } : {}),
  }));
}

// Whether a word is a glob or a brace expansion, from `bare`: the word with each character the shell takes as written
// (quoted, escaped, or filled in) replaced by NUL. An unquoted * or ? always counts; an unquoted [ when a ] follows it
// in the word; an unquoted { followed by an unquoted , or .. and then an unquoted }, nested pairs and all. So [, [[
// and a lone { are left alone.
function pattern(text: string, bare: string): Pattern {
  let glob = /[*?]/.test(bare);
  for (let p = 0; p < bare.length; p++) {
    if (bare[p] === "[" && text.indexOf("]", p + 1) > 0) glob = true;
    if (bare[p] === "{") {
      const separator = /,|\.\./.exec(bare.slice(p + 1));
      if (separator && bare.indexOf("}", p + 1 + separator.index + separator[0].length) > 0) return "brace";
    }
  }
  return glob ? "glob" : false;
}

// NAME=( or NAME+=( as the start of a word: an array assignment, whose words aren't a command.
const ARRAY = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;

// The text a command prints, when it's one that only prints what it's given: cat or tee of its stdin, echo, or
// printf with a plain format.
export function output(command: SimpleCommand): string | undefined {
  const [written, ...args] = command.words;
  const name = written === undefined ? undefined : (equalsName(written) ?? written);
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
const REDIRECT = /^(\d*)(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>|&>>|&>)/;

interface Draft {
  words: string[];
  stdin?: Stdin;
  writes?: Write[];
  expands?: true;
  // Beside words, whether each is a glob or a brace expansion.
  patterns: Pattern[];
  pipedFrom?: Draft;
}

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

  constructor(source: string) {
    this.s = source;
  }

  // Commands up to the end, or up to the ")" that closes a $( or ( when `nested`.
  list(nested: boolean): Draft[] {
    const s = this.s;
    const out: Draft[] = [];
    let current: Draft = { words: [], patterns: [] };
    const finish = () => {
      out.push(...this.substituted.splice(0));
      const { words, patterns } = current;
      while (words.length > 0 && LEADING_KEYWORDS.has(words[0]!)) {
        words.shift();
        patterns.shift();
      }
      if (words.every((w) => CLOSING_KEYWORDS.has(w))) words.length = patterns.length = 0;
      if (words.length > 0 || current.stdin) out.push(current);
      current = { words: [], patterns: [] };
    };
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === " " || c === "\t") {
        this.i++;
      } else if (c === "\\" && s[this.i + 1] === "\n") {
        this.i += 2;
      } else if (c === "\n") {
        this.i++;
        finish();
        this.heredocs();
      } else if (c === "#") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === ")") {
        if (nested) break;
        this.i++;
      } else if (c === "(") {
        if (s.startsWith("((", this.i)) {
          this.skipParens();
        } else if (current.words.length === 0) {
          this.i++;
          const inner = this.list(true);
          this.i++;
          out.push(...inner);
        } else {
          this.i++;
        }
      } else if ((c === "<" || c === ">" || c === "=") && s[this.i + 1] === "(") {
        // zsh's =(…) is a process substitution too, one that gives a file in place of a pipe.
        current.words.push(this.processSubstitution());
        current.patterns.push(false);
      } else if (REDIRECT.test(s.slice(this.i, this.i + 8))) {
        this.redirect(current);
      } else if (c === ";" || c === "&" || c === "|") {
        const op = /^(&&|\|\||;;|\|&|[;&|])/.exec(s.slice(this.i, this.i + 2))![0];
        this.i += op.length;
        finish();
        const last = out[out.length - 1];
        if ((op === "|" || op === "|&") && last) current.pipedFrom = last;
      } else {
        const word = this.word();
        // {name} written against a redirection has the shell open a new descriptor and name it, as in {fd}<<<'…'.
        if (!word.quoted && /^\{[A-Za-z_]\w*\}$/.test(word.text) && /^(<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.test(s.slice(this.i, this.i + 3))) {
          this.redirect(current, true);
        } else {
          current.words.push(word.text);
          current.patterns.push(word.pattern);
          // A lone { opens a group.
          if (word.expands && word.text !== "{") current.expands = true;
        }
      }
    }
    finish();
    for (const draft of out) {
      if (draft.pipedFrom === undefined || draft.stdin) continue;
      const from = draft.pipedFrom;
      draft.stdin = { text: output(from) ?? unknown(`the output of ${from.words.join(" ")}`) };
    }
    return out;
  }

  // A redirection, with any file descriptor in front of it, as in 2>&1, or a {name} that has the shell open a new
  // one. A heredoc's body is read when its line ends.
  private redirect(current: Draft, named = false) {
    const m = REDIRECT.exec(this.s.slice(this.i, this.i + 8))!;
    const fd = named ? "new" : m[1]!;
    const op = m[2]!;
    this.i += m[0].length;
    while (this.s[this.i] === " " || this.s[this.i] === "\t") this.i++;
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
      while (this.i < s.length) {
        const end = s.indexOf("\n", this.i);
        const stop = end < 0 ? s.length : end;
        let line = s.slice(this.i, stop);
        this.i = stop + 1;
        if (heredoc.stripTabs) line = line.replace(/^\t+/, "");
        if (line === heredoc.delimiter) break;
        lines.push(line + "\n");
      }
      const body = lines.join("");
      let text = body;
      if (!heredoc.quoted) {
        const expanded = new Parser(body);
        text = expanded.doubleQuoted(true);
        this.substituted.push(...expanded.substituted);
      }
      if (heredoc.slot) heredoc.slot.text = text;
    }
    this.pending = [];
  }

  word(): { text: string; quoted: boolean; expands: boolean; pattern: Pattern } {
    const s = this.s;
    let text = "";
    // The text with each character the shell takes as written replaced by NUL, for pattern.
    let bare = "";
    const written = (part: string) => {
      text += part;
      bare += "\0".repeat(part.length);
    };
    let quoted = false;
    let expands = false;
    // Whether the word's first character, past empty quotes such as "", is an unquoted =.
    let equals = false;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (META.has(c)) break;
      if (c === "\\") {
        const next = s[this.i + 1];
        this.i += 2;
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
        written(this.dollar());
      } else if (c === "`") {
        written(this.backtick());
      } else {
        if ("*?[{".includes(c)) expands = true;
        if (c === "=" && text === "") equals = true;
        text += c;
        bare += c;
        this.i++;
      }
    }
    if (s[this.i] === "(" && bare === text && ARRAY.test(text)) {
      return { text: text + this.array(), quoted, expands, pattern: false };
    }
    const isPattern = pattern(text, bare);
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
        text += this.dollar();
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
  private dollar(): string {
    const s = this.s;
    const start = this.i;
    const next = s[this.i + 1] ?? "";
    if (s.startsWith("$((", this.i)) {
      this.i++;
      this.skipParens();
      return unknown(s.slice(start, this.i));
    }
    if (next === "(") {
      this.i += 2;
      const inner = this.inner(() => this.list(true));
      if (s[this.i] === ")") this.i++;
      const text = inner.length === 1 ? output(inner[0]!) : undefined;
      return text === undefined ? unknown(s.slice(start, this.i)) : text.replace(/\n+$/, "");
    }
    if (next === "{") {
      let depth = 0;
      for (this.i++; this.i < s.length; this.i++) {
        if (s[this.i] === "{") depth++;
        if (s[this.i] === "}" && --depth === 0) break;
      }
      this.i++;
      return unknown(s.slice(start, this.i));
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
    this.i++;
    this.inner(() => new Parser(source).list(false));
    return unknown(s.slice(start, this.i));
  }

  private processSubstitution(): string {
    const start = this.i;
    this.i += 2;
    this.inner(() => this.list(true));
    this.i++;
    return unknown(this.s.slice(start, this.i));
  }

  // The commands a substitution runs, kept to run ahead of the command it's in.
  private inner(read: () => Draft[]): Draft[] {
    const outer = this.substituted;
    this.substituted = [];
    const commands = read();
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
