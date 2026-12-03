import { Markdown as PaseoMarkdown } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import { stripMarkdownRules } from "../shared/text";

interface MarkdownProps {
  text: string;
}

/** Keep callers compatible while Paseo owns typography, selection, code and links. */
export const Markdown = memo(function Markdown({ text }: MarkdownProps) {
  const cleaned = useMemo(() => stripMarkdownRules(text), [text]);
  return <PaseoMarkdown>{cleaned}</PaseoMarkdown>;
});
