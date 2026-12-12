"use client";

import { useEffect } from "react";
import { discardDeletedGist } from "../lib/offline-library";
import { removeRecentlyViewedGist } from "../lib/recent-viewed";

export default function NotFound() {
  useEffect(() => {
    const id = /^\/([A-Za-z0-9]{16,64})$/.exec(window.location.pathname)?.[1];
    if (!id) return;
    removeRecentlyViewedGist(id);
    void discardDeletedGist(id).catch(() => {});
  }, []);

  return (
    <main className="not-found" aria-label="Not found">
      <h1>404</h1>
      <p>Not found</p>
    </main>
  );
}
