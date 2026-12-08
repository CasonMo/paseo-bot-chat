import { z } from "zod";
import { proposalReply } from "../../shared/proposals";
import { createProposal } from "../proposals";
import { defineTool } from "./mcp";

export const proposeSoul = defineTool({
  name: "propose_soul",
  description: "Propose new standing instructions (your Soul) for yourself. The user reviews the new text on a card and applies it. Use this when the user asks you to change your role, rules or standing instructions.",
  input: z.object({
    instructions: z.string().min(1).max(24_000).describe("The complete new standing instructions for yourself."),
  }),
  async run({ instructions }, { bot, agentId }) {
    const proposal = await createProposal({
      botId: bot.id,
      agentId,
      kind: "changes",
      data: {
        summary: "Update my standing instructions",
        changes: [{ type: "update_bot", bot: bot.id, instructions }],
        provider: "",
      },
    });
    return proposalReply(proposal.id, "the update to your standing instructions");
  },
});
