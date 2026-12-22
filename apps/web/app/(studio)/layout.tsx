"use client";

import type { ReactNode } from "react";

import { SessionProvider } from "@/components/session";

/** Studio uses the whole window: same session guard as the rest of the app, without its sidebar and page margins. */
export default function StudioLayout({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}
