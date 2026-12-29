import assert from "node:assert/strict";
import { test } from "node:test";
import { check, checkTerms, type Identity, MASKED_TERM, maskedLine, maskTerms, type Rules } from "./checks.ts";
import { escapeRegExp } from "./normalize.ts";

const identity: Identity = {
  user: "example",
  home: "/Users/example",
  host: "example-laptop.local",
  tempDirs: ["/var/folders/zz/example0000/T/"],
  emails: [],
};

const noRules: Rules = {
  terms: [],
  allowedWords: [],
  allowedEmails: [],
  allowedPaths: [],
  allowedNames: [],
  userAllowedEmails: [],
  allowMachineDetails: false,
};

function found(text: string, rules: Partial<Rules> = {}, who: Identity = identity): [string, string][] {
  return check(text, { identity: who, rules: { ...noRules, ...rules } }).map((f) => [
    f.word ? `${f.category} (${f.word})` : f.category,
    f.text,
  ]);
}

test("clean text has no findings", () => {
  assert.deepEqual(found("Add the commit-msg hook (#2)\n\nIt runs the check on every message."), []);
});

test("paths under the home folder", () => {
  assert.deepEqual(found("See /Users/example/notes/plan.md."), [["home path", "/Users/example/notes/plan.md"]]);
  assert.deepEqual(found("in /home/example/src"), [["home path", "/home/example/src"]]);
  assert.deepEqual(found("in C:\\Users\\example\\src"), [["home path", "C:\\Users\\example\\src"]]);
  assert.deepEqual(found("`/users/EXAMPLE/x`"), [["home path", "/users/EXAMPLE/x"]]);
  const elsewhere = { ...identity, home: "/srv/people/example" };
  assert.deepEqual(found("at /srv/people/example/a", {}, elsewhere), [["home path", "/srv/people/example/a"]]);
});

test("another account's home folder is not this account's", () => {
  assert.deepEqual(found("/Users/someone-else/x and /Users/examples/x"), []);
});

test("~ paths outside the allowed ones", () => {
  assert.deepEqual(found("Saved in ~/notes/today.md"), [["home path", "~/notes/today.md"]]);
  assert.deepEqual(found("Saved in $HOME/notes and ${HOME}/notes"), [
    ["home path", "$HOME/notes"],
    ["home path", "${HOME}/notes"],
  ]);
  assert.deepEqual(found("Writes ~/.config/second-read/config.toml and reads ~/.ssh/config, ~/ and ~"), []);
  assert.deepEqual(found("~/.configs/x"), [["home path", "~/.configs/x"]]);
  assert.deepEqual(found("~/src/tools/a and ~/src/other", { allowedPaths: ["~/src/tools/"] }), [
    ["home path", "~/src/other"],
  ]);
});

test("a path is matched against allowed_paths with . and .. resolved and repeated slashes collapsed", () => {
  const tool = { allowedPaths: ["~/.tool"] };
  for (const path of ["~/.tool/../.ssh/id_rsa", "~/.tool/./../x", "$HOME/.tool/../.ssh/id_rsa", "${HOME}/.tool/./../x"]) {
    assert.deepEqual(found(`at ${path}`, tool), [["home path", path]], path);
  }
  for (const path of ["~/.tool/a/../b", "~/.tool//a", "~/.tool/./a", "$HOME/.tool/a/../b", "~/.tool/a/.."]) {
    assert.deepEqual(found(`at ${path}`, tool), [], path);
  }
  // A ".." that climbs above "~" or the root names nothing an entry can allow.
  for (const path of ["~/../example/x", "~/.tool/../../example/x", "/tmp/fixtures/../../x"]) {
    const category = path.startsWith("~") ? "home path" : "temp folder";
    assert.deepEqual(found(`at ${path}`, { allowedPaths: ["~/.tool", "/tmp/fixtures"] }), [[category, path]], path);
  }
  // An allowed entry is resolved too; one that climbs above its start allows nothing.
  assert.deepEqual(found("at ~/.tool/a", { allowedPaths: ["~/.tool/a/b/.."] }), []);
  assert.deepEqual(found("at ~/../x", { allowedPaths: ["~/.."] }), [["home path", "~/../x"]]);
  // A path that comes back to "~" is not the bare "~".
  assert.deepEqual(found("at ~/notes/..", tool), [["home path", "~/notes/.."]]);
  assert.deepEqual(found("at ~/./ and ~//"), []);
  // A trailing "." or ".." segment is part of the path; other trailing dots are the sentence's.
  const parent = found("at /tmp/fixtures/..", { allowedPaths: ["/tmp/fixtures"] });
  assert.deepEqual(parent, [["temp folder", "/tmp/fixtures/.."]]);
  assert.deepEqual(found("See ~/notes/x."), [["home path", "~/notes/x"]]);
  assert.deepEqual(found("See ~/notes/..."), [["home path", "~/notes/.."]]);
  // Punctuation after a final "." or ".." segment is the sentence's; the segment stays, in either slash.
  for (const [path, kept] of [
    ["~/.tool/..?", "~/.tool/.."],
    ["~/.tool/..!", "~/.tool/.."],
    ["~/.tool/..:", "~/.tool/.."],
    ["~/.tool/x/../..?", "~/.tool/x/../.."],
    ["~/.tool/x/../...", "~/.tool/x/../.."],
    ["%USERPROFILE%\\.tool\\..", "%USERPROFILE%\\.tool\\.."],
    ["%USERPROFILE%\\.tool\\..?", "%USERPROFILE%\\.tool\\.."],
  ]) {
    assert.deepEqual(found(`at ${path}`, tool), [["home path", kept]], path);
  }
  assert.deepEqual(found("at ~/.tool/x/.?", tool), [], "~/.tool/x/.?");
  assert.deepEqual(found("at /tmp/fixtures/../..?", { allowedPaths: ["/tmp/fixtures"] }), [
    ["temp folder", "/tmp/fixtures/../.."],
  ]);
  // The same in a temp folder.
  const fixtures = { allowedPaths: ["/tmp/fixtures"] };
  assert.deepEqual(found("at /tmp/fixtures/../out.log", fixtures), [["temp folder", "/tmp/fixtures/../out.log"]]);
  assert.deepEqual(found("at /tmp/fixtures/a/../b and /tmp//fixtures/c", fixtures), []);
});

test("temporary and scratch folders", () => {
  assert.deepEqual(found("wrote /tmp/out.log and /private/var/folders/ab/T/x"), [
    ["temp folder", "/tmp/out.log"],
    ["temp folder", "/private/var/folders/ab/T/x"],
  ]);
  assert.deepEqual(found("in /var/folders/zz/example0000/T/run-1"), [
    ["temp folder", "/var/folders/zz/example0000/T/run-1"],
  ]);
  const scratch = { ...identity, tempDirs: ["/scratch/run-7"] };
  assert.deepEqual(found("at /scratch/run-7/a", {}, scratch), [["temp folder", "/scratch/run-7/a"]]);
  assert.deepEqual(found("build/tmp/x and src/tmp"), []);
  assert.deepEqual(found("/tmp/fixtures/a", { allowedPaths: ["/tmp/fixtures"] }), []);
});

test("the account name and the machine name", () => {
  assert.deepEqual(found("Thanks, Example!"), [["account name", "Example"]]);
  assert.deepEqual(found("Built on Example Laptop overnight"), [["machine name", "Example Laptop"]]);
  assert.deepEqual(found("Built on example-laptop.local"), [["machine name", "example-laptop"]]);
});

test("generic and very short account names are not flagged", () => {
  for (const user of ["runner", "root", "ab"]) {
    const who = { ...identity, user, home: `/home/${user}`, host: "ci" };
    assert.deepEqual(found(`the ${user} step`, {}, who), [], user);
  }
});

test("a common default machine name is not flagged, even numbered, but one with the owner's name in it is", () => {
  for (const host of ["MacBook-Pro.local", "macbookpro", "MacBook-Pro-2.local", "Mac-mini", "raspberrypi", "penguin"]) {
    const who = { ...identity, host };
    assert.deepEqual(found("Tested on a MacBook Pro, a Mac mini, a Raspberry Pi and a penguin", {}, who), [], host);
  }
  const owned = { ...identity, host: "Sam-MacBook-Pro.local" };
  assert.deepEqual(found("Tested on a MacBook Pro and on sam-macbook-pro", {}, owned), [
    ["machine name", "sam-macbook-pro"],
  ]);
  // A chosen name that's also a word is still flagged.
  const chosen = { ...identity, host: "maple.local" };
  assert.deepEqual(found("maple syrup", {}, chosen), [["machine name", "maple"]]);
});

test("a default machine name is still flagged as an account name, which is often the person's own", () => {
  for (const user of ["kali", "mac", "penguin"]) {
    const who = { ...identity, user, home: `/home/${user}`, host: "MacBook-Pro.local" };
    assert.deepEqual(found(`Thanks, ${user}!`, {}, who), [["account name", user]], user);
  }
});

test("allowed names switch off an account or machine name that's an ordinary word, and allowed words don't", () => {
  const who = { ...identity, user: "maple", home: "/Users/maple", host: "juniper.local" };
  assert.deepEqual(found("maple syrup and juniper", {}, who), [
    ["account name", "maple"],
    ["machine name", "juniper"],
  ]);
  assert.deepEqual(found("maple syrup and juniper", { allowedWords: ["maple", "juniper"] }, who), [
    ["account name", "maple"],
    ["machine name", "juniper"],
  ]);
  assert.deepEqual(found("maple syrup and juniper", { allowedNames: ["Maple", "juniper"] }, who), []);
  assert.deepEqual(found("in /Users/maple/x", { allowedNames: ["maple"] }, who), [["home path", "/Users/maple/x"]]);
});

test("email addresses outside the allowlist", () => {
  assert.deepEqual(found("Mail someone@corp.co about it"), [["email", "someone@corp.co"]]);
  assert.deepEqual(
    found("1234+example@users.noreply.github.com, git@github.com:owner/repo, a@example.com, b@host.test"),
    [],
  );
  assert.deepEqual(found("Someone@Corp.co", { allowedEmails: ["*@corp.co"] }), []);
  assert.deepEqual(found("typescript@7.0.2 and @types/node@22 and node@v22"), []);
});

test("an allowed_emails entry matches the same addresses as its regular expression", () => {
  const upTo = (count: number, parts: string[]): string[] =>
    count === 1 ? parts : [...parts, ...upTo(count - 1, parts).flatMap((rest) => parts.map((p) => p + rest))];
  const domains = ["@sample.dev", "@*.sample.dev", "@*sample.dev", "@*", "@a@sample.dev", ""];
  const locals = [...upTo(3, ["a", "B", "*", ".", "?"]), "*a*a*", "*a*b*", "a*b*a", "*.*a*b"];
  const entries = locals.flatMap((local) => domains.map((domain) => local + domain));
  const emails = upTo(3, ["a", "B", "."]).flatMap((local) => [`${local}@sample.dev`, `${local}@b.sample.dev`]);
  const text = emails.join(" ");
  const wrong: string[] = [];
  let matched = 0;
  for (const entry of new Set(entries)) {
    const re = new RegExp(`^${entry.toLowerCase().split("*").map(escapeRegExp).join("[^@\\s]*")}$`, "u");
    const expected = emails.filter((email) => !re.test(email.toLowerCase()));
    matched += emails.length - expected.length;
    const flagged = found(text, { allowedEmails: [entry] }).map(([, email]) => email);
    if (flagged.join(" ") !== expected.join(" ")) wrong.push(entry);
  }
  assert.deepEqual(wrong.slice(0, 10), []);
  assert.ok(matched > 500, `${matched} matched`);
});

test("an allowed_emails entry of many wildcards matches a long address within a time limit", () => {
  const long = "a".repeat(2000);
  const start = performance.now();
  for (const local of ["*a".repeat(50) + "b", "*".repeat(100) + "b", "*aa*a".repeat(50) + "b"]) {
    const rules = { allowedEmails: [`${local}@sample.dev`] };
    assert.deepEqual(found(`${long}@sample.dev`, rules), [["email", `${long}@sample.dev`]], local);
    assert.deepEqual(found(`${long}b@sample.dev`, rules), [], local);
  }
  const took = performance.now() - start;
  assert.ok(took < 2000, `took ${Math.round(took)} ms`);
});

test("noreply addresses in commit trailers are allowed", () => {
  assert.deepEqual(
    found(
      "Co-Authored-By: Some Agent <noreply@example-ai.co>\nCo-Authored-By: Bot <no-reply@example-ci.co>\n" +
        "Signed-off-by: A <123-example@users.noreply.gitlab.com>",
    ),
    [],
  );
  assert.deepEqual(found("noreply.desk@corp.co"), [["email", "noreply.desk@corp.co"]]);
});

test("the user's own address is found whatever a repository allows", () => {
  const who = { ...identity, emails: ["Someone.Example@mail-example.co.uk", "work@example.com"] };
  const repo = { allowedEmails: ["*@*.co.uk", "*@mail-example.co.uk"] };
  assert.deepEqual(found("Mail someone.example@mail-example.co.uk or other@mail-example.co.uk", repo, who), [
    ["your email", "someone.example@mail-example.co.uk"],
  ]);
  // An address no list allows is reported as the user's own.
  assert.deepEqual(found("Mail work@mail-example.co", {}, { ...identity, emails: ["work@mail-example.co"] }), [
    ["your email", "work@mail-example.co"],
  ]);
  // The default allowlist takes in example.com, but not the user's own address there.
  assert.deepEqual(found("Mail work@example.com or other@example.com", {}, who), [["your email", "work@example.com"]]);
  assert.deepEqual(found("ＷＯＲＫ＠example.com and wo​rk@example.com", {}, who), [
    ["your email", "ＷＯＲＫ＠example.com"],
    ["your email", "wo​rk@example.com"],
  ]);
  // Only the whole address: a longer one that holds it is someone else's.
  assert.deepEqual(found("a.work@example.com and work@example.com.au and xwork@example.com", {}, who), [
    ["email", "work@example.com.au"],
  ]);
});

test("the user's own noreply address isn't checked", () => {
  const who = { ...identity, emails: ["1234+example@users.noreply.github.com", "noreply@mail-example.co"] };
  assert.deepEqual(found("Signed-off-by: Example <1234+example@users.noreply.github.com>", {}, who), [
    ["account name", "Example"],
  ]);
  assert.deepEqual(found("noreply@mail-example.co", {}, who), []);
});

test("only the user's own file allows their address, and only by naming it", () => {
  const who = { ...identity, emails: ["work@mail-example.co"] };
  const text = "Signed-off-by: A <work@mail-example.co>";
  const repo = { allowedEmails: ["work@mail-example.co"] };
  assert.deepEqual(found(text, repo, who), [["your email", "work@mail-example.co"]]);
  assert.deepEqual(found(text, { ...repo, userAllowedEmails: ["*@mail-example.co"] }, who), [
    ["your email", "work@mail-example.co"],
  ]);
  assert.deepEqual(found(text, { ...repo, userAllowedEmails: ["Work@Mail-Example.co"] }, who), []);
});

test("a name or word inside an allowed email or path isn't a finding, but a private term is", () => {
  assert.deepEqual(found("Example <1234+example@users.noreply.github.com>"), [["account name", "Example"]]);
  assert.deepEqual(found("billing@example.com and ~/.config/example-app"), []);
  assert.deepEqual(found("~/.config/example-private-project", { terms: ["example-private-project"] }), [
    ["private term", "example-private-project"],
  ]);
});

test("money and account words", () => {
  assert.deepEqual(found("The billing page"), [["money (billing)", "billing"]]);
  assert.deepEqual(found("I'm on the Max plan"), [["money (plan)", "Max plan"]]);
  assert.deepEqual(found("we upgraded our plan"), [["money (plan)", "upgraded our plan"]]);
  assert.deepEqual(found("hit the usage limits again"), [["money (usage limit)", "usage limits"]]);
  assert.deepEqual(found("cancel the subscription"), [["money (subscription)", "cancel the subscription"]]);
  assert.deepEqual(found("my monthly subscription"), [["money (subscription)", "monthly subscription"]]);
  assert.deepEqual(found("on a free subscription"), [["money (subscription)", "free subscription"]]);
  assert.deepEqual(found("check my subscription"), [["money (subscription)", "my subscription"]]);
  assert.deepEqual(found("two paid subscriptions"), [["money (subscription)", "paid subscriptions"]]);
  assert.deepEqual(found("the subscription fee went up"), [["money (subscription)", "subscription fee"]]);
  assert.deepEqual(found("its subscription renewal"), [["money (subscription)", "subscription renewal"]]);
  assert.deepEqual(found("upgrading our subscription"), [["money (subscription)", "upgrading our subscription"]]);
  assert.deepEqual(found("we cancelled the subscription"), [["money (subscription)", "cancelled the subscription"]]);
  assert.deepEqual(found("upgrading my plan"), [["money (plan)", "upgrading my plan"]]);
  assert.deepEqual(found("changing the plan"), [["money (plan)", "changing the plan"]]);
  assert.deepEqual(found("not paying for that"), [["money (payment)", "paying for"]]);
  assert.deepEqual(found("my credit card"), [["money (card)", "credit card"]]);
  assert.deepEqual(found("over our monthly budget"), [["money (budget)", "monthly budget"]]);
  assert.deepEqual(found("set a spend limit"), [["money (spending)", "spend limit"]]);
  assert.deepEqual(found("cut my spending"), [["money (spending)", "my spending"]]);
  assert.deepEqual(found("the overage charges"), [["money (usage limit)", "overage charges"]]);
  assert.deepEqual(found("out of plan quota"), [["money (usage limit)", "plan quota"]]);
});

test("amounts of money", () => {
  for (const amount of ["$20", "$1.50", "$1,200", "$ 40", "€5", "£12.99", "¥300", "15 USD", "30 dollars", "$2k"]) {
    assert.deepEqual(found(`it costs ${amount} now`), [["money (amounts)", amount]], amount);
  }
  assert.deepEqual(found("$5/month or $5 a month"), [
    ["money (amounts)", "$5"],
    ["money (amounts)", "$5"],
  ]);
});

test("dev words near money words are not money", () => {
  assert.deepEqual(
    found("Read PLAN.md and the test plan. Plan the release; run it with $1 or $2. Rate limits, 5 ms, v1.2.3."),
    [],
  );
  assert.deepEqual(
    found(
      "Keep the size budget and the error budget. Raise the disk quota and the API quota. " +
        "Spending more time on tests. Overages in the token counter. Budgets for latency.",
    ),
    [],
  );
  assert.deepEqual(
    found(
      "The subscription closes when the stream ends. Log the subscription id. Subscriptions for each topic. " +
        "A GraphQL subscription, then unsubscribe. Subscribe to the paid event.",
    ),
    [],
  );
});

test("an allowed word switches off one money word only", () => {
  const text = "billing and payments for $20";
  assert.deepEqual(found(text, { allowedWords: ["billing"] }), [
    ["money (payment)", "payments"],
    ["money (amounts)", "$20"],
  ]);
  assert.deepEqual(found(text, { allowedWords: ["payments", "amounts", "Billing"] }), []);
});

const MACHINE_DETAILS: [string, string[]][] = [
  [
    "core count",
    [
      "The run took 40 s on a\n12-core machine.", "Flaky on a 12-core machine", "Timed on the 12-core laptop",
      "On a machine with 12 cores it hangs.", "Flaky on a 12-core machine, passes in CI",
      "Passes in CI but hangs on a 12-core machine", "The test needs 40 s on a 12-core machine",
      "The machine has 12 cores.", "my laptop has 12 cores", "my laptop, an M2 Pro with 12 cores", "On my laptop (12 cores) it hangs",
      "a **12-core** machine", "a 12‑core machine", "an eight-core Mac", "a 12 core MacBook Pro",
      "a 12-core M2 Pro machine", "the author's machine has 12 CPUs", "a 12-CPU workstation", "A quick check: 12-core machine, 40 s", "Manual check with a 12-core machine", "a 12-core notebook", "Passes in CI, on a 12-core machine it hangs", "The server tests took 40 s on a 12-core machine", "a laptop with a 12-core CPU", "on a machine that has 12 cores",
      "on a 12-core, 32 GB machine", "a 12-core/32 GB laptop", "a 12-core (24-thread) desktop",
      "my laptop's core count is 12", "8 threads on an 8-core machine", "Server start takes 4 s on a 12-core machine",
      "> timed on a\n> 12-core machine", "my 12-core laptop is required",
    ],
  ],
  [
    "model year",
    [
      "measured on a 2019 MacBook Pro", "the author's 2019 iMac", "on a mid-2015 iMac", "Timed on a 2019 laptop under load", "a 2019 machine took 40 s", "my 2019 laptop still hangs", "Timed on my 2019 desktop today",
      "our 2019 laptop still hangs", "the author's 2019 laptop still hangs", "this 2019 laptop still hangs", "Timed on a 2019 notebook", "The bench needs my 2019 iMac.", "Timed on 2019 MacBook Pro", "MacBook Pro (16-inch, 2021)",
      "MacBook Air 2020", "a 2021 M1 Max laptop", "a laptop from 2019", "my laptop is from 2019",
      "Mac mini, late 2018",
    ],
  ],
  [
    "OS version",
    [
      "my machine runs macOS 14.2", "The author’s laptop is on macOS Sonoma 14.2",
      "Seen on this machine with Ubuntu 24.04", "On my Mac: Darwin 23.1.0", "the local machine, Windows 11", "my notebook runs Ubuntu 22.04",
    ],
  ],
  [
    "free disk space",
    [
      "my disk has 9 GB free", "my disk has under 9 GB free", "The check says my disk has 9 GB free",
      "The check shows this machine has 9 GB free", "It fails when my disk is 95% full", "this machine has 9 GB left", "the author's disk is 95% full",
      "my laptop has only 9 GB of free disk space", "this Mac: free disk space is 9 GB",
      "my machine is down to 9GB of disk space available",
    ],
  ],
];

for (const [detail, texts] of MACHINE_DETAILS) {
  test(`the author's machine's ${detail} is found`, () => {
    for (const text of texts) assert.deepEqual([...new Set(found(text).map(([c]) => c))], ["machine detail"], text);
  });
}

test("a requirement, a hosted computer, a chip and memory, and a word for any computer aren't machine details", () => {
  for (const text of [
    "the target: an M2 Pro with 32 GB", "Measured on an M2 Pro with 32 GB: 40 ms", "on a multi-core machine",
    "on a single-core machine", "under load", "my multi-core laptop", "requires macOS 14 or later",
    "Works on my machine, but requires macOS 14 or later", "crashes on macOS 14", "tested on macOS 14",
    "needs 2 GB free", "Needs 2 GB of free disk space", "frees 2 GB", "needs an 8-core machine",
    "at least an 8-core machine", "an 8-core machine or better", "Requires a machine with 8 cores",
    "a machine with 8 cores is required", "must run on an 8-core machine", "a 4-core CI runner",
    "a 4-core CI machine", "CI runs on a 4-core machine", "GitHub's runner is a 4-core machine",
    "a 4-core virtual machine", "a virtual machine with 4 cores", "a 4-core machine in the cloud",
    "on the CI runner, a 4-core machine, it takes 3 min", "a 4-core cloud VM", "a container with 4 cores",
    "a 32-core server", "the runner has 14 GB free", "The runner has 4 cores and passes on my machine",
    "my machine passes, the 4-core runner fails", "supports 2019 and later MacBooks",
    "supports the 2019 MacBook Pro", "the 2024 machine learning course", "On 12 March 2024 machine tests broke",
    "In 2024 laptop sales fell", "any 8-core machine", "Moves 4 core files into desktop", "Adds 3 core Mac shortcuts", "the two core desktop features",
    "Refuses to start when the local disk has less than 2 GB free", "Warns if this machine has under 2 GB free",
    "Tick this box if you use Windows 11", "This notebook runs on Ubuntu 22.04",
    "This notebook was tested on Ubuntu 22.04", "this notebook uses 4 cores",
    "A 2019 MacBook Pro is required", "Works on the 2019 MacBook Pro or later", "The 2020 MacBook Air and newer",
    "Works on the 2019 iMac or later", "The CI job runs on a 4-core machine", "The CI job gets a 4-core machine",
    "In CI, on a 4-core machine, it takes 3 min", "a 4-core GitHub Actions machine",
    "a 4-core machine (GitHub Actions)", "GitHub Actions runs on a 4-core machine",
    "Make sure this machine has 10 GB free", "Ensure this machine has 10 GB free",
    "Make sure this machine has 8 cores", "Check that the local disk has 10 GB free",
    "stops when the local disk is 95% full", "warns if the local disk is 95% full",
    "Minimum hardware: 4-core machine", "Works best on an 8-core machine", "Compatible with the 2019 MacBook Pro",
    "the 2022 computer vision model", "The 2023 Computer Science curriculum", "the 2024 box office",
    "the 2020 desktop redesign", "our PC installer targets Windows 11",
    "our desktop notifications fail on Windows 11", "this Mac-only API arrived in macOS 14",
    "this SSD driver broke in Linux 6.1", "a local disk cache keeps 2 GB free", "on 8-core machines", "uses 4 cores on a machine under load",
    "my machine had 2 GB of memory left", "my machine had 2 GB free memory", "It fails on my machine\n> tested on macOS 14", "my laptop has 32 GB", "our CI machine has 4 cores",
    "This change makes the machine faster, with macOS 14 support", "This core change uses 4 cores",
    "Fixes the core module (#12) on this machine", "12 core contributors met", "the 2024 Mac app release",
    "Reproduced on my machine. Requires macOS 14.",
  ]) {
    assert.deepEqual(found(text), [], text);
  }
});

test("long runs of numbers are read quickly", () => {
  const numbers = Array(5).fill("1234567890123456").join(" ");
  const text = `the ${numbers} 2019 ${numbers} end\n`.repeat(300);
  const started = performance.now();
  assert.deepEqual(found(text), []);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
});

test("a machine detail is reported as written, and only the user's own setting lets one through", () => {
  const text = "Slow on a\n**12-core** machine.";
  assert.deepEqual(found(text), [["machine detail", "12-core** machine"]]);
  assert.deepEqual(found(text, { allowedWords: ["12-core machine", "12-core** machine", "machine detail"] }), [
    ["machine detail", "12-core** machine"],
  ]);
  assert.deepEqual(found(text, { allowMachineDetails: true }), []);
});

test("machine details are read in time that grows with the text, whatever it repeats", () => {
  const texts = ["my" + " ".repeat(100_000), "the 2019 ".repeat(11_000), "on a 12-core machine ".repeat(5000), "\n".repeat(100_000)];
  for (const text of texts) {
    const started = performance.now();
    check(text, { identity, rules: noRules });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `${JSON.stringify(text.slice(0, 20))} repeated took ${elapsed.toFixed(0)} ms`);
  }
});

test("private terms, matched however they're written", () => {
  const rules = { terms: ["example-private-project", "Mx Example"] };
  assert.deepEqual(found("Port it from ExamplePrivateProject, as mx  example asked.", rules), [
    ["private term", "ExamplePrivateProject"],
    ["private term", "mx  example"],
  ]);
  assert.deepEqual(found("ｅｘａｍｐｌｅ-ｐｒｉｖａｔｅ-ｐｒｏｊｅｃｔ", rules), [
    ["private term", "ｅｘａｍｐｌｅ-ｐｒｉｖａｔｅ-ｐｒｏｊｅｃｔ"],
  ]);
});

test("checkTerms finds only private terms and the user's own addresses, even inside a path or an email", () => {
  const text =
    "Paid plan, ~/notes, /tmp/x and someone@corp.co\nin /Users/example/ExamplePrivateProject/x\n" +
    "and example-private-project@corp.co, to work@mail-example.co\n";
  const rules = { ...noRules, terms: ["example-private-project"] };
  const who = { ...identity, emails: ["work@mail-example.co"] };
  assert.deepEqual(
    checkTerms(text, { identity: who, rules }).map((f) => [f.category, f.line, f.column, f.text]),
    [
      ["private term", 2, 19, "ExamplePrivateProject"],
      ["private term", 3, 5, "example-private-project"],
      ["your email", 3, 41, "work@mail-example.co"],
    ],
  );
  assert.deepEqual(checkTerms(text, { identity, rules: noRules }), []);
});

test("maskTerms hides each private term however it's written, and leaves the rest of the text as it is", () => {
  const terms = ["example-private-project"];
  assert.equal(
    maskTerms("in ~/ExamplePrivateProject/x, ｅｘａ​ｍｐｌｅ-private-project and example private project.", terms),
    `in ~/${MASKED_TERM}/x, ${MASKED_TERM} and ${MASKED_TERM}.`,
  );
  const near = "example-private-projects and an example project";
  assert.equal(maskTerms(near, terms), near);
  // Terms that overlap without one holding the other are masked as one.
  assert.equal(maskTerms("in example-private-project.", ["example-private", "private-project"]), `in ${MASKED_TERM}.`);
  assert.equal(maskTerms("Saved to ~/notes", []), "Saved to ~/notes");
});

test("maskedLine shows a term's line with every term masked, and cuts a long line around it", () => {
  const terms = ["example-private-project"];
  const line = (text: string, n = 0) => {
    const finding = check(text, { identity, rules: { ...noRules, terms } }).filter((f) => f.category === "private term")[n];
    assert.ok(finding, text);
    return maskedLine(text, terms, finding.start, finding.end);
  };
  assert.equal(line("First.\nWe keep example-private-project true.\nLast."), `We keep ${MASKED_TERM} true.`);
  // Each term on the line is masked, in any spelling, not only the one found.
  assert.equal(line("Moves ExamplePrivateProject and ｅｘａｍｐｌｅ-private-project", 1), `Moves ${MASKED_TERM} and ${MASKED_TERM}`);
  // A term written across lines takes in each line it's on, so no part of it shows.
  assert.equal(line("See the Example Private\nProject notes.\nNext."), `See the ${MASKED_TERM} notes.`);
  // Another term that runs past the lines shown is masked whole, from either side.
  const edges = "Example\nprivate project, then example-private-project and example\nprivate-project.";
  assert.equal(line(edges, 1), `${MASKED_TERM}, then ${MASKED_TERM} and ${MASKED_TERM}`);
  // A long line is cut around the term, and no mask says how long the term was.
  const long = `${"a".repeat(60)} example-private-project ${"b".repeat(60)}`;
  assert.equal(line(long), `…${"a".repeat(39)} ${MASKED_TERM} ${"b".repeat(39)}…`);
  assert.equal(maskedLine("x ab y", ["ab"], 2, 4), maskedLine("x a-much-longer-term y", ["a-much-longer-term"], 2, 20));
});

test("findings report line, column and text from the original input", () => {
  const text = "first line\n  ｅｘａ\u200Bｍｐｌｅ-private-project and ~/notes\n";
  const findings = check(text, { identity, rules: { ...noRules, terms: ["example-private-project"] } });
  assert.deepEqual(
    findings.map((f) => [f.category, f.line, f.column, f.text]),
    [
      ["private term", 2, 3, "ｅｘａ\u200Bｍｐｌｅ-private-project"],
      ["home path", 2, 32, "~/notes"],
    ],
  );
  assert.equal(text.slice(findings[0]!.start, findings[0]!.end), findings[0]!.text);
});

test("columns count characters, not UTF-16 units", () => {
  const [finding] = check("😀😀 /tmp/x", { identity, rules: noRules });
  assert.equal(finding?.column, 4);
});

test("a finding inside another is reported once, as the outer one", () => {
  assert.deepEqual(found("/Users/example/example-private-project/x", { terms: ["example-private-project"] }), [
    ["home path", "/Users/example/example-private-project/x"],
  ]);
});

test("the text itself is never changed", () => {
  const text = "billing ~/notes";
  const before = text.slice();
  check(text, { identity, rules: noRules });
  assert.equal(text, before);
});

test("the check is fast enough for every commit", () => {
  const rules = { ...noRules, terms: Array.from({ length: 200 }, (_, i) => `example-term-${i}`) };
  const text = "Add the hook and its tests (#2). See ~/.config and the test plan.\n".repeat(2000);
  const started = performance.now();
  check(text, { identity, rules });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `${text.length} characters and 200 terms took ${elapsed.toFixed(0)} ms`);
});

test("the check stays fast when every line has findings", () => {
  const text = "The billing page moved to ~/notes/a, says 1+example@users.noreply.github.com.\n".repeat(2000);
  const started = performance.now();
  const findings = check(text, { identity, rules: noRules });
  const elapsed = performance.now() - started;
  assert.equal(findings.length, 4000);
  assert.deepEqual([findings[3999]!.line, findings[3999]!.column], [2000, 27]);
  assert.ok(elapsed < 1000, `${findings.length} findings took ${elapsed.toFixed(0)} ms`);
});
