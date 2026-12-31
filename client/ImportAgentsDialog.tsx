import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { GroupChat } from "../shared/bot";
import { BOT_LABEL, GROUP_CHAT_LABEL } from "../shared/bot";
import type { AgentContextSource } from "../shared/agent-context";
import { buildAgentContext, type SummarizerConfig } from "./agent-context";
import type { PaseoApi } from "./paseo";
import { errorText } from "./native";
import { Button, InputField, SheetActions } from "./panel/controls";
import { ui } from "./typography";
import { t } from "./i18n";

type Colors = PluginTheme["colors"];
const NEW_ROOM = "__new_room__";
const MAX_SOURCES = 20;

interface ProjectEntry {
  projectId: string;
  projectDisplayName: string;
  projectCustomName?: string | null;
  projectRootPath: string;
}

interface WorkspaceEntry {
  id: string;
  projectId: string;
  projectDisplayName: string;
  name?: string | null;
  title?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath: string;
}

interface AgentEntry {
  agent: {
    id: string;
    title: string | null;
    provider: string;
    model: string | null;
    cwd: string;
    workspaceId?: string;
    updatedAt: string;
    status: string;
    labels?: Record<string, string>;
    archivedAt?: string | null;
  };
}

async function listAllAgents(api: PaseoApi): Promise<AgentEntry[]> {
  const entries: AgentEntry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await api.agents.list({
      includeBackground: true,
      filter: { includeArchived: false, includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    entries.push(...(page.entries as AgentEntry[]));
    const next = page.pageInfo.nextCursor ?? undefined;
    if (!page.pageInfo.hasMore || !next) return entries;
    cursor = next;
  }
}

async function listAllWorkspaces(api: PaseoApi): Promise<WorkspaceEntry[]> {
  const entries: WorkspaceEntry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await api.workspaces.list({ includeBackground: true, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    entries.push(...(page.entries as WorkspaceEntry[]));
    const next = page.pageInfo.nextCursor ?? undefined;
    if (!page.pageInfo.hasMore || !next) return entries;
    cursor = next;
  }
}

/**
 * Picks existing Paseo agents as context sources. Their timelines are
 * summarized and sent as one seed message; no per-source bot or topic is made.
 */
export function ImportAgentsDialog({
  colors,
  api,
  rooms,
  defaultRoomId,
  summarizer,
  onClose,
  onImport,
}: {
  colors: Colors;
  api: PaseoApi | null;
  rooms: readonly GroupChat[];
  defaultRoomId: string | null;
  summarizer: SummarizerConfig | null;
  onClose(): void;
  onImport(target: { roomId: string | null; roomName: string | null }, sources: readonly AgentContextSource[]): Promise<void>;
}) {
  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [agents, setAgents] = useState<AgentEntry[]>([]);
  const [projectId, setProjectId] = useState("");
  const [roomId, setRoomId] = useState(() => (defaultRoomId && rooms.some((room) => room.id === defaultRoomId) ? defaultRoomId : rooms[0]?.id ?? NEW_ROOM));
  const [newRoomName, setNewRoomName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"select" | "review">("select");
  const [sources, setSources] = useState<AgentContextSource[]>([]);
  const [target, setTarget] = useState<{ roomId: string | null; roomName: string | null } | null>(null);

  useEffect(() => {
    if (!api) {
      setLoading(false);
      setError(t("Paseo is offline."));
      return;
    }
    let alive = true;
    void Promise.all([
      api.projects.list(),
      listAllWorkspaces(api),
      listAllAgents(api),
    ])
      .then(([projectList, workspaceList, agentList]) => {
        if (!alive) return;
        const nextProjects = projectList.projects as ProjectEntry[];
        setProjects(nextProjects);
        setWorkspaces(workspaceList);
        setAgents(agentList);
        setProjectId((current) => current || nextProjects[0]?.projectId || "");
      })
      .catch((loadError: unknown) => {
        if (alive) setError(errorText(loadError));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [api]);

  const project = projects.find((entry) => entry.projectId === projectId) ?? null;
  useEffect(() => {
    if (!newRoomName && project) setNewRoomName(project.projectCustomName || project.projectDisplayName);
  }, [newRoomName, project]);
  const projectWorkspaces = useMemo(() => workspaces.filter((entry) => entry.projectId === projectId), [projectId, workspaces]);
  const byWorkspace = useMemo(() => {
    if (!project) return new Map<string, AgentEntry[]>();
    const known = new Set(projectWorkspaces.map((entry) => entry.id));
    const grouped = new Map<string, AgentEntry[]>();
    for (const entry of agents) {
      const agent = entry.agent;
      if (agent.archivedAt || agent.labels?.[BOT_LABEL] || agent.labels?.[GROUP_CHAT_LABEL]) continue;
      const workspaceId = agent.workspaceId && known.has(agent.workspaceId) ? agent.workspaceId : null;
      if (!workspaceId && project && !agent.cwd.startsWith(project.projectRootPath)) continue;
      const key = workspaceId ?? "__project__";
      grouped.set(key, [...(grouped.get(key) ?? []), entry]);
    }
    return grouped;
  }, [agents, project, projectWorkspaces]);
  const agentCount = [...byWorkspace.values()].reduce((count, entries) => count + entries.length, 0);

  const changeProject = (next: string) => {
    setProjectId(next);
    setSelected(new Set());
    setNewRoomName("");
    setStep("select");
    setSources([]);
    setTarget(null);
  };
  const toggle = (agentId: string, on: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (!on) next.delete(agentId);
      else if (next.size < MAX_SOURCES) next.add(agentId);
      return next;
    });
    setStep("select");
    setSources([]);
    setTarget(null);
  };
  const generateSummaries = async () => {
    const createRoom = roomId === NEW_ROOM;
    if (!api || !project || (!roomId && !createRoom) || (createRoom && !newRoomName.trim()) || selected.size === 0 || busy) return;
    const chosen: { meta: Parameters<typeof buildAgentContext>[1] }[] = [];
    for (const entries of byWorkspace.values()) {
      for (const entry of entries) {
        const agent = entry.agent;
        if (!selected.has(agent.id)) continue;
        const workspace = projectWorkspaces.find((item) => item.id === agent.workspaceId);
        chosen.push({
          meta: {
            agentId: agent.id,
            title: agent.title?.trim() || agent.id,
            provider: agent.provider,
            cwd: agent.cwd,
            projectName: project.projectCustomName || project.projectDisplayName,
            workspaceName: workspace?.title || workspace?.name || "",
            updatedAt: agent.updatedAt,
          },
        });
      }
    }
    setBusy(true);
    setError(null);
    try {
      const sources: AgentContextSource[] = [];
      for (const { meta } of chosen) {
        setProgress({ done: sources.length, total: chosen.length });
        sources.push(await buildAgentContext(api, meta, summarizer));
      }
      setProgress({ done: chosen.length, total: chosen.length });
      setTarget({ roomId: createRoom ? null : roomId, roomName: createRoom ? newRoomName.trim() : null });
      setSources(sources);
      setStep("review");
    } catch (importError: unknown) {
      setError(errorText(importError));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };
  const confirmImport = async () => {
    if (!target || !sources.length || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onImport(target, sources);
    } catch (importError: unknown) {
      setError(errorText(importError));
    } finally {
      setBusy(false);
    }
  };

  if (step === "review") {
    const roomLabel = target?.roomId ? rooms.find((room) => room.id === target.roomId)?.name ?? target.roomId : target?.roomName ?? "";
    return (
      <Modal title={t("Review summaries")} open onOpenChange={(open) => !open && onClose()}>
        <Modal.Content contentContainerStyle={{ gap: 0 }}>
          <SettingsSection title={t("Review summaries")} info={t("These summaries will be sent as one message in the room.")}>
            <Text style={{ paddingHorizontal: 12, paddingBottom: 8, fontSize: ui(13), color: colors.foregroundMuted }}>{t("Target: {{room}}", { room: roomLabel })}</Text>
            {sources.map((source) => (
              <SettingsCard key={source.agentId}>
                <View style={{ padding: 12, gap: 8 }}>
                  <Text style={{ fontSize: ui(14), fontWeight: "600", color: colors.foreground }}>{source.title}</Text>
                  <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>[Source: Paseo agent {source.agentId}]</Text>
                  <Text style={{ fontSize: ui(12), color: source.summarySource === "ai" ? colors.accent : colors.statusWarning }}>{source.summarySource === "ai" ? t("AI summary") : t("Local digest (AI unavailable)")}</Text>
                  <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.foreground }}>{t("Full timeline")}</Text>
                  <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{source.summary}</Text>
                  <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.foreground }}>{t("Recent timeline")}</Text>
                  <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{source.recentSummary}</Text>
                </View>
              </SettingsCard>
            ))}
          </SettingsSection>
          {error ? <Text style={{ marginTop: 8, fontSize: ui(13), color: colors.statusDanger }}>{error}</Text> : null}
          <SheetActions>
            <Button colors={colors} variant="ghost" label={t("Back")} onPress={() => { setStep("select"); setSources([]); setTarget(null); }} />
            <Button colors={colors} variant="default" label={target?.roomId ? t("Send to room") : t("Create room & send")} loading={busy} onPress={() => void confirmImport()} />
          </SheetActions>
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <Modal title={t("Import Paseo context")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <SettingsSection title={t("Source project")}>
          <SettingsCard>
            {loading ? <Text style={{ padding: 12, fontSize: ui(14), color: colors.foregroundMuted }}>{t("Loading agents…")}</Text> : (
              <SettingsSelect
                label={t("Project")}
                value={projectId}
                options={projects.map((entry) => ({ label: entry.projectCustomName || entry.projectDisplayName, value: entry.projectId }))}
                onValueChange={changeProject}
              />
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("Agents")} info={t("Pick up to {{count}} conversations to summarize. No per-source bots or topics are created; a new room gets one main topic.", { count: MAX_SOURCES })} trailing={<Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("{{selected}}/{{max}} selected", { selected: selected.size, max: MAX_SOURCES })}</Text>}>
          {agentCount === 0 && !loading ? <Text style={{ padding: 12, fontSize: ui(14), color: colors.foregroundMuted }}>{t("No agents in this project.")}</Text> : null}
          {projectWorkspaces.map((workspace) => {
            const entries = byWorkspace.get(workspace.id) ?? [];
            if (!entries.length) return null;
            return (
              <SettingsSection key={workspace.id} title={workspace.title || workspace.name || t("Workspace")}>
                <SettingsCard>
                  {entries.map(({ agent }) => (
                    <SettingsSwitch
                      key={agent.id}
                      label={agent.title?.trim() || agent.id}
                      hint={`${agent.provider} · ${agent.status} · ${new Date(agent.updatedAt).toLocaleString()}`}
                      value={selected.has(agent.id)}
                      disabled={selected.size >= MAX_SOURCES && !selected.has(agent.id)}
                      onValueChange={(on) => toggle(agent.id, on)}
                    />
                  ))}
                </SettingsCard>
              </SettingsSection>
            );
          })}
          {(byWorkspace.get("__project__") ?? []).length ? (
            <SettingsSection title={t("Project root")}>
              <SettingsCard>
                {(byWorkspace.get("__project__") ?? []).map(({ agent }) => (
                  <SettingsSwitch
                    key={agent.id}
                    label={agent.title?.trim() || agent.id}
                    hint={`${agent.provider} · ${agent.status} · ${new Date(agent.updatedAt).toLocaleString()}`}
                    value={selected.has(agent.id)}
                    disabled={selected.size >= MAX_SOURCES && !selected.has(agent.id)}
                    onValueChange={(on) => toggle(agent.id, on)}
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          ) : null}
        </SettingsSection>

        <SettingsSection title={t("Target room")}>
          <SettingsCard>
            <SettingsSelect
              label={t("Room")}
              value={roomId}
              options={[{ label: t("New room"), value: NEW_ROOM }, ...rooms.map((room) => ({ label: room.name, value: room.id }))]}
              onValueChange={setRoomId}
            />
            {roomId === NEW_ROOM ? (
              <InputField
                key={projectId}
                colors={colors}
                label={t("Room name")}
                hint={t("Creates the room in the team you are viewing.")}
                initialValue={newRoomName}
                onChangeText={setNewRoomName}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>

        {error ? <Text style={{ marginTop: 8, fontSize: ui(13), color: colors.statusDanger }}>{error}</Text> : null}
        {progress ? <Text style={{ marginTop: 8, fontSize: ui(13), color: colors.foregroundMuted }}>{t("Generating summaries… {{done}}/{{total}}", progress)}</Text> : null}
        <SheetActions>
          <Button colors={colors} variant="ghost" label={t("Cancel")} onPress={onClose} />
          <Button
            colors={colors}
            variant="default"
            label={t("Generate summaries")}
            disabled={(roomId === NEW_ROOM && !newRoomName.trim()) || selected.size === 0}
            loading={busy}
            onPress={() => void generateSummaries()}
          />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
