// Task checklist the agent can update as it works through a multi-step job.
// Mirrors Claude Code's TodoWrite: the model sends the full list each time and
// keeps one item in_progress; /todos shows the current state to the user.
import { registerTool } from "./registry";

export type TodoStatus = "pending" | "in_progress" | "completed";
export interface TodoItem {
  content: string;
  status: TodoStatus;
}

let todos: TodoItem[] = [];

export function getTodos(): TodoItem[] {
  return todos.map((t) => ({ ...t }));
}

export function clearTodos(): void {
  todos = [];
}

export function formatTodos(): string {
  if (!todos.length) return "(no todos)";
  const glyph: Record<TodoStatus, string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
  return todos.map((t, i) => `${i + 1}. ${glyph[t.status]} ${t.content}`).join("\n");
}

registerTool({
  definition: {
    type: "function",
    function: {
      name: "todo_write",
      description:
        "Create or replace the task checklist for the current work. Use it on multi-step tasks to plan and track progress: send the complete list each time, keep exactly one item in_progress while working on it, and mark items completed as soon as they are done.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "The full todo list in order",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Short imperative description of the task" },
                status: { type: "string", enum: ["pending", "in_progress", "completed"] },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
    },
  },
  async run(args: Record<string, unknown>): Promise<string> {
    const raw = Array.isArray(args.todos) ? args.todos : [];
    if (!raw.length) return "ERROR: todos must be a non-empty array of { content, status }";
    const parsed: TodoItem[] = [];
    for (const r of raw) {
      const item = (r ?? {}) as Record<string, unknown>;
      const content = String(item.content ?? "").trim();
      const status = item.status;
      if (!content) return "ERROR: every todo needs non-empty content";
      if (status !== "pending" && status !== "in_progress" && status !== "completed") {
        return "ERROR: todo status must be one of pending, in_progress, completed";
      }
      parsed.push({ content, status });
    }
    todos = parsed;
    const done = todos.filter((t) => t.status === "completed").length;
    return `Updated todo list (${done}/${todos.length} completed):\n${formatTodos()}`;
  },
});
