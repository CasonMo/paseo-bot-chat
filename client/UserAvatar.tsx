import { createContext, useContext, type ReactNode } from "react";
import { Image } from "react-native";
import type { BotListUi } from "../shared/bot";
import { USER_ART } from "./user-art";

const UserAvatarContext = createContext<BotListUi["userAvatar"]>("1");

/** Applies the host's selected portrait to private and group message rows. */
export function UserAvatarProvider({ value, children }: { value: BotListUi["userAvatar"]; children: ReactNode }) {
  return <UserAvatarContext.Provider value={value}>{children}</UserAvatarContext.Provider>;
}

export function UserAvatar({ size }: { size: number }) {
  const selected = useContext(UserAvatarContext);
  return (
    <Image
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      accessibilityIgnoresInvertColors
      source={{ uri: USER_ART[Number(selected) - 1]! }}
      resizeMode="contain"
      style={{ width: size, height: size }}
    />
  );
}
