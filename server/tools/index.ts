import { readPaseoAgent } from "./agent-context";
import { askBot, checkChat, listBots } from "./bots";
import { searchChats } from "./chats";
import type { BotTool } from "./mcp";
import { remember } from "./memory";
import { cancelRoutineRun, listRoutines, proposeRoutine, runRoutine } from "./routines";
import { getSetup, proposeChanges } from "./setup";
import { proposeSkill } from "./skills";
import { proposeSoul } from "./soul";
import { showCard } from "./interactions";
import { createTask, listTasks, updateTask } from "./tasks";
import { sendExternalMessage } from "./channels";

/** Every tool the "bots" MCP server offers, in the order agents see them. */
export const BOT_TOOLS: readonly BotTool[] = [listBots, askBot, checkChat, searchChats, listTasks, createTask, updateTask, getSetup, proposeSkill, proposeRoutine, listRoutines, runRoutine, cancelRoutineRun, proposeChanges, proposeSoul, showCard, readPaseoAgent, sendExternalMessage, remember];
