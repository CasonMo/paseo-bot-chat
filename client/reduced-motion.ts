import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";

/** Follows the operating system without preventing navigation or status updates. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    const browser = globalThis as unknown as { matchMedia?: (query: string) => { matches: boolean } };
    return Platform.OS === "web" ? browser.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false : false;
  });
  useEffect(() => {
    if (Platform.OS === "web") {
      const browser = globalThis as unknown as { matchMedia?: (query: string) => { matches: boolean; addEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void; removeEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void } };
      const media = browser.matchMedia?.("(prefers-reduced-motion: reduce)");
      if (!media) return;
      const change = (event: { matches: boolean }) => setReduced(event.matches);
      setReduced(media.matches);
      media.addEventListener?.("change", change);
      return () => media.removeEventListener?.("change", change);
    }
    let active = true;
    if (!AccessibilityInfo) return;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => { if (active) setReduced(value); }).catch(() => {});
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => { active = false; subscription.remove(); };
  }, []);
  return reduced;
}
