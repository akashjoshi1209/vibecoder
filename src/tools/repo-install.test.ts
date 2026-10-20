// repo_install's pure logic: input normalization (GitHub shorthands, https and
// SSH URLs) and project-type detection from manifests. The clone/install paths
// run real git/package managers — exercised in the E2E, not here.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRepoInput, detectRecipe } from "./repo-install";

describe("normalizeRepoInput", () => {
  test("owner/repo shorthand becomes a GitHub clone URL", () => {
    expect(normalizeRepoInput("expressjs/express")).toEqual({
      url: "https://github.com/expressjs/express.git",
      name: "express",
    });
  });

  test("https URL keeps its host and gains .git", () => {
    expect(normalizeRepoInput("https://github.com/akashjoshi1209/vibecoder")).toEqual({
      url: "https://github.com/akashjoshi1209/vibecoder.git",
      name: "vibecoder",
    });
  });

  test("https URL with .git and trailing slash is not double-suffixed", () => {
    expect(normalizeRepoInput("https://gitlab.com/g/gitlab.git/")).toEqual({
      url: "https://gitlab.com/g/gitlab.git",
      name: "gitlab",
    });
  });

  test("SSH scp-style URL maps to https", () => {
    expect(normalizeRepoInput("git@github.com:owner/repo.git")).toEqual({
      url: "https://github.com/owner/repo.git",
      name: "repo",
    });
  });

  test("bare names and garbage are rejected with guidance, not guessed", () => {
    const bare = normalizeRepoInput("express");
    const empty = normalizeRepoInput("");
    const noScheme = normalizeRepoInput("github.com/expressjs/express");
    expect("error" in bare && bare.error).toContain("owner/repo");
    expect("error" in empty).toBe(true);
    expect("error" in noScheme && noScheme.error).toContain("owner/repo");
  });
});

describe("detectRecipe", () => {
  let dir: string;
  const mk = (): string => {
    dir = mkdtempSync(join(tmpdir(), "vc-repo-"));
    return dir;
  };

  test("node project: npm runner, dev-script run hint", () => {
    const d = mk();
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    const r = detectRecipe(d);
    expect(r.kind).toBe("node");
    // npm.cmd on Windows (bare "npm" fails to spawn there), npm elsewhere.
    const expectedNpm = process.platform === "win32"
      ? join(process.env.NODE_PATH?.trim() || "C:\\Program Files\\nodejs", "npm.cmd")
      : "npm";
    expect(r.installCmd![0]).toBe(expectedNpm);
    expect(r.installCmd![1]).toBe("install");
    expect(r.runHint).toContain("npm run dev");
  });

  test("node project with bun.lock uses bun install and prefers start", () => {
    const d = mk();
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
    writeFileSync(join(d, "bun.lock"), "{}");
    const r = detectRecipe(d);
    const isBun = r.installCmd![0].toLowerCase().endsWith(".exe") && r.installCmd![0].toLowerCase().includes("bun");
    expect(r.installCmd![0]).toBe(isBun ? r.installCmd![0] : "bun");
    expect(r.installCmd![1]).toBe("install");
    expect(r.runHint).toContain("npm start");
  });

  test("python project with requirements.txt", () => {
    const d = mk();
    writeFileSync(join(d, "requirements.txt"), "flask\n");
    const r = detectRecipe(d);
    expect(r.kind).toBe("python");
    expect(r.installCmd).not.toBeNull();
    expect(r.installLabel).toContain("venv");
  });

  test("rust, go, unknown", () => {
    let d = mk();
    writeFileSync(join(d, "Cargo.toml"), "[package]\nname='x'\n");
    expect(detectRecipe(d).kind).toBe("rust");
    d = mk();
    writeFileSync(join(d, "go.mod"), "module x\n");
    expect(detectRecipe(d).kind).toBe("go");
    d = mk();
    expect(detectRecipe(d).kind).toBe("unknown");
  });
});
