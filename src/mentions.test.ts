import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeMention, expandAtMentions } from "./mentions";

let dir = "";
function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "vc-mentions-"));
  return dir;
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("expandAtMentions", () => {
  test("attaches a file's content and leaves plain prompts untouched", () => {
    const w = workspace();
    writeFileSync(join(w, "notes.txt"), "hello from notes");
    const out = expandAtMentions("please read @notes.txt", w);
    expect(out.attached).toEqual(["notes.txt"]);
    expect(out.missing).toEqual([]);
    expect(out.text).toContain("please read @notes.txt");
    expect(out.text).toContain("hello from notes");

    const plain = expandAtMentions("mail me at a@b.com", w);
    expect(plain.attached).toEqual([]);
    expect(plain.text).toBe("mail me at a@b.com");
  });

  test("lists a directory and reports missing paths", () => {
    const w = workspace();
    mkdirSync(join(w, "src"));
    writeFileSync(join(w, "src", "a.ts"), "x");
    const out = expandAtMentions("look at @src and @nope.txt", w);
    expect(out.attached).toEqual(["src"]);
    expect(out.missing).toEqual(["nope.txt"]);
    expect(out.text).toContain("### @src (directory)");
    expect(out.text).toContain("a.ts");
    expect(out.text).toContain("not found");
  });

  test("dedupes repeated mentions of the same path", () => {
    const w = workspace();
    writeFileSync(join(w, "a.txt"), "alpha");
    const out = expandAtMentions("@a.txt and @a.txt again", w);
    expect(out.attached).toEqual(["a.txt"]);
    expect(out.text.split("alpha").length - 1).toBe(1);
  });
});

describe("completeMention", () => {
  test("suggests directories first with a trailing slash and filters by prefix", () => {
    const w = workspace();
    mkdirSync(join(w, "src"));
    writeFileSync(join(w, "package.json"), "{}");
    writeFileSync(join(w, "README.md"), "x");
    expect(completeMention(w, "@").map((m) => m.value)).toEqual(["@src/", "@package.json", "@README.md"]);
    expect(completeMention(w, "@pa").map((m) => m.value)).toEqual(["@package.json"]);
    expect(completeMention(w, "@src/")).toEqual([]);
  });
});
