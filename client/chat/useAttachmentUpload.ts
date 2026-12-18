import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { newAttachmentId, normalizeMimeType, preflightFile, type ComposerAttachment } from "../../shared/attachments";
import { uploadRpc } from "../../shared/rpc";
import { t } from "../i18n";
import { errorText } from "../native";
import { decodeUtf8, type FileHandle } from "../web";

export interface AttachmentUploadOptions {
  /** The bot whose folder stores uploaded files; null blocks non-inline files. */
  botId: string | null;
  canUpload: boolean;
  /** Where an accepted attachment goes: composer state, a draft store, or a queue. */
  onAdd: (attachment: ComposerAttachment) => void | Promise<void>;
  /** A draft still being created must not take attachments yet. */
  blocked?: boolean;
  blockedMessage?: string;
  /** Holds a draft-creation lease until every file settles. */
  onStart?: () => () => void;
  onError?: (message: string) => void;
}

/** Read, classify and upload composer attachments once for every composer. */
export function useAttachmentUpload(options: AttachmentUploadOptions) {
  const upload = useRpc(uploadRpc);
  const toast = useToast();
  const latest = useRef(options);
  latest.current = options;
  const [pending, setPending] = useState<{ id: string; name: string }[]>([]);

  const addFiles = async (files: readonly FileHandle[]) => {
    const current = latest.current;
    const report = current.onError ?? ((message: string) => toast.error(message));
    if (current.blocked) {
      if (files.length) report(current.blockedMessage ?? t("This chat is not ready for attachments yet."));
      return;
    }
    if (!files.length) return;

    const accepted: { file: FileHandle; kind: ComposerAttachment["kind"]; mimeType: string; pendingId: string }[] = [];
    for (const file of files) {
      const mimeType = normalizeMimeType(file.mimeType) || "application/octet-stream";
      // Size limits are checked before any bytes are read.
      const { kind, reason } = preflightFile(file.name, mimeType, file.size, current.canUpload);
      if (reason) {
        report(t("{{name}}: {{error}}", { name: file.name, error: t(reason) }));
        continue;
      }
      accepted.push({ file, kind, mimeType, pendingId: newAttachmentId() });
    }
    if (!accepted.length) return;

    const release = current.onStart?.() ?? (() => {});
    setPending((entries) => [...entries, ...accepted.map((entry) => ({ id: entry.pendingId, name: entry.file.name }))]);
    try {
      for (const { file, kind, mimeType, pendingId } of accepted) {
        try {
          const base64 = await file.readBase64();
          let attachment: ComposerAttachment;
          if (kind === "image") attachment = { kind, id: newAttachmentId(), name: file.name, mimeType, size: file.size, data: base64 };
          else if (kind === "text") attachment = { kind, id: newAttachmentId(), name: file.name, size: file.size, text: decodeUtf8(base64) };
          else {
            if (!current.botId) throw new Error(t("Only bots on this host can store files."));
            const stored = await upload({ botId: current.botId, fileName: file.name, dataBase64: base64 }).catch((error) => {
              throw new Error(t("Failed to upload file: {{error}}", { error: errorText(error) }));
            });
            attachment = { kind, id: newAttachmentId(), name: file.name, mimeType, size: stored.size, path: stored.path };
          }
          await current.onAdd(attachment);
        } catch (error) {
          const reason = error instanceof Error ? t(error.message) : errorText(error);
          report(t("{{name}}: {{error}}", { name: file.name, error: reason }));
        } finally {
          setPending((entries) => entries.filter((entry) => entry.id !== pendingId));
        }
      }
    } finally {
      release();
    }
  };

  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  return { pending, addFiles, addFilesRef };
}
