import { escapeRegExp, fold, type Folded, originalSpan, termPattern, wordPattern } from "./normalize.ts";

export const KINDS = ["commit", "issue", "pr", "comment", "review"] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_NAMES: Record<Kind, string> = {
  commit: "this commit message",
  issue: "this issue",
  pr: "this pull request",
  comment: "this comment",
  review: "this review",
};

export type Category =
  | "home path"
  | "temp folder"
  | "account name"
  | "machine name"
  | "email"
  | "your email"
  | "money"
  | "machine detail"
  | "private term";

// Who is running the check, on which machine. The CLI reads it from the OS; tests make it up.
export interface Identity {
  user: string;
  home: string;
  host: string;
  tempDirs: string[];
  // The user's own addresses, as git's user.email gives them.
  emails: string[];
}

export interface Rules {
  terms: string[];
  allowedWords: string[];
  allowedEmails: string[];
  allowedPaths: string[];
  // From the user's own file only.
  allowedNames: string[];
  // The user's own allowed_emails, the only ones that can allow one of their own addresses.
  userAllowedEmails: string[];
  // The user's own allow_machine_details, which switches that check off.
  allowMachineDetails: boolean;
}

export interface CheckOptions {
  kind?: Kind;
  identity: Identity;
  rules: Rules;
}

export interface Finding {
  category: Category;
  // The money word that matched, as `allowed_words` names it.
  word?: string;
  line: number;
  column: number;
  text: string;
  start: number;
  end: number;
}

interface Span {
  category: Category;
  word?: string;
  start: number;
  end: number;
}

export const DEFAULT_ALLOWED_EMAILS = [
  "*@users.noreply.github.com",
  "noreply@github.com",
  "git@github.com",
  "noreply@*",
  "no-reply@*",
  "*@users.noreply.gitlab.com",
  "*@example.com",
  "*@example.org",
  "*@example.net",
  "*@*.example",
  "*@*.test",
  "*@*.invalid",
];

// Generic places under the home folder that say nothing about the person.
export const DEFAULT_ALLOWED_PATHS = [
  "~/.config",
  "~/.local",
  "~/.cache",
  "~/.ssh",
  "~/.gitconfig",
  "~/.npmrc",
  "~/.bashrc",
  "~/.bash_profile",
  "~/.zshrc",
  "~/.profile",
];

// Account and machine names too generic to flag.
const GENERIC_NAMES = new Set(
  [
    "admin", "app", "dev", "ec2-user", "guest", "localhost", "node", "nobody", "root", "runner", "ubuntu", "user",
    "vagrant",
  ].map(nameKey),
);

// Machine names a system or an installer sets, and words for the kind or model of computer. A word someone might pick
// as a name stays out, since a chosen name can say who they are; the user's own allowed_names takes in those. These
// never apply to the account name, which is often the person's own name, and some of these are given names.
const DEFAULT_MACHINE_NAMES = new Set(
  [
    "Mac", "MacBook", "MacBook-Air", "MacBook-Pro", "Mac-mini", "Mac-Pro", "Mac-Studio", "iMac", "iMac-Pro",
    "computer", "desktop", "laptop", "notebook", "workstation", "server",
    "raspberrypi", "penguin", "steamdeck", "debian", "fedora", "kali", "archiso", "manjaro", "pop-os", "nixos",
    "docker-desktop",
  ].map(nameKey),
);

// A name as it's compared with the lists above: folded, without separators, and without the number a system adds
// to tell two machines apart, as in "MacBook-Pro-2".
function nameKey(name: string): string {
  return fold(name.replace(/[-_ ]\d+$/, "")).text.replace(/[^\p{L}\p{N}]+/gu, "");
}

const TEMP_FOLDERS = ["/tmp", "/var/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

// Money and accounts, over folded text. Each entry is [word, pattern]; `allowed_words` switches off a word.
// A word that's also ordinary dev language (subscription, plan, tier, budget, quota) counts only beside a money word.
const MONEY: [string, string][] = [
  ["billing", "billing|billed"],
  ["invoice", "invoices?|invoiced"],
  ["payment", "payments?|(?:pay|paid|paying) for|pay as you go|pay-as-you-go"],
  [
    "subscription",
    "(?:my|monthly|annual|yearly|weekly|free|paid|premium|pro|business|enterprise|trial) subscriptions?" +
      "|subscriptions? (?:fees?|prices?|pricing|costs?|charges?|renewals?|payments?|billing|plans?|tiers?)" +
      "|(?:(?:upgrad|downgrad)(?:e|es|ed|ing)|cancel(?:s|led|ling|ed|ing)?|renew(?:s|ed|ing)?)" +
      " (?:my|our|the|your|a|their) subscriptions?",
  ],
  [
    "spending",
    "spend(?:ing)? (?:limits?|caps?|alerts?)|spending money" +
      "|(?:my|our|their|monthly|annual|yearly|personal|household|cloud) spending",
  ],
  ["budget", "(?:my|our|monthly|annual|yearly|weekly|personal|household|money|cash|spending) budgets?"],
  [
    "plan",
    "(?:free|paid|pro|max|plus|team|business|enterprise|premium|pricing|billing|monthly|annual|yearly) plans?" +
      "|(?:(?:upgrad|downgrad|chang)(?:e|es|ed|ing)|cancel(?:s|led|ling|ed|ing)?) (?:my|our|the|your|a|their) plan",
  ],
  ["tier", "(?:free|paid|pro|premium) tiers?"],
  ["pricing", "pricing"],
  [
    "usage limit",
    "usage (?:limits?|caps?|quotas?)|overage (?:charges?|fees?|costs?|pricing)" +
      "|(?:billing|plan|paid|subscription|account) quotas?",
  ],
  ["card", "credit cards?|debit cards?|bank accounts?|bank statements?"],
  ["refund", "refunds?|refunded|chargebacks?"],
  ["trial", "free trials?|trial period"],
];

// Amounts of money. A "$" before a single digit is left alone, since "$1" is usually a shell argument.
const AMOUNT =
  /(?<![\p{L}\p{N}$])(?:\$\s?(?:\d{1,3}(?:,\d{3})+|\d{2,}|\d(?=[.,]\d|\s?(?:k|m|bn)(?![\p{L}])|\s?(?:\/|a |per )))|[€£¥₹]\s?\d)[\d,]*(?:\.\d+)?(?:\s?(?:k|m|bn)(?![\p{L}]))?|(?<![\p{L}\p{N}.])\d[\d,]*(?:\.\d+)?\s?(?:usd|eur|gbp|dollars?|euros?|bucks)(?![\p{L}])/gu;

// A hardware detail of the author's machine: its core count, model year, OS version or free disk space. The number
// alone never counts, since most are a requirement or a CI runner's. All over folded text, one sentence at a time.
// In these sources a space stands for a run of whitespace and Markdown emphasis.
function phrase(source: string, flags = "gu"): RegExp {
  return new RegExp(source.replaceAll(" ", "(?:[\\s*_`]+)"), flags);
}
const START = "(?<![\\p{L}\\p{N}.])";
const END = "(?![\\p{L}\\p{N}])";
const COUNT =
  "(?:\\d{1,3}|dual|quad|hexa?|octa?|deca|two|four|six|eight|ten|twelve|fourteen|sixteen|twenty|twenty-four|thirty-two)";
const YEAR = "(?:(?:early|mid|late)[-\\s]?)?(?:19[89]|20[0-4])\\d(?![\\p{L}\\p{N}]|[-/]\\d)";
const MAC = "(?:macbook(?: pro| air)?|imac(?: pro)?|mac (?:mini|studio|pro)|mac)";
const GENERIC = "(?:machine|computer|laptop|desktop|notebook|workstation|pc|box|thinkpad|chromebook)";
// A word after "machine" or "disk" that makes it describe something else, as in "machine learning" or "disk cache".
const NOT_NOUN =
  END + "(?![-\\s](?:learning|code|translation|readable|apps?|applications?|clients?|versions?|releases?|builds?|environments?|" +
  "os|ports?|users?|names?|types?|images?|plots?|installers?|notifications?|drivers?|cache|formats?|letters?|check|bugs?|" +
  "vision|science|office|only)(?![\\p{L}\\p{N}]))";
// One computer, never the plural, which is about any of them.
const COMPUTER = `(?:${MAC}|${GENERIC})${NOT_NOUN}`;
// A year before a plain word for a computer is as often another thing's ("the 2024 box office"), so what follows has
// to end the phrase or go on about the computer.
const DATED =
  `(?:${MAC}${NOT_NOUN}|${GENERIC}${END}(?=[\\s*_\`]*(?:$|[^\\p{L}\\p{N}\\s*_\`-]|(?:with|without|that|which|is|was|has|had|having|` +
  "runs?|ran|running|takes?|took|needs?|needed|hangs?|hung|fails?|failed|crashe[sd]|gets?|got|gives?|gave|and|or|but|as|at|by|" +
  `for|from|in|it|on|than|the|to|under|when|where|while|will|can|because|since|so|after|before|during)${END})))`;
// What can stand between "my" or a year and the computer.
const DESCRIBED =
  "(?:(?:own|old|older|new|work|home|personal|main|dev|development|local|test|linux|windows|apple|intel|amd|arm|silicon|" +
  "pro|max|ultra|gaming|(?=[^\\s*_`]{0,15}\\d)[^\\s*_`]{1,31}) ){0,5}";
// "this box" is as often a checkbox, and "this notebook" a Jupyter one.
const OWNED_BY =
  `${START}(?:my|our|(?:author|maintainer|reviewer)['’]s|this(?! (?:box|notebook))|the (?:local|dev|development|test)|a local)`;
const OWNER = phrase(
  `${OWNED_BY} ` +
    `${DESCRIBED}(?:${COMPUTER}|(?:disk|drive|ssd)${NOT_NOUN})`,
);

// What can stand between a core count and the rest: "12-core, 32 GB machine", "12-core (24-thread) desktop".
const BESIDE = "(?: ?\\([^()\\n]{1,30}\\) |,? | ?/ ?)";

// Details that name their computer, so they count with no owner.
const ON_COMPUTER = [
  // With a space, "core" may be a plain adjective ("3 core Mac shortcuts"), so less may stand between.
  `${START}${COUNT}[-‐–]?(?:core|cpu)${BESIDE}(?:(?!(?:on|in|of|the|an?|and|per|for|to|with|is|was)${END})[\\p{L}\\p{N}.'’/-]{1,20} ){0,3}?${COMPUTER}`,
  `${START}${COUNT} (?:core|cpu)${BESIDE}${DESCRIBED}${COMPUTER}(?! (?:shortcuts?|features?|tests?|files?|settings?|commands?|modules?))`,
  `${START}${COMPUTER}(?:,? (?:(?:that|which) )?(?:with|has|had|having) (?:only |just |an? )?| ?\\(|, )${COUNT}[-\\s](?:[\\p{L}]{1,12} )?(?:cores?|cpus?)${END}`,
  `(?:${START}(?:an?|the|one)|(?<=\\p{L})['’]s) ${DESCRIBED}${YEAR} ${DESCRIBED}${DATED}`,
  `${OWNED_BY} ${DESCRIBED}${YEAR} ${DESCRIBED}${COMPUTER}`,
  `${START}${YEAR} ${DESCRIBED}(?:macbook(?: pro| air)?|imac(?: pro)?|mac (?:mini|studio|pro))${END}`,
  `${START}${COMPUTER}(?: ?\\(| from (?:the )?)(?:\\d\\d[-\\s]?inch,? )?${YEAR}`,
  `${START}(?:macbook(?: pro| air)?|imac(?: pro)?|mac (?:mini|studio|pro)),? (?:\\d\\d[-\\s]?inch,? )?${YEAR}`,
].map((source) => phrase(source));

const SIZE = "\\d[\\d,.]{0,12}\\s?(?:[kmgt]i?b|g|gigs?|gigabytes?|terabytes?|%)";
const NOT_MEMORY = "(?! (?:of )?(?:ram|memory|vram|heap))";
// Details that count only in a sentence that names the author's own machine.
const OWNED = [
  `${START}${COUNT}[-‐–\\s](?:[\\p{L}]{1,12} )?(?:cores?|cpus?)${END}`,
  `${START}core count(?: is| was| of|:)? \\d{1,3}${END}`,
  `${START}(?:is|was|dates)(?: bought| made)? (?:from|in|an?) ${YEAR}`,
  `${START}(?:mac ?os(?: x)?|os x|darwin|windows|linux|ubuntu|debian|fedora)` +
    "(?: (?:version|kernel|release|home|pro|big sur|monterey|ventura|sonoma|sequoia|tahoe))* v?\\d+(?:\\.\\d+)*" + END,
  `${START}${SIZE} (?:of )?(?:disk |storage )?(?:space )?(?:is |was )?(?:free|left|remaining|available)${END}${NOT_MEMORY}`,
  `${START}free (?:disk )?(?:space )?(?:is |was |of |: ?)?${SIZE}`,
  `${START}(?:disk|drive|ssd) (?:is |was )?(?:at )?\\d{1,3}\\s?% (?:full|used)${END}`,
].map((source) => phrase(source));

// A computer that isn't the author's.
const HOSTED =
  `(?:(?:ci|github actions)(?: (?:jobs?|builds?|suite|workflows?|pipeline|checks?|tests?))?|runners?|vms?|virtual|containers?|docker|servers?|cloud|hosted|instances?|ec2|aws|gcp|azure)${END}`;
const HOSTED_INSIDE = phrase(START + HOSTED, "u");
const HOSTED_BEFORE = phrase(
  // "In CI, on a" starts the sentence; "passes in CI, on a" may go on to another computer.
  `(?:^[^\\p{L}\\p{N}]{0,10}(?:in|on) ${HOSTED}, on |${START}${HOSTED}(?:['’]s)?(?: ?[,(:] ?| (?:(?:is|was|has|had|uses|used|gives|gets|on|(?:is|was) on|` +
    `(?:runs?|ran|running)(?: [\\p{L}\\p{N}'’-]{1,20}){0,3} on) )?))(?:(?:an?|the|only|just) )*${DESCRIBED}$`,
  "u",
);
const HOSTED_AFTER = phrase(
  `^(?: ?\\((?:(?:an?|the|our|github(?:['’]s)?) )*${HOSTED}\\)|` +
    ` (?:(?:in|on|from|at|of|as|an?|the|our|github(?:['’]s|-hosted)?|self-hosted|large|small|build|linux|arm|macos|ubuntu) ){0,4}${HOSTED})`,
  "u",
);
// A requirement, or a word for any computer. "needs 40 s on" one isn't: the "on" ends what the requirement is about.
const REQUIRED_BEFORE = phrase(
  `${START}(?:(?:needs?|requires?|requiring|required|requirements?|recommends?|recommended|supports?|supporting|minimum(?: hardware)?|at least|must|should|ensures?|make sure(?: that)?|check that|compatible with):? ` +
    "(?:(?!(?:on|in)[\\s*_`])[\\p{L}\\p{N}'’.-]{1,20} ){0,4}(?:(?:run|running) on (?:(?:an?|the) )?)?" +
    "|(?:supported|works? best|runs? best) on (?:(?:an?|the) )?|(?:any|every|each) " +
    // A threshold the program checks. Without the "if", "my disk has under 9 GB free" says what the disk has.
    "|(?:if|when|whenever|unless|until|warns?|refuses?|fails?|stops?) (?:[^\\s*_`]{1,30} ){0,8}" +
    "(?:(?:less|fewer|more) than|under|below|over|above) |(?:if|when|whenever|unless|until) (?:the local|this) )$",
  "u",
);
const REQUIRED_AFTER = phrase(
  `^(?:\\+| (?:or|and) (?:more|better|later|newer|above|up|higher|larger|bigger|faster|greater)${END}` +
    `| (?:(?:is|are) needed|(?:(?:is|are) )?(?:required|recommended|minimum))${END})`,
  "u",
);

// Where a sentence ends: its punctuation, a blank line, or the start of a list item, a quote, a heading or a table row.
// A single line break doesn't end one, since Markdown and commit messages wrap.
const SENTENCE_END = /[.!?;](?=\s)|\n(?=[^\S\n]*(?:\n|[-*+>#|]|\d+[.)]\s))/g;

const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

const PATH_TAIL = "[^\\s'\"`<>()\\[\\]{}|,;]*";
const TRAILING_PUNCTUATION = /[.,:;!?]+$/;

export function check(input: string, options: CheckOptions): Finding[] {
  const { identity, rules } = options;
  const folded = fold(input);
  const allowedWords = new Set(rules.allowedWords.map((w) => collapse(fold(w).text)));
  const allowedPaths = allowedFolders([...DEFAULT_ALLOWED_PATHS, ...rules.allowedPaths]);
  const allowedEmails = [...DEFAULT_ALLOWED_EMAILS, ...rules.allowedEmails];

  const spans: Span[] = [];
  // Text that's fine to post: an allowed email or path. A name or word inside it isn't a finding either.
  const allowed: [number, number][] = [];

  for (const prefix of homePrefixes(identity)) {
    const re = new RegExp(`(?<![\\w.-])${escapeRegExp(prefix)}(?![\\w.-])${PATH_TAIL}`, "gi");
    for (const m of input.matchAll(re)) spans.push(pathSpan("home path", m));
  }

  const tilde = new RegExp(`(?<![\\w~/.$-])(?:~|\\$HOME|\\$\\{HOME\\}|%USERPROFILE%)([\\\\/]${PATH_TAIL})`, "g");
  for (const m of input.matchAll(tilde)) {
    const span = pathSpan("home path", m);
    const path = canonicalPath("~" + input.slice(m.index + m[0].length - m[1]!.length, span.end));
    if (path.written === "~" || isAllowedPath(path, allowedPaths)) allowed.push([span.start, span.end]);
    else spans.push(span);
  }

  const temps = [...TEMP_FOLDERS, ...identity.tempDirs.map(trimSlash).filter((d) => d.length > 1)];
  for (const prefix of new Set(temps)) {
    const re = new RegExp(`(?<![\\w.~/$%-])${escapeRegExp(prefix)}(?![\\w.-])${PATH_TAIL}`, "g");
    for (const m of input.matchAll(re)) {
      const span = pathSpan("temp folder", m);
      if (isAllowedPath(canonicalPath(input.slice(span.start, span.end)), allowedPaths)) {
        allowed.push([span.start, span.end]);
      } else spans.push(span);
    }
  }

  for (const m of input.matchAll(EMAIL)) {
    const email = m[0].toLowerCase();
    const span: Span = { category: "email", start: m.index, end: m.index + m[0].length };
    if (allowedEmails.some((entry) => matchesEmail(entry, email))) allowed.push([span.start, span.end]);
    else spans.push(span);
  }

  const names: [Category, string][] = [
    ["account name", identity.user],
    ["machine name", identity.host.split(".")[0] ?? ""],
  ];
  // Only the user's own file can allow a name: naming it in a repository would post it.
  const allowedNames = new Set(rules.allowedNames.map(nameKey));
  for (const [category, name] of names) {
    const key = nameKey(name);
    if (name.length < 3 || GENERIC_NAMES.has(key) || allowedNames.has(key)) continue;
    if (category === "machine name" && DEFAULT_MACHINE_NAMES.has(key)) continue;
    const re = termPattern(name);
    if (re) spans.push(...foldedSpans(folded, re, category));
  }

  for (const [word, source] of MONEY) {
    if (allowedWords.has(word)) continue;
    spans.push(...foldedSpans(folded, wordPattern(source), "money", allowedWords, word));
  }
  if (!allowedWords.has("amounts")) spans.push(...foldedSpans(folded, AMOUNT, "money", allowedWords, "amounts"));

  // Private terms and the user's own addresses are never allowed by a repository, wherever they appear. They come
  // first, so the user's address is reported as theirs rather than as an email outside the allowlist.
  // Nor can a repository allow a detail of the machine.
  const machine = rules.allowMachineDetails ? [] : machineSpans(folded);
  const shown = [...neverAllowed(folded, options), ...machine, ...outsideAllowed(spans, allowed)];

  return toFindings(input, outermost(shown));
}

// Only the private terms and the user's own addresses, for text whose other findings are the repository's own
// business, such as an exempt file's added lines. A term inside a path or an email is found here, where check
// reports the wider span.
export function checkTerms(input: string, options: CheckOptions): Finding[] {
  return toFindings(input, outermost(neverAllowed(fold(input), options)));
}

function neverAllowed(folded: Folded, { identity, rules }: CheckOptions): Span[] {
  return [...termSpans(folded, rules.terms), ...ownEmailSpans(folded, identity.emails, rules.userAllowedEmails)];
}

function termSpans(folded: Folded, terms: string[]): Span[] {
  return terms.flatMap((term) => {
    const re = termPattern(term);
    return re ? foldedSpans(folded, re, "private term") : [];
  });
}

function machineSpans(folded: Folded): Span[] {
  const spans: Span[] = [];
  const read = (from: number, to: number) => {
    // No detail fits in less, and a text of blank lines has a great many.
    if (to - from < 5) return;
    const sentence = folded.text.slice(from, to);
    const add = (start: number, end: number) => {
      const [s, e] = originalSpan(folded, from + start, from + end);
      spans.push({ category: "machine detail", start: s, end: e });
    };
    const owners = [...sentence.matchAll(OWNER)].map((m) => [m.index, m.index + m[0].length] as const);
    // Whether what's around a detail says it's a requirement, or a hosted computer's.
    const elsewhere = (start: number, end: number) => {
      const before = sentence.slice(Math.max(0, start - 150), start);
      const after = sentence.slice(end, end + 100);
      return (
        HOSTED_INSIDE.test(sentence.slice(start, end)) || HOSTED_BEFORE.test(before) || HOSTED_AFTER.test(after) ||
        REQUIRED_BEFORE.test(before) || REQUIRED_AFTER.test(after)
      );
    };
    for (const re of ON_COMPUTER) {
      for (const m of sentence.matchAll(re)) {
        const [start, end] = [m.index, m.index + m[0].length];
        // "my 12-core laptop" is the author's whatever is said about it; "this machine" may be any reader's.
        if (owners.some(([s, e]) => s < end && start < e && !/^(?:this|the|a)\s/.test(sentence.slice(s, e))) || !elsewhere(start, end)) add(start, end);
      }
    }
    if (owners.length === 0) return;
    for (const re of OWNED) {
      for (const m of sentence.matchAll(re)) {
        if (!elsewhere(m.index, m.index + m[0].length)) add(m.index, m.index + m[0].length);
      }
    }
  };
  let from = 0;
  for (const m of folded.text.matchAll(SENTENCE_END)) {
    read(from, m.index);
    from = m.index + 1;
  }
  read(from, folded.text.length);
  return spans;
}

export const MASKED_TERM = "[private term]";

// The text with every private term in it replaced, matched as the check matches them. It's for what second-read
// itself prints into an agent's session, never for the text being checked.
export function maskTerms(input: string, terms: string[]): string {
  let out = input;
  for (const [start, end] of termRanges(input, terms).reverse()) out = out.slice(0, start) + MASKED_TERM + out.slice(end);
  return out;
}

// Whether a private term is in a text, matched as the check matches them.
export function hasTerm(input: string, terms: string[]): boolean {
  return termRanges(input, terms).length > 0;
}

// Whether a private term is on any line the span from `start` to `end` is on. A column there is counted past the
// term's own letters, so it would tell how long the term is.
export function onTermLine(input: string, terms: string[], start: number, end: number): boolean {
  const from = input.lastIndexOf("\n", start - 1) + 1;
  const to = input.indexOf("\n", end) < 0 ? input.length : input.indexOf("\n", end);
  return termRanges(input, terms).some(([s, e]) => s <= to && e >= from);
}

// Where the private terms are in a text, in order. Terms that overlap are one range, so no part of either is left
// between two masks.
function termRanges(input: string, terms: string[]): [number, number][] {
  const merged: [number, number][] = [];
  for (const { start, end } of termSpans(fold(input), terms).sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// How much of a line is shown on each side of a finding.
const CONTEXT = 40;

// The lines a private term's finding is on, with every term masked, for a report that mustn't print one: the writer
// sees which words to change. Terms are found in the whole text, so one that runs past the lines shown is masked
// whole, never cut in two. A long line is cut around the finding, with "…" where it was cut.
export function maskedLine(input: string, terms: string[], start: number, end: number): string {
  const from = input.lastIndexOf("\n", start - 1) + 1;
  const to = input.indexOf("\n", end) < 0 ? input.length : input.indexOf("\n", end);
  // The lines, masked, and where the finding sits in them.
  let out = "";
  let at = from;
  let found: [number, number] | undefined;
  for (const [s, e] of termRanges(input, terms)) {
    if (e <= from || s >= to) continue;
    out += input.slice(at, s);
    if (found === undefined && s <= start && e >= end) found = [out.length, out.length + MASKED_TERM.length];
    out += MASKED_TERM;
    at = e;
  }
  out += input.slice(at, to);
  // A finding that isn't a term is shown with its whole line.
  found ??= [0, out.length];
  const head = Math.max(0, found[0] - CONTEXT);
  const tail = Math.min(out.length, found[1] + CONTEXT);
  return `${head > 0 ? "…" : ""}${out.slice(head, tail)}${tail < out.length ? "…" : ""}`;
}

// The user's own addresses, whatever a repository allows: a pattern there such as "*@*.co.uk" or "*@gmail.com"
// takes in theirs too. A noreply address is made to be posted. The user's own file allows one only by naming it
// exactly, since a pattern there is for other people's addresses.
function ownEmailSpans(folded: Folded, emails: string[], userAllowed: string[]): Span[] {
  const allowed = new Set(userAllowed.map((e) => fold(e).text));
  const own = new Set(emails.map((e) => fold(e.trim()).text).filter((e) => !isNoreply(e) && !allowed.has(e)));
  if (own.size === 0) return [];
  const spans: Span[] = [];
  for (const m of folded.text.matchAll(EMAIL)) {
    if (!own.has(m[0])) continue;
    const [start, end] = originalSpan(folded, m.index, m.index + m[0].length);
    spans.push({ category: "your email", start, end });
  }
  return spans;
}

const NOREPLY_DOMAINS = ["users.noreply.github.com", "users.noreply.gitlab.com"];

function isNoreply(email: string): boolean {
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  return local === "noreply" || local === "no-reply" || NOREPLY_DOMAINS.includes(email.slice(at + 1));
}

// An allowed path that takes in the whole home folder or a whole temp folder, which leaves that check nothing to do:
// "~" in any spelling, a temp folder's root, or a folder above one, such as "/var", ".." resolved. An entry whose ".."
// climbs above "~" or the root counts too.
export function isBlanketPath(path: string): boolean {
  const { resolved } = canonicalPath(path);
  return resolved === undefined || ["~", ...TEMP_FOLDERS].some((root) => isInside(root, resolved));
}

// An allowed email pattern with no fixed domain: "*@*", "someone@*", "*@*.com". The domain must be written out,
// or be "*." and then one with a dot in it, as in "*@*.example.org". A pattern with no "@" matches no email.
export function isBlanketEmail(glob: string): boolean {
  const at = glob.lastIndexOf("@");
  if (at < 0) return false;
  const domain = glob.slice(at + 1);
  return domain.includes("*") && !/^\*\.[^*.]+(?:\.[^*.]+)+$/.test(domain);
}

function homePrefixes(identity: Identity): Set<string> {
  const prefixes = new Set<string>();
  const home = trimSlash(identity.home);
  if (home.length > 1) {
    prefixes.add(home);
    prefixes.add(home.replaceAll("\\", "/"));
  }
  if (identity.user) {
    for (const p of ["/Users/", "/home/", "C:\\Users\\", "C:/Users/"]) prefixes.add(p + identity.user);
  }
  return prefixes;
}

function pathSpan(category: Category, m: RegExpExecArray | RegExpMatchArray): Span {
  // A path that ends in a "." or ".." segment keeps it, in either slash: it's part of the path, not the sentence's
  // punctuation. Only what follows it is trimmed.
  const text = /^(.*[\\/]\.\.?)[.,:;!?]*$/.exec(m[0])?.[1] ?? m[0].replace(TRAILING_PUNCTUATION, "");
  return { category, start: m.index!, end: m.index! + text.length };
}

function foldedSpans(folded: Folded, re: RegExp, category: Category, allowed?: Set<string>, word?: string): Span[] {
  const spans: Span[] = [];
  for (const m of folded.text.matchAll(re)) {
    if (m[0].length === 0) continue;
    if (allowed?.has(collapse(m[0]))) continue;
    const [start, end] = originalSpan(folded, m.index, m.index + m[0].length);
    spans.push(word === undefined ? { category, start, end } : { category, word, start, end });
  }
  return spans;
}

// Keeps a span only when no other span contains it, so a path isn't also reported for the account name in it.
function outermost(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Span[] = [];
  let reach = -1;
  for (const s of sorted) {
    if (s.end <= reach) continue;
    kept.push(s);
    reach = s.end;
  }
  return kept;
}

function outsideAllowed(spans: Span[], allowed: [number, number][]): Span[] {
  if (allowed.length === 0) return spans;
  const sortedAllowed = [...allowed].sort((a, b) => a[0] - b[0]);
  const kept: Span[] = [];
  let next = 0;
  let reach = -1;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    while (next < sortedAllowed.length && sortedAllowed[next]![0] <= s.start) {
      reach = Math.max(reach, sortedAllowed[next]![1]);
      next++;
    }
    if (s.end > reach) kept.push(s);
  }
  return kept;
}

// Spans arrive sorted by start, so line and column are counted in one pass over the input.
function toFindings(input: string, spans: Span[]): Finding[] {
  let i = 0;
  let line = 1;
  let column = 1;
  return spans.map((s) => {
    while (i < s.start) {
      const code = input.codePointAt(i)!;
      if (code === 0x0a) {
        line++;
        column = 1;
      } else column++;
      i += code > 0xffff ? 2 : 1;
    }
    const finding: Finding = {
      category: s.category,
      line,
      column,
      text: input.slice(s.start, s.end),
      start: s.start,
      end: s.end,
    };
    if (s.word !== undefined) finding.word = s.word;
    return finding;
  });
}

// A path in one spelling, as it's matched against `allowed_paths`: forward slashes, "~" for the home folder in any
// spelling, and no "." segment, repeated slash or trailing slash. `written` keeps each ".." where it was written;
// `resolved` is the path it names, with each ".." taking off the segment before it, and undefined when a ".." climbs
// above the first segment ("~", or the root).
interface CanonicalPath {
  written: string;
  resolved: string | undefined;
}

function canonicalPath(path: string): CanonicalPath {
  const [first = "", ...rest] = path
    .replaceAll("\\", "/")
    .replace(/^(?:\$HOME|\$\{HOME\}|%USERPROFILE%)(?=\/|$)/, "~")
    .split("/");
  const written: string[] = [];
  const resolved: string[] = [];
  let climbed = false;
  for (const segment of rest) {
    if (segment === "" || segment === ".") continue;
    written.push(segment);
    if (segment !== "..") resolved.push(segment);
    else if (resolved.length > 0) resolved.pop();
    else climbed = true;
  }
  const join = (segments: string[]) => [first, ...segments].join("/") || "/";
  return { written: join(written), resolved: climbed ? undefined : join(resolved) };
}

// A path is allowed by an entry when the path as written and the path it names are both inside that entry, so a ".."
// never takes a path out of the allowed folder it was written under.
function isAllowedPath(path: CanonicalPath, allowed: string[]): boolean {
  const { written, resolved } = path;
  return resolved !== undefined && allowed.some((a) => isInside(written, a) && isInside(resolved, a));
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : folder + "/");
}

// The allowed folders, resolved. An entry whose ".." climbs above its first segment names no folder, and allows
// nothing.
function allowedFolders(entries: string[]): string[] {
  return entries.flatMap((entry) => canonicalPath(entry).resolved ?? []);
}

// Whether an `allowed_emails` entry takes in an address, given in lower case. "*" is any run of characters on its own
// side of the "@", which an address has one of.
function matchesEmail(entry: string, email: string): boolean {
  const globs = entry.toLowerCase().split("@");
  const sides = email.split("@");
  return globs.length === sides.length && globs.every((glob, i) => matchesStars(glob, sides[i]!));
}

// Matches a glob whose only wildcard is "*". Each piece between two is taken where it's first found, which leaves the
// most text for the rest, so none is tried again further on and the text is read through once.
export function matchesStars(glob: string, text: string): boolean {
  const [first = "", ...pieces] = glob.split("*");
  const last = pieces.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const piece of pieces) {
    const found = text.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

function collapse(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}
