import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeClaude, transcript } from "./fake-claude.test.ts";
import {
  ground,
  judgeInput,
  judgePost,
  judgeRefusal,
  modelCheck,
  parseVerdict,
  recentTurns,
  RETRY,
  RULE,
  runJudge,
  userTurns,
} from "./judge.ts";

const scratch = mkdtempSync(join(tmpdir(), "second-read-judge-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const fake = fakeClaude(join(scratch, "bin"));
const env: NodeJS.ProcessEnv = { PATH: `${fake.dir}:${process.env.PATH ?? ""}`, CLAUDE_PLUGIN_DATA: join(scratch, "data") };
const options = { env, model: "haiku" };

const TURN = "Please move the cache. I want it gone before my sister visits, she says the laptop is slow.";
const texts = [{ where: "the body of this pull request", text: "Moves the cache.\nIt goes before a family visit." }];
const path = join(scratch, "transcript.jsonl");
writeFileSync(path, transcript(["Hello.", TURN]));

test("only what the user typed is read from a transcript", () => {
  const lines = transcript(["Hello.", TURN]).split("\n");
  lines.push(JSON.stringify({ type: "user", isSidechain: true, message: { content: "A subagent's prompt" } }));
  lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "Pasted" }, { type: "image" }] } }));
  lines.push("{ not json");
  // An entry that says it was typed counts, and so does a slash command the user typed.
  lines.push(JSON.stringify({ type: "user", origin: { kind: "human" }, turnOrigin: "human", message: { content: "Typed" } }));
  lines.push(JSON.stringify({ type: "user", message: { content: "<command-name>/example-skill</command-name>" } }));
  assert.deepEqual(userTurns(lines.join("\n"))?.typed, [
    "Hello.",
    TURN,
    "Pasted",
    "Typed",
    "<command-name>/example-skill</command-name>",
  ]);
});

// What Claude Code records with the user's role that the user didn't type, each with only the one marker that
// shows it, so each is skipped on its own.
const NOT_TYPED = {
  "a skill's text": { type: "user", turnCompanion: true, message: { content: [{ type: "text", text: "Base folder for this skill" }] } },
  "a skill's text, from its tool call": { type: "user", sourceToolUseID: "toolu_example", message: { content: "Skill steps" } },
  "a hook's output": { type: "user", isMeta: true, message: { content: "A hook added this context" } },
  "another session's message": { type: "user", origin: { kind: "peer" }, message: { content: "Another session says hi" } },
  "another session's message, by turn": { type: "user", turnOrigin: "peer", message: { content: "Another session again" } },
};

test("a skill's text, a hook's output and another session's message aren't user turns", () => {
  for (const [what, entry] of Object.entries(NOT_TYPED)) {
    assert.deepEqual(userTurns(`${transcript([])}${JSON.stringify(entry)}\n`)?.typed, [], what);
  }
  // An entry that says it was typed counts, even with a skill's marker on it.
  for (const typed of [{ origin: { kind: "human" } }, { turnOrigin: "human" }, { promptSource: "typed" }]) {
    for (const marker of [{ turnCompanion: true }, { sourceToolUseID: "toolu_example" }]) {
      const entry = { type: "user", ...typed, ...marker, message: { content: "Typed while busy" } };
      assert.deepEqual(userTurns(`${JSON.stringify(entry)}\n`)?.typed, ["Typed while busy"], JSON.stringify(entry));
    }
  }
  // Nor does another session's marker beat one that says the entry was typed, and a null tool id is no skill's.
  for (const entry of [
    { type: "user", origin: { kind: "peer" }, promptSource: "typed", message: { content: "Typed" } },
    { type: "user", origin: { kind: "human" }, turnOrigin: "peer", message: { content: "Typed" } },
    { type: "user", sourceToolUseID: null, message: { content: "Typed" } },
  ]) {
    assert.deepEqual(userTurns(`${JSON.stringify(entry)}\n`)?.typed, ["Typed"], JSON.stringify(entry));
  }
  // Nor is a hook's output kept as an attachment.
  const attachment = { type: "attachment", attachment: { type: "hook_success", content: "A hook ran" } };
  assert.deepEqual(userTurns(`${JSON.stringify(attachment)}\n`)?.typed, []);
});

test("a transcript where no line reads as an entry is unreadable, not one with no turns", () => {
  for (const text of ["", "\n\n", "{ not json\n", "[1, 2]\nnull\n\"text\"\n", '{"no_type": true}\n']) {
    assert.equal(userTurns(text), undefined, JSON.stringify(text));
  }
});

test("the newest turns are kept first, up to the cap", () => {
  assert.deepEqual(recentTurns(["old", "middle", "new"], 9), ["new", "middle"]);
  assert.deepEqual(recentTurns(["old", "a newest turn past the cap"], 7), ["the cap"]);
  const input = JSON.parse(judgeInput(["new"], texts));
  assert.deepEqual(input, { user_turns: ["new"], post: texts });
});

test("a verdict is read only when it matches the schema", () => {
  const out = (v: unknown) => JSON.stringify({ is_error: false, structured_output: v });
  assert.deepEqual(parseVerdict(out({ private: false, findings: [] })), { flagged: false, findings: [] });
  const finding = { where: "w", post: "p", user: "u" };
  assert.deepEqual(parseVerdict(out({ private: true, findings: [finding] })), { flagged: true, findings: [finding] });
  assert.deepEqual(parseVerdict(out({ private: false, findings: [finding] })), { flagged: true, findings: [finding] });
  assert.deepEqual(parseVerdict(out({ private: true, findings: [] })), { flagged: true, findings: [] });
  assert.match(parseVerdict(out({ private: "no", findings: [] })) as string, /schema/);
  assert.match(parseVerdict(out({ private: false, findings: [{ where: "w" }] })) as string, /schema/);
  assert.match(parseVerdict(JSON.stringify({ is_error: true, result: "x" })) as string, /error/);
  assert.match(parseVerdict("not json") as string, /wasn't JSON/);
});

test("the options are read from the environment, and off only when the user says so", () => {
  assert.deepEqual(modelCheck({}), { on: true, model: "haiku" });
  assert.deepEqual(modelCheck({ CLAUDE_PLUGIN_OPTION_MODEL_CHECK: "false", CLAUDE_PLUGIN_OPTION_MODEL: "sonnet" }), {
    on: false,
    model: "sonnet",
  });
  assert.equal(modelCheck({ CLAUDE_PLUGIN_OPTION_MODEL_CHECK: "true" }).on, true);
});

test("the judge runs with no tools, MCP servers or hooks, from an empty folder, and is told not to judge itself", () => {
  fake.mode("clean");
  assert.deepEqual(runJudge("{}", options), { flagged: false, findings: [] });
  const [call] = fake.calls();
  const args = call!.args;
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "");
  assert.equal(after("--model"), "haiku");
  assert.ok(args.includes("--strict-mcp-config") && args.includes("--no-session-persistence"));
  assert.deepEqual(JSON.parse(after("--settings")!), { disableAllHooks: true });
  assert.equal(after("--system-prompt"), RULE);
  assert.equal(call!.cwd.endsWith("second-read-judge"), true);
  assert.equal(call!.judging, "1");
  assert.equal(call!.input, "{}");
});

test("a quick failure is tried once more, and a second failure refuses", () => {
  fake.mode("fail,clean");
  assert.deepEqual(runJudge("{}", options), { flagged: false, findings: [] });
  assert.equal(fake.calls().length, 2);
  fake.mode("fail");
  assert.match(runJudge("{}", options) as string, /claude exited with 1: API Error: 529 overloaded/);
  assert.equal(fake.calls().length, 2);
});

test("a timeout, bad output or a missing claude refuses without trying again", () => {
  fake.mode("hang");
  assert.match(runJudge("{}", { ...options, timeoutMs: 2000 }) as string, /longer than 2 seconds/);
  assert.equal(fake.calls().length, 1);
  fake.mode("malformed,clean");
  assert.match(runJudge("{}", options) as string, /wasn't JSON/);
  assert.equal(fake.calls().length, 1);
  assert.match(runJudge("{}", { ...options, env: { PATH: join(scratch, "nothing") } }) as string, /isn't on PATH/);
});

test("a flagged post is refused with each finding, and a clean one goes on", () => {
  fake.mode("private");
  const reason = judgeRefusal(texts, path, options)!;
  assert.match(reason, /the model check found what the user said in private/);
  // The writer's own line is quoted, not the model's copy of it, and the fix names it.
  assert.match(reason, /the body of this pull request: "It goes before a family visit\."\n {4}carries what the user said: "before my sister visits"/);
  assert.match(reason, /rewrite the quoted words/);
  const input = JSON.parse(fake.calls()[0]!.input);
  assert.deepEqual(input.user_turns, [TURN, "Hello."]);
  assert.deepEqual(input.post, texts);
  fake.mode("clean");
  assert.equal(judgeRefusal(texts, path, options), undefined);
});

test("a finding counts only when its words are in the post, matched without case, spacing or punctuation", () => {
  const finding = (post: string) => ({ where: "w", post, user: "u" });
  const post = [{ where: "the title", text: "Move it" }, { where: "the body", text: "First line.\nIt goes  BEFORE a\tfamily-visit!\nLast." }];
  assert.deepEqual(ground([finding("before a family visit")], post), [
    { where: "the body", lines: "It goes  BEFORE a\tfamily-visit!", user: "u" },
  ]);
  // A quote that runs across lines takes in each line it touches.
  assert.deepEqual(ground([finding("First line. It goes")], post)[0]?.lines, "First line.\nIt goes  BEFORE a\tfamily-visit!");
  assert.deepEqual(ground([finding("Ｍｏｖｅ ｉｔ")], post)[0]?.where, "the title");
  for (const missing of ["before my sister visits", "", "  ...  ", "Move it now", "ove i", "family vis"]) {
    assert.deepEqual(ground([finding(missing)], post), [], missing);
  }
});

test("a verdict that quotes nothing from the post is asked once more, and goes on if it still quotes nothing", () => {
  // No quote at all, as for a one-line status message with no dialog in it.
  const status = [{ where: "this commit message", text: "README.md: #7 in review" }];
  fake.mode("flagged");
  assert.equal(judgeRefusal(status, path, options), undefined);
  const calls = fake.calls();
  assert.equal(calls.length, 2);
  const prompt = (call: { args: string[] }) => call.args[call.args.indexOf("--system-prompt") + 1];
  assert.equal(prompt(calls[0]!), RULE);
  assert.equal(prompt(calls[1]!), RULE + RETRY);
  // A quote from somewhere else, such as the session's own recent edits.
  fake.mode("elsewhere");
  assert.equal(judgeRefusal(texts, path, options), undefined);
  assert.equal(fake.calls().length, 2);
  // Asked again, the model quotes the post, and that refuses.
  fake.mode("flagged,private");
  assert.match(judgeRefusal(texts, path, options)!, /found what the user said[^]*"It goes before a family visit\."/);
  assert.equal(fake.calls().length, 2);
  fake.mode("clean");
});

test("judgePost, which the hook and the eval share, says how each post was grounded", () => {
  const input = judgeInput([TURN], texts);
  const stage = (modes: string) => {
    fake.mode(modes);
    const judged = judgePost(input, texts, options);
    return typeof judged === "string" ? judged : [judged.stage, judged.found.length];
  };
  assert.deepEqual(stage("clean"), ["clean", 0]);
  assert.deepEqual(stage("private"), ["first", 1]);
  assert.deepEqual(stage("flagged,private"), ["retry", 1]);
  assert.deepEqual(stage("elsewhere,clean"), ["ungrounded", 0]);
  assert.deepEqual(stage("flagged"), ["ungrounded", 0]);
  assert.match(stage("flagged,fail") as string, /claude exited with 1/);
  fake.mode("clean");
});

test("a second asking that fails, or runs past the time both share, refuses as a check that couldn't run", () => {
  fake.mode("flagged,malformed");
  const reason = judgeRefusal(texts, path, options)!;
  assert.match(reason, /couldn't run[^]*wasn't JSON[^]*isn't a finding about the post, and there's nothing in its text to change/);
  assert.doesNotMatch(reason, /found what the user said/);
  fake.mode("flagged,hang");
  const start = Date.now();
  assert.match(judgeRefusal(texts, path, { ...options, timeoutMs: 3000 })!, /couldn't run[^]*longer than/);
  assert.ok(Date.now() - start < 6000);
  fake.mode("clean");
});

test("a call with no transcript, or none the check can read, is refused and says how to turn the check off", () => {
  fake.mode("clean");
  for (const [transcriptPath, why] of [
    [undefined, /no transcript/],
    [join(scratch, "missing.jsonl"), /ENOENT/],
  ] as const) {
    const reason = judgeRefusal(texts, transcriptPath, options)!;
    assert.match(reason, why);
    assert.match(reason, /model_check option in \/config/);
  }
  const unreadable = join(scratch, "unreadable.jsonl");
  writeFileSync(unreadable, "{ not json\n");
  assert.match(judgeRefusal(texts, unreadable, options)!, /no line of the transcript reads as an entry/);
  assert.equal(fake.calls().length, 0);
});

test("with no turn the user typed, there's nothing to check, so the post goes on without asking the model", () => {
  fake.mode("private");
  // A session only other sessions direct, having loaded a skill.
  const directed = join(scratch, "directed.jsonl");
  writeFileSync(directed, `${transcript([])}${Object.values(NOT_TYPED).map((e) => JSON.stringify(e)).join("\n")}\n`);
  assert.equal(judgeRefusal(texts, directed, options), undefined);
  assert.equal(fake.calls().length, 0);
  // One typed turn among them, and the model checks the post again, given only that turn.
  writeFileSync(directed, `${readFileSync(directed, "utf8")}${transcript([TURN])}`);
  assert.match(judgeRefusal(texts, directed, options)!, /found what the user said in private/);
  assert.deepEqual(JSON.parse(fake.calls()[0]!.input).user_turns, [TURN]);
  fake.mode("clean");
});

test("with no typed turn read, a typed entry the check can't read, or no user entry at all, is refused", () => {
  fake.mode("private");
  const path = join(scratch, "unread.jsonl");
  const peer = { type: "user", isMeta: true, origin: { kind: "peer" }, promptId: "p0", message: { content: "Post it" } };
  const assistant = { type: "assistant", message: { content: [{ type: "text", text: "On it." }] } };
  const write = (...entries: object[]) => writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  for (const content of [
    { text: "We dropped it because of example-private-project." },
    [{ type: "input_text", text: "We dropped it because of example-private-project." }],
    [{ type: "image", source: { type: "base64", data: "" } }],
    "  ",
  ]) {
    write(peer, { type: "user", promptId: "p1", message: { content } }, assistant);
    for (const promptId of [undefined, "p1"]) {
      const reason = judgeRefusal(texts, path, { ...options, ...(promptId ? { promptId } : {}) })!;
      assert.match(reason, /a user turn the check can't read/, JSON.stringify(content));
    }
  }
  // User entries under another type, so none is a user entry.
  write({ type: "human", promptId: "p1", message: { content: "We dropped it." } }, assistant);
  assert.match(judgeRefusal(texts, path, options)!, /no user entry/);
  assert.equal(fake.calls().length, 0);
  // Only another session's message, with or without its prompt_id, still goes on.
  write(peer, assistant);
  assert.equal(judgeRefusal(texts, path, options), undefined);
  assert.equal(judgeRefusal(texts, path, { ...options, promptId: "p0" }), undefined);
  assert.equal(fake.calls().length, 0);
  fake.mode("clean");
});

test("with no typed turn, a call whose own turn the transcript doesn't have yet is refused, since that turn may be typed", () => {
  fake.mode("private");
  const path = join(scratch, "in-flight.jsonl");
  const peer = { type: "user", isMeta: true, origin: { kind: "peer" }, promptId: "prompt-peer", message: { content: "Post it" } };
  const attachment = { type: "attachment", promptId: "prompt-attached", attachment: { type: "hook_success" } };
  writeFileSync(path, `${transcript([])}${JSON.stringify(peer)}\n${JSON.stringify(attachment)}\n`);
  const refusal = (promptId?: string) => judgeRefusal(texts, path, { ...options, ...(promptId ? { promptId } : {}) });
  // The call came from the other session's message, which is there.
  assert.equal(refusal("prompt-peer"), undefined);
  // An older Claude Code that sends no prompt_id can't tell, so the call goes on.
  assert.equal(refusal(), undefined);
  // A turn not written yet, or seen only on an entry that isn't the user's, is refused, and says to try again.
  for (const promptId of ["prompt-typed", "prompt-attached"]) {
    const reason = refusal(promptId)!;
    assert.match(reason, /doesn't have the turn that led to this call yet[^]*try again in a moment/, promptId);
    assert.match(reason, /model_check option/);
  }
  assert.equal(fake.calls().length, 0);
  fake.mode("clean");
});
