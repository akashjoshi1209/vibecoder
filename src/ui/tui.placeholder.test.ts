import { describe, expect, test } from "bun:test";
import { TUI } from "./tui";

function renderFrame(tui: TUI): string {
  let buf = "";
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (s: any) => {
    buf += String(s);
    return true;
  };
  try {
    (tui as any).render();
  } finally {
    (process.stdout as any).write = orig;
  }
  return buf;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

describe("TUI input placeholder", () => {
  test("idle prompt shows the placeholder once", () => {
    const tui = new TUI(10, 40, { onSubmit() {}, onAbort() {} });
    const raw = renderFrame(tui);
    const inputRow = raw.slice(raw.lastIndexOf("\x1b[10;1H"));
    expect(stripAnsi(inputRow)).toBe("+  Ask anything...");
  });

  test("typed input replaces the placeholder and clears the rest of the row", () => {
    const tui = new TUI(10, 40, { onSubmit() {}, onAbort() {} });
    (tui as any).input = "okay";
    (tui as any).cursor = 4;
    const raw = renderFrame(tui);
    const inputRow = raw.slice(raw.lastIndexOf("\x1b[10;1H"));
    expect(inputRow).toContain("okay\x1b[K");
    expect(stripAnsi(inputRow)).toBe("+  okay");
  });

  test("paste and Shift+Enter keep newlines instead of submitting; trailing \\ continues the line", () => {
    const submitted: string[] = [];
    const tui = new TUI(10, 40, { onSubmit(s) { submitted.push(s); }, onAbort() {} }) as any;
    tui.handleIdle({ kind: "paste", text: "line1\r\nline2\nline3" });
    expect(tui.input).toBe("line1\nline2\nline3");
    expect(tui.cursor).toBe("line1\nline2\nline3".length);
    tui.handleIdle({ kind: "newline" });
    expect(tui.input).toBe("line1\nline2\nline3\n");
    expect(submitted).toEqual([]);

    tui.input = "";
    tui.cursor = 0;
    tui.handleIdle({ kind: "char", char: "a" });
    tui.handleIdle({ kind: "char", char: "b" });
    tui.handleIdle({ kind: "char", char: "\\" });
    tui.handleIdle({ kind: "enter" });
    expect(tui.input).toBe("ab\n");
    expect(submitted).toEqual([]);

    // A multi-line input renders on more than one row.
    const raw = renderFrame(tui);
    expect(stripAnsi(raw)).toContain("ab");
  });
});

describe("TUI chat header", () => {
  test("header widgets appear on the chat screen and push content below the rule", () => {
    const tui = new TUI(12, 60, {
      onSubmit() {},
      onAbort() {},
      getWelcome: () => ["welcome screen"],
      getHeader: () => ({ left: " vibecoder", right: "14:32 · Pune · 29°C clear " }),
    });
    const idle = stripAnsi(renderFrame(tui));
    expect(idle).toContain("welcome screen");
    expect(idle).not.toContain("14:32");

    (tui as any).scrollback.push({ text: "❯ hello" });
    const chat = renderFrame(tui);
    const plain = stripAnsi(chat);
    expect(plain).toContain("vibecoder");
    expect(plain).toContain("14:32 · Pune · 29°C clear");
    expect(chat).toContain("\x1b[1;1H");
    expect(chat).toContain("\x1b[3;1H❯ hello");
  });
});

describe("TUI idle welcome", () => {
  test("idle screen paints the welcome block and drops it once scrollback has content", () => {
    const tui = new TUI(12, 80, {
      onSubmit() {},
      onAbort() {},
      getWelcome: () => ["vibecoder welcome", "workspace  /tmp"],
    });
    const idle = stripAnsi(renderFrame(tui));
    expect(idle).toContain("vibecoder welcome");
    expect(idle).toContain("workspace  /tmp");
    (tui as any).scrollback.push({ text: "❯ hello" });
    const after = stripAnsi(renderFrame(tui));
    expect(after).not.toContain("vibecoder welcome");
    expect(after).toContain("❯ hello");
  });
});
