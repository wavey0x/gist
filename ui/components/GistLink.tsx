"use client";

import Link from "next/link";
import { useEffect, useRef, type ReactNode } from "react";

type GistLinkProps = { href: string; className: string; children: ReactNode };

function canPrefetch() {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return navigator.onLine && !connection?.saveData;
}

export function GistLink({ href, className, children }: GistLinkProps) {
  const timer = useRef<number | undefined>(undefined);

  function cancel() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }

  function schedule() {
    if (timer.current !== undefined || !canPrefetch()) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (!canPrefetch()) return;
      // Warm reusable reader code, never the mutable article. Even a partial
      // route prefetch can read the article to generate page metadata.
      void Promise.all([import("./SavedGistPreview"), import("./GistViewer")])
        .catch(() => undefined);
    }, 80);
  }

  useEffect(() => cancel, [href]);

  return (
    <Link
      href={href}
      className={className}
      prefetch={false}
      onPointerEnter={event => {
        if (event.pointerType === "mouse" && !event.buttons) schedule();
      }}
      onFocus={event => {
        if (event.currentTarget.matches(":focus-visible")) schedule();
      }}
      onBlur={cancel}
      onPointerLeave={cancel}
      onPointerDown={cancel}
      onDragStart={cancel}
    >
      {children}
    </Link>
  );
}
