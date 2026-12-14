"use client";

import { useState } from "react";
import { MessageSquareText } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { FinanceAssistantPanel } from "@/components/app/finance-assistant-panel";
import { FINANCE_ASSISTANT_HREF } from "@/lib/nav-menu";
import { useAssistantEnabled } from "@/lib/use-assistant-enabled";
import { cn } from "@/lib/utils";

/**
 * Floating button that opens the finance assistant as a bottom sheet (phone) or a corner panel (desktop).
 * Hidden when the assistant is off, when the user cannot read accounting, and on the assistant page itself.
 * The panel stays mounted after the first open so the conversation survives closing the sheet.
 */
export function FinanceAssistantFab({ pathname }: { pathname: string }) {
  const enabled = useAssistantEnabled() === true;
  const { can } = useAccess();
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);

  if (!enabled || !can("accounting", "read") || !can("assistant", "read") || pathname.startsWith(FINANCE_ASSISTANT_HREF)) {
    return null;
  }

  const toggle = (next: boolean) => {
    setOpen(next);
    if (next) setEverOpened(true);
  };

  return (
    <>
      {everOpened && (
        <div
          role="dialog"
          aria-label="Finance assistant"
          aria-hidden={!open}
          data-testid="finance-assistant-drawer"
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 h-[85dvh] flex-col rounded-t-2xl border border-border bg-background shadow-2xl sm:inset-x-auto sm:bottom-20 sm:end-4 sm:h-[34rem] sm:w-[26rem] sm:rounded-2xl",
            open ? "flex" : "hidden",
          )}
        >
          <FinanceAssistantPanel variant="drawer" onClose={() => toggle(false)} />
        </div>
      )}
      {!open && (
        <button
          type="button"
          data-testid="finance-assistant-fab"
          aria-label="دستیار مالی / Finance assistant"
          onClick={() => toggle(true)}
          className="fixed bottom-4 end-4 z-40 inline-flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MessageSquareText className="size-5" aria-hidden="true" />
        </button>
      )}
    </>
  );
}
