"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

type GistLinkProps = { href: string; className: string; children: ReactNode };

function canPrefetch() {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return navigator.onLine && !connection?.saveData;
}

export function GistLink({ href, className, children }: GistLinkProps) {
  const timer = useRef<number | undefined>(undefined);
  const [intent, setIntent] = useState<string | null>(null);

  function cancel() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }

  function schedule() {
    if (timer.current !== undefined || !canPrefetch()) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (canPrefetch()) setIntent(href);
    }, 80);
  }

  useEffect(() => cancel, [href]);

  // Next deduplicates full route loads by URL across both lists. Keep the
  // link out of the viewport prefetch queue until the reader pauses on it.
  return (
    <Link
      href={href}
      className={className}
      prefetch={intent === href}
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
