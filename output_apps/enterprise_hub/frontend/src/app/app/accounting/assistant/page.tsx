"use client";

import { MessageSquareText } from "lucide-react";

import { FinanceAssistantPanel } from "@/components/app/finance-assistant-panel";
import { PageHeader } from "@/components/app/app-ui";
import { Card, CardContent } from "@/components/ui/card";
import { useAssistantEnabled } from "@/lib/use-assistant-enabled";

/** دستیار مالی - finance assistant for the CEO (typed or spoken questions, read-only). */
export default function FinanceAssistantPage() {
  const enabled = useAssistantEnabled();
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
