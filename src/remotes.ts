// Which repositories a text goes to, as "host/owner/repo" names the user's scoped entries are matched against. A
// name that's undefined is a place that can't be told, which no entry matches, so the text is checked as usual.
import { git, remoteList, remoteUrls, urlsOf } from "./git.ts";

// Where a post goes: the repositories it names, each as "[host/]owner/repo" or a URL; or, when it names none, any
// remote of the repository it's made in ("git"), or whichever repository gh picks there ("gh").
export type Destination = { repos: string[] } | { from: "git" | "gh" };

const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443, git: 9418, ssh: 22, "git+ssh": 22, "ssh+git": 22 };

const SCHEME_URL = /^([a-z+]+):\/\/(?:[^/@%?#\\]*@)?([^/:@]+)(?::(\d+))?\/(.+)$/;
const SCP_URL = /^(?:[^/:@%?#\\]*@)?([^/:@]+):\/?(.+)$/;

// A remote URL as "host/owner/repo" in lower case, without its scheme, user part, default port or ".git". A path, or a
// URL in a form not listed here, has no name.
export function remoteName(url: string): string | undefined {
  const lower = url.toLowerCase();
  const full = SCHEME_URL.exec(lower);
  const scp = full ? null : SCP_URL.exec(lower);
  if (full && !Object.hasOwn(DEFAULT_PORTS, full[1]!)) return undefined;
  let host = full?.[2] ?? scp?.[1];
  const path = full?.[4] ?? scp?.[2];
  // One letter before the colon is a Windows drive.
  if (host === undefined || path === undefined || !/^\w[\w.-]+$/.test(host)) return undefined;
  if (full?.[3] !== undefined && Number(full[3]) !== DEFAULT_PORTS[full[1]!]) host += `:${full[3]}`;
  const parts = path.replace(/\/$/, "").replace(/\.git$/, "").split("/");
  if (parts.length < 2 || !parts.every((part) => /^[\w.~-]+$/.test(part) && !/^\.+$/.test(part))) return undefined;
  return [host, ...parts].join("/");
}

// Whether a repository is named without its host, as "owner/repo", so the host is the one gh takes by default.
export function isHostless(repo: string): boolean {
  return /^[^/]+\/[^/]+$/.test(repo);
}

function repoName(repo: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isHostless(repo)) return remoteName(`https://${env.GH_HOST || "github.com"}/${repo}`);
  return remoteName(/^[^/:@]+\/[^/]+\/[^/]+$/.test(repo) ? `https://${repo}` : repo);
}

// What a push to `url` can reach, from the name and URL git gives pre-push. A remote's tracking refs are one set
// whichever of its URLs was fetched from or pushed to, so every URL of the remote counts, and the refs say what's
// already there (`tracked`) only when those all name one repository.
export function pushTarget(
  remote: string,
  url: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { names: (string | undefined)[]; tracked: string | undefined } {
  try {
    const remotes = remoteList(cwd, env);
    if (!remotes.includes(remote)) return { names: [remoteName(url)], tracked: undefined };
    const urls = [url, ...urlsOf(remote, cwd, env)];
    const places = new Set(urls.map((u) => remoteName(u) ?? u));
    // The refs of remotes a and a/b are under one prefix, so which of the two has them isn't known.
    const nested = remotes.some((r) => r.startsWith(`${remote}/`) || remote.startsWith(`${r}/`));
    return { names: urls.map(remoteName), tracked: places.size === 1 && !nested ? remote : undefined };
  } catch {
    return { names: [], tracked: undefined };
  }
}

// Every repository a post may reach. None when git can't answer or there's no remote, which no entry matches either.
export function destinationNames(to: Destination, cwd: string, env: NodeJS.ProcessEnv): (string | undefined)[] {
  if ("repos" in to) return to.repos.map((repo) => repoName(repo, env));
  if (to.from === "gh" && env.GH_REPO) return [repoName(env.GH_REPO, env)];
  try {
    const remotes = remoteUrls(cwd, env);
    const names = [...remotes.values()].flat().map(remoteName);
    return to.from === "gh" ? [...names, ...savedDefaults(remotes, cwd, env)] : names;
  } catch {
    return [];
  }
}

// The repositories `gh repo set-default` saved: "base" for the remote it's saved on, or "owner/repo" on its host.
function savedDefaults(remotes: Map<string, string[]>, cwd: string, env: NodeJS.ProcessEnv): (string | undefined)[] {
  return git(["config", "--list", "-z"], cwd, env).split("\0").flatMap((entry) => {
    const saved = /^remote\.(.*)\.gh-resolved(?:\n(.*))?$/s.exec(entry);
    if (!saved || saved[2] === "base") return [];
    const repo = saved[2] ?? "";
    if (!isHostless(repo)) return [undefined];
    return (remotes.get(saved[1]!) ?? [""]).map((url) => {
      const host = remoteName(url)?.split("/")[0] ?? "";
      return remoteName(`https://${host}/${repo}`);
    });
  });
}
