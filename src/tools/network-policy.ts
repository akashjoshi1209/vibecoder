import { auditDecision, decide } from "../permissions";
import type { ToolContext } from "./registry";

/** Apply the shared network permission to a built-in network-capable tool. */
export function networkDenied(ctx: ToolContext, tool: string, target?: string): string | null {
  const reason = target ? `${tool} contacting ${target}` : `${tool} uses the network`;
  const decision = auditDecision({
    ...decide({ domain: "network.tool", perms: ctx.permissions, reason }),
    tool,
  });
  return decision.action === "deny"
    ? `BLOCKED (network deny): ${reason}. Set permissions.network to "allow" to permit it.`
    : null;
}
