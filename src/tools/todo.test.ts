import { describe, expect, test, afterEach } from "bun:test";
import { executeTool } from "./registry";
import { clearTodos, formatTodos, getTodos } from "./todo";

const ctx = { cwd: process.cwd() };

afterEach(() => clearTodos());

describe("todo_write", () => {
  test("stores the list and formats progress", async () => {
    const res = await executeTool(
      "todo_write",
      {
        todos: [
          { content: "read code", status: "completed" },
          { content: "fix bug", status: "in_progress" },
          { content: "run tests", status: "pending" },
        ],
      },
      ctx,
    );
    expect(res).toContain("1/3 completed");
    expect(formatTodos()).toBe("1. [x] read code\n2. [~] fix bug\n3. [ ] run tests");
    expect(getTodos().length).toBe(3);
  });

  test("rejects empty lists and invalid statuses without clobbering", async () => {
    await executeTool("todo_write", { todos: [{ content: "keep", status: "pending" }] }, ctx);
    expect(await executeTool("todo_write", { todos: [] }, ctx)).toContain("ERROR");
    expect(await executeTool("todo_write", { todos: [{ content: "x", status: "done" }] }, ctx)).toContain("ERROR");
    expect(await executeTool("todo_write", { todos: [{ content: " ", status: "pending" }] }, ctx)).toContain("ERROR");
    expect(getTodos()).toEqual([{ content: "keep", status: "pending" }]);
  });

  test("getTodos returns copies", async () => {
    await executeTool("todo_write", { todos: [{ content: "a", status: "pending" }] }, ctx);
    getTodos()[0].content = "mutated";
    expect(getTodos()[0].content).toBe("a");
  });
});
