import { filterEnv } from "../permissions";
import type { ToolContext } from "./registry";

/** Environment for tool-owned child processes; credentials require explicit opt-in. */
export function childEnv(ctx: ToolContext, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...filterEnv(process.env as Record<string, string | undefined>, ctx.permissions),
    ...extra,
  };
}
