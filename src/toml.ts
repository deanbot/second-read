// The small part of TOML the config files need: keys set to strings, booleans or arrays of strings, at the top level
// or in [[name]] blocks, with comments. Anything else is an error, so a file never means something other than what it
// says.

export type TomlValue = string | boolean | string[];
export type TomlBlock = Record<string, TomlValue>;
// A key's value, or every [[key]] block in order.
export type TomlDocument = Record<string, TomlValue | TomlBlock[]>;

export class TomlError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

// `blocks` names the [[blocks]] the file may hold. An error in one never holds what's written there, a name or a key,
// since that can be what the file keeps private.
export function parseToml(source: string, blocks: string[] = []): TomlDocument {
  return new Parser(source, blocks).document();
}

class Parser {
  private s: string;
  private i = 0;
  private line = 1;
  private allowed: string[];

  constructor(source: string, allowed: string[]) {
    this.allowed = allowed;
    this.s = source.replace(/^﻿/, "");
  }

  document(): TomlDocument {
    const out: TomlDocument = Object.create(null);
    const blocks = new Map<string, TomlBlock[]>();
    // What the next key belongs to: the file, or after a header, its block, to the next header.
    let table: TomlDocument | TomlBlock = out;
    let place = "";
    for (;;) {
      this.skipBlankLines();
      if (this.done()) return out;
      if (this.peek() === "[") {
        const headerLine = this.line;
        const name = this.header();
        const block: TomlBlock = Object.create(null);
        const list = blocks.get(name) ?? [];
        if (list.length === 0) {
          if (Object.hasOwn(out, name)) throw new TomlError(`"${name}" is set more than once`, headerLine);
          blocks.set(name, list);
          out[name] = list;
        }
        list.push(block);
        table = block;
        place = `[[${name}]] block ${list.length}`;
        continue;
      }
      const keyLine = this.line;
      const key = this.key();
      this.skipSpace();
      this.expect("=");
      this.skipSpace();
      const value = this.value();
      if (Object.hasOwn(table, key)) {
        throw new TomlError(place ? `${place} sets a key more than once` : `"${key}" is set more than once`, keyLine);
      }
      table[key] = value;
      this.endLine();
    }
  }

  private header(): string {
    if (!this.s.startsWith("[[", this.i)) throw this.error("[tables] aren't supported; only [[name]] blocks are");
    this.i += 2;
    this.skipSpace();
    const line = this.line;
    const name = this.key();
    if (!this.allowed.includes(name)) {
      const known = this.allowed.map((block) => `[[${block}]]`).join(" and ");
      throw new TomlError(`a [[block]] it doesn't know${known && `; it knows ${known}`}`, line);
    }
    this.skipSpace();
    this.expect("]");
    this.expect("]");
    this.endLine();
    return name;
  }

  private endLine(): void {
    this.skipSpace();
    this.skipComment();
    if (!this.done() && !this.newline()) throw this.error("expected the end of the line");
  }

  private key(): string {
    if (this.peek() === '"' || this.peek() === "'") return this.string();
    const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i));
    if (!m) throw this.error("expected a key");
    this.i += m[0].length;
    return m[0];
  }

  private value(): TomlValue {
    const c = this.peek();
    if (c === '"' || c === "'") return this.string();
    if (c === "[") return this.array();
    for (const word of ["true", "false"]) {
      if (this.s.startsWith(word, this.i) && !/[A-Za-z0-9_-]/.test(this.s[this.i + word.length] ?? "")) {
        this.i += word.length;
        return word === "true";
      }
    }
    throw this.error("expected a string, a boolean or an array of strings");
  }

  private array(): string[] {
    this.expect("[");
    const items: string[] = [];
    for (;;) {
      this.skipBlankLines();
      if (this.peek() === "]") break;
      const c = this.peek();
      if (c !== '"' && c !== "'") throw this.error("arrays may hold only strings");
      items.push(this.string());
      this.skipBlankLines();
      if (this.peek() === ",") {
        this.i++;
        continue;
      }
      if (this.peek() !== "]") throw this.error('expected "," or "]"');
    }
    this.expect("]");
    return items;
  }

  private string(): string {
    const quote = this.peek();
    if (this.s.startsWith(quote.repeat(3), this.i)) throw this.error("multi-line strings aren't supported");
    this.i++;
    let out = "";
    for (;;) {
      if (this.done()) throw this.error("unterminated string");
      const c = this.s[this.i]!;
      if (c === "\n" || c === "\r") throw this.error("unterminated string");
      this.i++;
      if (c === quote) return out;
      if (c === "\\" && quote === '"') {
        out += this.escape();
        continue;
      }
      out += c;
    }
  }

  private escape(): string {
    const c = this.s[this.i++];
    const simple: Record<string, string> = { '"': '"', "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    if (c !== undefined && Object.hasOwn(simple, c)) return simple[c]!;
    if (c === "u" || c === "U") {
      const length = c === "u" ? 4 : 8;
      const hex = this.s.slice(this.i, this.i + length);
      if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hex)) throw this.error("bad unicode escape");
      this.i += length;
      const code = parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw this.error("bad unicode escape");
      return String.fromCodePoint(code);
    }
    throw this.error("unknown escape");
  }

  private skipSpace(): void {
    while (this.peek() === " " || this.peek() === "\t") this.i++;
  }

  private skipComment(): void {
    if (this.peek() !== "#") return;
    while (!this.done() && this.peek() !== "\n" && this.peek() !== "\r") this.i++;
  }

  private skipBlankLines(): void {
    for (;;) {
      this.skipSpace();
      this.skipComment();
      if (!this.newline()) return;
    }
  }

  private newline(): boolean {
    if (this.s.startsWith("\r\n", this.i)) this.i += 2;
    else if (this.peek() === "\n") this.i++;
    else return false;
    this.line++;
    return true;
  }

  private expect(c: string): void {
    if (this.peek() !== c) throw this.error(`expected "${c}"`);
    this.i++;
  }

  private peek(): string {
    return this.s[this.i] ?? "";
  }

  private done(): boolean {
    return this.i >= this.s.length;
  }

  private error(message: string): TomlError {
    return new TomlError(message, this.line);
  }
}
