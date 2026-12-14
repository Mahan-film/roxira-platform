"use client";

import { MessageSquareText } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { FinanceAssistantPanel } from "@/components/app/finance-assistant-panel";
import { PageHeader } from "@/components/app/app-ui";
import { Card, CardContent } from "@/components/ui/card";
import { useAssistantEnabled } from "@/lib/use-assistant-enabled";

/** دستیار مالی - finance assistant for the CEO (typed or spoken questions, read-only). */
export default function FinanceAssistantPage() {
  const enabled = useAssistantEnabled();
  const { can, loading: accessLoading } = useAccess();
  // Same gate as the sidebar item and the floating button; render a placeholder skeleton while loading.
  if (accessLoading) {
    return (
      <div
        aria-busy="true"
        aria-label="Loading finance assistant"
        className="min-h-[60vh] animate-pulse rounded-xl border border-border bg-muted/30"
      />
    );
  }
  if (!can("accounting", "read") || !can("assistant", "read")) {
    return (
      <p
        role="alert"
        className="rounded-xl border border-border p-4 text-sm text-muted-foreground"
        data-testid="no-access"
      >
        نقش شما به دستیار مالی دسترسی ندارد.
      </p>
    );
  }
  if (enabled === false) {
    return (
      <PageHeader
        title="دستیار مالی"
        description="دستیار هوشمند در حال حاضر فعال نیست."
        icon={<MessageSquareText className="size-6 text-primary" aria-hidden="true" />}
      />
    );
  }
  return (
    <Card className="flex min-h-[70vh] flex-1 flex-col">
      <CardContent className="flex flex-1 flex-col p-3 sm:p-4">
        <FinanceAssistantPanel variant="page" />
      </CardContent>
    </Card>
  );
}
