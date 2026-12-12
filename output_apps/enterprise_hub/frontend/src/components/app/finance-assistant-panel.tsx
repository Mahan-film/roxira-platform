"use client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Loader2, Mic, SendHorizontal, Square, X } from "lucide-react";

import { ErrorNotice, loadErrorMessage } from "@/components/app/app-ui";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  askFinanceAssistant,
  fetchFinanceContext,
  transcribeFinanceVoice,
} from "@/lib/api/finance-assistant-client";
import { FINANCE_UI, directionOf, formatFinanceCell } from "@/lib/finance-assistant-ui";
import { useVoiceRecorder, type VoiceRecorderError } from "@/lib/use-voice-recorder";
import { cn } from "@/lib/utils";
import type {
  FinanceContext,
  FinanceLanguage,
  FinanceMeta,
  FinanceTable,
} from "@/types/finance-assistant";

interface FinanceEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  tables?: FinanceTable[];
  meta?: FinanceMeta[];
}

function nextEntryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `entry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Earlier turns sent with each question (the backend keeps at most 10). */
const HISTORY_LIMIT = 10;
/** The recording stops by itself after this long; the server also caps the upload size. */
const DEFAULT_VOICE_SECONDS = 60;

function MetaLine({
  meta,
  labels,
}: {
  meta: FinanceMeta;
  labels: { period: string; asOf: string };
}) {
  return (
    <p data-testid="finance-meta" className="mt-2 text-xs text-muted-foreground">
      {meta.period && (
        <span>
          {labels.period}: <span dir="ltr">{meta.period.from} .. {meta.period.to}</span>
          {" · "}
        </span>
      )}
      {meta.asOf && (
        <span>
          {labels.asOf}: <span dir="ltr">{meta.asOf}</span>
        </span>
      )}
      {meta.note && <span> · {meta.note}</span>}
    </p>
  );
}

function ResultTable({ table, locale }: { table: FinanceTable; locale: string }) {
  return (
    <div className="mt-2 max-w-full overflow-x-auto rounded-lg border border-border bg-background/60">
      <table data-testid="finance-table" className="w-full min-w-[16rem] border-collapse text-xs">
        <thead>
          <tr className="border-b border-border text-muted-foreground">
            {table.columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={cn("px-2.5 py-1.5 font-bold", column.kind === "text" ? "text-start" : "text-end")}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, index) => (
            <tr key={index} className="border-b border-border/50 last:border-0">
              {table.columns.map((column) => (
                <td
                  key={column.key}
                  className={cn(
                    "px-2.5 py-1.5",
                    column.kind === "text" ? "text-start" : "text-end tabular-nums",
                  )}
                >
                  {formatFinanceCell(row[column.key] ?? null, column.kind, table.currency, locale)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Finance assistant chat (typed or spoken). Language, direction and currency come from the country
 * pack of the company via GET .../finance/context, so a German company gets an LTR German panel and the
 * default pack an RTL Persian one. The assistant is read-only; nothing here writes data.
 */
export function FinanceAssistantPanel({
  variant = "page",
  onClose,
}: {
  variant?: "page" | "drawer";
  onClose?: () => void;
}) {
  const [context, setContext] = useState<FinanceContext | null>(null);
  const [contextFailed, setContextFailed] = useState(false);
  const [entries, setEntries] = useState<FinanceEntry[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const language: FinanceLanguage = context?.language ?? "fa";
  const direction = context?.direction ?? directionOf(language);
  const locale = context?.numberLocale ?? "fa-IR";
  const ui = FINANCE_UI[language];
  const busy = pending || transcribing;

  useEffect(() => {
    const controller = new AbortController();
    fetchFinanceContext(controller.signal)
      .then((loaded) => {
        setContext(loaded);
        setContextFailed(false);
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        setContextFailed(true);
        setError(loadErrorMessage(caught));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries, pending, transcribing]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy || contextFailed) return;
    const history = entries.slice(-HISTORY_LIMIT).map(({ role, content }) => ({ role, content }));
    setEntries((current) => [...current, { id: nextEntryId(), role: "user", content: message }]);
    setInput("");
    setError(null);
    setPending(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const response = await askFinanceAssistant({ message, history }, controller.signal);
      setContext((current) =>
        current
          ? current
          : {
              enabled: true,
              voiceAvailable: true,
              language: response.language,
              direction: response.direction,
              currency: response.currency,
              numberLocale: response.numberLocale,
              voiceMaxBytes: 0,
              voiceMaxSeconds: DEFAULT_VOICE_SECONDS,
            },
      );
      setEntries((current) => [
        ...current,
        { id: nextEntryId(), role: "assistant", content: response.answer, tables: response.tables, meta: response.meta },
      ]);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(loadErrorMessage(caught));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setPending(false);
    }
  };

  const voiceError = (code: VoiceRecorderError) => {
    setError(code === "unsupported" ? ui.micUnsupported : code === "denied" ? ui.micDenied : ui.micFailed);
  };

  const recorder = useVoiceRecorder({
    maxSeconds: context?.voiceMaxSeconds ?? DEFAULT_VOICE_SECONDS,
    onError: voiceError,
    onComplete: (file) => {
      setError(null);
      setTranscribing(true);
      const controller = new AbortController();
      abortRef.current = controller;
      transcribeFinanceVoice(file, language, controller.signal)
        .then((result) => {
          setTranscribing(false);
          void send(result.text); // the transcript is sent as the question
        })
        .catch((caught) => {
          setTranscribing(false);
          if (controller.signal.aborted) return;
          setError(caught instanceof Error && caught.message ? loadErrorMessage(caught) : ui.micFailed);
        });
    },
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send(input);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(input);
    }
  };

  return (
    <section
      dir={direction}
      lang={language}
      data-testid="finance-assistant-panel"
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col gap-3",
        variant === "drawer" ? "h-full p-3" : "min-h-[60vh]",
      )}
    >
      <header className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-base font-bold">{ui.title}</h2>
          <p className="text-xs text-muted-foreground">{ui.subtitle}</p>
        </div>
        {onClose && (
          <Button type="button" variant="ghost" size="icon" aria-label={ui.close} onClick={onClose} data-testid="finance-close">
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </header>

      <div
        data-testid="finance-messages"
        aria-live="polite"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
      >
        {entries.length === 0 && (
          <div className="flex flex-wrap justify-center gap-2 py-4">
            {ui.suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                data-testid="finance-suggestion"
                disabled={contextFailed || busy}
                onClick={() => void send(suggestion)}
                className="rounded-xl border border-border px-3 py-2 text-xs transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                {suggestion}
              </button>
            ))}
          </div>
        )}

        {entries.map((entry) => (
          <div
            key={entry.id}
            data-testid={entry.role === "user" ? "finance-user-message" : "finance-answer"}
            className={cn(
              "max-w-[92%] min-w-0 whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm leading-7",
              entry.role === "user"
                ? "self-start bg-primary/10 ring-1 ring-primary/30"
                : "self-end bg-muted",
            )}
          >
            {entry.content}
            {entry.meta?.map((meta, metaIndex) => (
              <MetaLine key={`${entry.id}-meta-${metaIndex}`} meta={meta} labels={ui} />
            ))}
            {entry.tables?.map((table, tableIndex) => (
              <ResultTable key={`${entry.id}-table-${tableIndex}`} table={table} locale={locale} />
            ))}
          </div>
        ))}

        {busy && (
          <span className="flex items-center gap-1.5 self-end text-xs text-muted-foreground" data-testid="finance-pending">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            {transcribing ? ui.transcribing : ui.thinking}
          </span>
        )}
        <div ref={endRef} />
      </div>

      <ErrorNotice title={ui.errorTitle} message={error} />

      {recorder.recording && (
        <p data-testid="finance-recording" role="status" className="flex items-center gap-2 text-xs text-destructive">
          <span className="size-2 animate-pulse rounded-full bg-destructive" aria-hidden="true" />
          {ui.recording} <span dir="ltr">{recorder.seconds}s</span>
        </p>
      )}

      <form onSubmit={onSubmit} className="flex items-end gap-2">
        <Textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onKeyDown}
          disabled={contextFailed}
          placeholder={ui.placeholder}
          aria-label={ui.title}
          data-testid="finance-input"
          rows={2}
          maxLength={2000}
          className="min-h-0 min-w-0 flex-1 resize-none"
        />
        <Button
          type="button"
          variant={recorder.recording ? "destructive" : "outline"}
          aria-label={recorder.recording ? ui.micStop : ui.micStart}
          aria-pressed={recorder.recording}
          data-testid="finance-mic"
          disabled={contextFailed || (busy && !recorder.recording) || context?.voiceAvailable === false}
          title={context?.voiceAvailable === false ? ui.micUnsupported : undefined}
          onClick={() => (recorder.recording ? recorder.stop() : void recorder.start())}
        >
          {recorder.recording ? <Square className="size-4" aria-hidden="true" /> : <Mic className="size-4" aria-hidden="true" />}
        </Button>
        <Button type="submit" disabled={contextFailed || busy || recorder.recording || !input.trim()} aria-label={ui.send} data-testid="finance-send">
          <SendHorizontal className={cn("size-4", direction === "rtl" && "rotate-180")} aria-hidden="true" />
        </Button>
      </form>
      <p className="text-[11px] text-muted-foreground">{ui.readOnlyNote}</p>
    </section>
  );
}
