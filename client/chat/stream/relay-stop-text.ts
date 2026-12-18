import type { GroupRelayStopReason } from "../../../shared/group-chat";
import { GROUP_RELAY_MAX_TARGETS } from "../../../shared/group-chat";
import { t } from "../../i18n";

export function relayStopMessage(reason: GroupRelayStopReason, targetName: string | null): string {
  const name = targetName?.trim() || t("another member");
  switch (reason) {
    case "fanout":
      return t("Relay stopped: this turn can dispatch to at most {{count}} members.", { count: GROUP_RELAY_MAX_TARGETS });
    case "visits":
      return t("Relay to {{name}} stopped: this member reached the speaking limit for this chain.", { name });
    case "returns":
      return t("Relay to {{name}} stopped: too many replies back to the requester.", { name });
    case "depth":
      return t("Relay to {{name}} stopped: this chain is too deep.", { name });
  }
}
