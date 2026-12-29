import type { GroupRelayStopReason } from "../../../shared/group-chat";
import { GROUP_RELAY_MAX_TARGETS, GROUP_RELAY_MAX_VISITS } from "../../../shared/group-chat";
import { t } from "../../i18n";

export function relayStopMessage(reason: GroupRelayStopReason, targetName: string | null): string {
  const name = targetName?.trim() || t("another member");
  switch (reason) {
    case "fanout":
      return t("Relay stopped: this turn can dispatch to at most {{count}} members.", { count: GROUP_RELAY_MAX_TARGETS });
    case "visits":
      return t(
        "Relay to {{name}} stopped: each member can speak at most {{count}} times per relay chain, so bots don't @-mention each other in a loop. Send a new message or @{{name}} to start a new chain and continue.",
        { name, count: GROUP_RELAY_MAX_VISITS },
      );
    case "returns":
      return t("Relay to {{name}} stopped: too many replies back to the requester.", { name });
    case "depth":
      return t("Relay to {{name}} stopped: this chain reached its depth limit. Adjust it in Bot Chat settings → Group chats, or send a new message to start a new chain.", { name });
    case "takeover":
      return t("This reply may need a teammate to take over, but no safe handoff target is available. Please check who should continue.");
  }
}
