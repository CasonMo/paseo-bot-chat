import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The CLI call that changes an existing agent's operational mode. */
export function agentModeArgs(agentId: string, modeId: string, home: string | undefined): string[] {
  return [...(home ? ["--home", home] : []), "agent", "mode", agentId, modeId];
}

function errorText(error: unknown): string {
  const detail = error as { stderr?: string; stdout?: string; message?: string };
  return (detail.stderr || detail.stdout || detail.message || String(error)).trim().slice(0, 2000);
}

/**
 * The public plugin API has no way to change a running agent's mode, so use
 * the CLI's `agent mode` command against the same daemon.
 */
export async function setAgentMode(input: { agentId: string; modeId: string }): Promise<{ ok: boolean; error: string | null }> {
  const binaries = [process.env.PASEO_CLI, "/Applications/Paseo.app/Contents/Resources/bin/paseo", "paseo"].filter((bin): bin is string => !!bin);
  const args = agentModeArgs(input.agentId, input.modeId, process.env.PASEO_HOME);
  let failure: unknown = null;
  for (const binary of binaries) {
    try {
      await run(binary, args, { timeout: 20_000, maxBuffer: 1_000_000 });
      return { ok: true, error: null };
    } catch (error) {
      failure = error;
      if ((error as { code?: string }).code === "ENOENT") continue;
      break;
    }
  }
  return { ok: false, error: failure ? errorText(failure) : "The Paseo CLI was not found." };
}
