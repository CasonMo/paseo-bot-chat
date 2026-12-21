import { t } from "../i18n";
import type { QueueError } from "./host-queue";

export function queueErrorMessage(reason: QueueError) {
  if (reason === "read") return t("Couldn't load the queue. Waiting for the host before sending.");
  if (reason === "capacity") return t("Queue storage is full. Send or remove items to save your changes.");
  return t("Couldn't save the queued messages. Retrying shortly.");
}
