import { usePaseo, useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { deviceStorage } from "../../../shared/device-storage";
import { DeviceStore } from "../../device-store";
import { readWebStorage, writeWebStorage } from "../../web";

// The public plugin API retains one Paseo object per installation across surfaces.
// Each host installation keeps a separate, device-only draft document.
const stores = new WeakMap<object, DeviceStore>();

export function useDeviceStorage(): DeviceStore {
  const paseo = usePaseo();
  const settings = useSettings(deviceStorage);
  const toast = useToast();
  let store = stores.get(paseo);
  if (!store) {
    store = new DeviceStore(
      (key) => key.startsWith("@paseo-bot-chat:") ? readWebStorage(key) : null,
      (key, value) => { if (key.startsWith("@paseo-bot-chat:")) writeWebStorage(key, value); },
    );
    stores.set(paseo, store);
  }
  const current = store;
  useEffect(() => current.subscribe(() => { const error = current.takeError(); if (error) toast.error(error); }), [current, toast]);
  useEffect(() => { current.update(settings); }, [current, settings]);
  return current;
}
