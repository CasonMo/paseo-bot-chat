/** One message received from an external chat, with the platform's reply path. */
export interface ChannelInbound {
  /** Platform message id, used for de-duplication. */
  id: string;
  valid?(): boolean;
  invalidateMenu?(): void;
  /** Platform conversation id: a WeCom chat id or a Feishu chat id. */
  conversationId: string;
  text: string;
  /** User-authored text without platform attachment hints; omitted means `text` is the user's text. */
  userText?: string;
  quote?: string;
  /** Platform parent/reply message id signaling a quote; never sent to bots or Jev. */
  quoteId?: string;
  /** Images sent with the message, base64 encoded for Paseo. */
  images?: { data: string; mimeType: string }[];
  /** Shows a quick "processing" state where the platform supports it. */
  ack(): Promise<void>;
  reply(text: string): Promise<void>;
  /** Renders the current menu page as buttons when the platform supports it. */
  sendMenuCard?(menu: ChannelMenu): Promise<boolean>;
}

export interface ChannelMenu {
  kind: "chats" | "bots" | "topics";
  title: string;
  items: readonly string[];
  page: number;
  pageSize: number;
}

/** One button clicked in a platform card. */
export interface ChannelCardAction {
  revision?: string;
  valid?(): boolean;
  id: string;
  conversationId: string;
  actionKey: string;
  /** Set by the router so a platform toast can match the actual outcome. */
  ok?: boolean;
  /** Optional platform toast text when the default would misdescribe the action. */
  toast?: string;
  /** Optional platform card update, used by WeCom inside its 5-second callback window. */
  updateCard?(text: string): Promise<void>;
  /** Sends the next/previous menu page as a new card. */
  sendMenu?(menu: ChannelMenu): Promise<boolean>;
  /** Text that confirms the action to the user (a toast on Feishu, a message on WeCom). */
  ack(text: string): Promise<void>;
}
