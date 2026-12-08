import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getProposal } from "../server/proposals";
import { proposeSoul } from "../server/tools/soul";
import { describeChange } from "../shared/changes";
import { makeBot } from "./helpers";

const previousHome = process.env.PASEO_HOME;
let home: string;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  home = await mkdtemp(join(temporary, "paseo-propose-soul-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("propose soul tool", () => {
  it("creates a self-update proposal for standing instructions", async () => {
    const bot = makeBot({ id: "bot-1" });
    const reply = await proposeSoul.run({ instructions: "Be concise." }, { bot, agentId: "chat-1" } as never);
    const id = /Proposal (p-[a-z0-9]+)/.exec(reply)?.[1];
    expect(id).toBeTruthy();
    const proposal = await getProposal(id!);
    expect(proposal).toMatchObject({ botId: "bot-1", agentId: "chat-1", status: "pending", kind: "changes" });
    expect(proposal?.kind === "changes" ? proposal.data.changes[0] : null).toMatchObject({ type: "update_bot", bot: "bot-1", instructions: "Be concise." });
    const change = proposal?.kind === "changes" ? proposal.data.changes[0] : null;
    expect(change ? describeChange(change) : "").toContain("Be concise.");
  });
});
