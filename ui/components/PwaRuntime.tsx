"use client";

import { useEffect, useLayoutEffect } from "react";
import { bindListenQueueAccount } from "../lib/listen-queue";
import {
  initializeOfflineLibrary,
  reconcileIfStale,
  reconcileOfflineLibrary
} from "../lib/offline-library";
import { syncThemeColor } from "../lib/theme-color";
import { registerServiceWorker } from "../lib/web-push";

export function PwaRuntime({ accountMarker }: { accountMarker: string | null }) {
  // Bind the cached order before playlist subscriptions and effects run.
  useLayoutEffect(() => {
    if (accountMarker) bindListenQueueAccount(accountMarker);
  }, [accountMarker]);

  useEffect(() => {
    let active = true;

    void registerServiceWorker()
      .then(() => (active ? initializeOfflineLibrary(accountMarker) : undefined))
      .catch(() => undefined);

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") {
        void reconcileIfStale();
        void navigator.clearAppBadge?.().catch(() => undefined);
      }
    }

    function handleOnline() {
      void reconcileOfflineLibrary();
    }

    void navigator.clearAppBadge?.().catch(() => undefined);
    syncThemeColor();
    const themeObserver = new MutationObserver(syncThemeColor);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"]
    });
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    return () => {
      active = false;
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnline);
    };
  }, [accountMarker]);

  return null;
}
