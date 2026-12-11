import assert from "node:assert/strict";
import { test } from "node:test";
import { parseToml, TomlError } from "./toml.ts";

test("parses strings, booleans and arrays of strings with comments", () => {
  const source = [
    "# a comment",
    'name = "a \\"quoted\\" \\u00e9"  # trailing',
    "literal = 'C:\\path'",
    "on = true",
    "off = false",
    "terms = [",
    '  "one", # first',
    "",
    "  'two',",
    "]",
    "empty = []",
    '"quoted key" = "x"',
  ].join("\r\n");
  assert.deepEqual(
    { ...parseToml(source) },
    {
      name: 'a "quoted" é',
      literal: "C:\\path",
      on: true,
      off: false,
      terms: ["one", "two"],
      empty: [],
      "quoted key": "x",
    },
  );
});

test("a key below a [[name]] header belongs to that block, to the next header", () => {
  const source = "top = 'x'\n[[ a ]] # first\nk = 'one'\n\n[[b]]\n[[a]]\nk = 'two'\ntop = 'y'\n";
  assert.deepEqual(JSON.parse(JSON.stringify(parseToml(source, ["a", "b"]))), {
    top: "x",
    a: [{ k: "one" }, { k: "two", top: "y" }],
    b: [{}],
  });
});

test("an empty file is an empty table", () => {
  assert.deepEqual({ ...parseToml("\n# nothing\n") }, {});
});

test("rejects what it doesn't support, with the line", () => {
  const cases: [string, number, RegExp][] = [
    ["a = 1", 1, /expected a string/],
    ["\n[table]", 2, /\[tables\] aren't supported/],
    ["[[a.b]]", 1, /expected "\]"/],
    ["[[a]", 1, /expected "\]"/],
    ["\n[[private]]", 2, /: a \[\[block\]\] it doesn't know; it knows \[\[a\]\] and \[\[b\]\]$/],
    ["[[b]]\n[[a]]\n[[a]]\nprivate = 'x'\nprivate = 'y'", 5, /: \[\[a\]\] block 2 sets a key more than once$/],
    ["[[]]", 1, /expected a key/],
    ["[[a]] b = 'x'", 1, /end of the line/],
    ["a.b = 'x'", 1, /expected "="/],
    ["a = { b = 'x' }", 1, /expected a string/],
    ["a = []\n[[a]]", 2, /"a" is set more than once/],
    ['a = "x"\na = "y"', 2, /set more than once/],
    ['a = ["x", 1]', 1, /only strings/],
    ['a = "x', 1, /unterminated/],
    ['a = """x"""', 1, /multi-line/],
    ['a = "x" b', 1, /end of the line/],
    ['a = ["x" "y"]', 1, /expected "," or "\]"/],
    ['a = "\\q"', 1, /unknown escape/],
    ["= 'x'", 1, /expected a key/],
    ["a = truely", 1, /expected a string/],
  ];
  for (const [source, line, message] of cases) {
    assert.throws(
      () => parseToml(source, ["a", "b"]),
      (e: unknown) => e instanceof TomlError && e.line === line && message.test(e.message),
      source,
    );
  }
});
