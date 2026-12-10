import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocalUrl } from "./git.ts";

test("a remote URL is on this machine only when it's a file:// URL with no host or a plain path", () => {
  for (const url of [
    "/srv/example.git",
    "../example.git",
    "example.git",
    "./a:b",
    "file:///srv/example.git",
    "FILE:///srv/example.git",
    "file://localhost/srv/example.git",
  ]) {
    assert.equal(isLocalUrl(url, "linux"), true, url);
  }
  for (const url of [
    "https://example.com/example.git",
    "http://example.com/example.git",
    "ssh://example.com/example.git",
    "git://example.com/example.git",
    "git@example.com:example/example.git",
    "example.com:example.git",
    "host-alias:example.git",
    "ext::ssh example.com %S example.git",
    "transport::https://example.com/x",
    "file://example.com/srv/example.git",
    "file:////example.com/share/example.git",
    "//example.com/share/example.git",
    "\\\\example.com\\share\\example.git",
    "C:/example.git",
    "",
    " ",
  ]) {
    assert.equal(isLocalUrl(url, "linux"), false, url);
  }
  // A drive letter is a path on Windows, where a backslash also separates folders.
  assert.equal(isLocalUrl("C:\\work\\example.git", "win32"), true);
  assert.equal(isLocalUrl("C:/work/example.git", "win32"), true);
  assert.equal(isLocalUrl("..\\a:b", "win32"), true);
  assert.equal(isLocalUrl("\\\\example.com\\share\\example.git", "win32"), false);
  assert.equal(isLocalUrl("git@example.com:example.git", "win32"), false);
});
