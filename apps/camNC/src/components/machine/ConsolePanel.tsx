import { getCncApi } from '@/lib/fluidnc/machine';
import type { ConsoleLine } from '@wbcnc/fluidnc';
import { Button } from '@wbcnc/ui/components/button';
import { Checkbox } from '@wbcnc/ui/components/checkbox';
import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { cn } from '@wbcnc/ui/lib/utils';
import { useEffect, useRef, useState } from 'react';

const kKindClass: Record<ConsoleLine['kind'], string> = {
  sent: 'text-blue-600 dark:text-blue-400',
  ok: 'text-muted-foreground',
  error: 'text-red-600 font-semibold',
  alarm: 'bg-red-600 text-white font-semibold px-1 rounded',
  msg: 'text-amber-700 dark:text-amber-400',
  reset: 'text-purple-600',
  data: '',
};

const kStickThresholdPx = 24;
const kMaxHistory = 50;

function isNearBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= kStickThresholdPx;
}

export function ConsolePanel() {
  'use no memo';
  const api = getCncApi();
  const connected = api.isConnected.value;
  const lines = api.consoleLines.value;
  const [input, setInput] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [showOk, setShowOk] = useState(false);
  const [stickToBottom, setStickToBottom] = useState(true);
  const draftRef = useRef('');
  const scrollRef = useRef<HTMLDivElement>(null);

  const visible = showOk ? lines : lines.filter(l => l.kind !== 'ok');
  const lastVisible = visible[visible.length - 1];

  useEffect(() => {
    if (!stickToBottom) return;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [visible.length, lastVisible, stickToBottom]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    setStickToBottom(isNearBottom(el));
  }

  function jumpToBottom() {
    setStickToBottom(true);
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!connected) return;
    const line = input.trim();
    if (!line) return;
    setHistory(h => [...h.filter(l => l !== line), line].slice(-kMaxHistory));
    setHistoryIndex(null);
    draftRef.current = '';
    setInput('');
    // Errors show up in the console itself.
    api.sendLines(line, 0).catch(() => {});
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    if (!history.length) return;
    if (e.key === 'ArrowUp') {
      const next = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
      if (historyIndex === null) draftRef.current = input;
      setHistoryIndex(next);
      setInput(history[next]!);
      return;
    }
    if (historyIndex === null) return;
    const next = historyIndex + 1;
    if (next >= history.length) {
      setHistoryIndex(null);
      setInput(draftRef.current);
      return;
    }
    setHistoryIndex(next);
    setInput(history[next]!);
  }

  return (
    <div className="flex flex-col gap-2 h-full min-h-0">
      <div className="relative">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-48 overflow-y-auto rounded border bg-muted/30 p-2 font-mono text-xs"
          data-testid="machine-console">
          {visible.map((line, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              <span className={cn(kKindClass[line.kind])}>
                {line.kind === 'sent' ? '> ' : ''}
                {line.text}
              </span>
              {line.detail && <span className="text-red-600"> — {line.detail}</span>}
            </div>
          ))}
        </div>
        {!stickToBottom && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="absolute bottom-2 right-2 h-7 px-2.5 text-xs shadow-sm max-sm:h-9"
            onClick={jumpToBottom}>
            Jump to bottom
          </Button>
        )}
      </div>
      <form onSubmit={submit} className="flex flex-row gap-2">
        <Input
          className="font-mono max-sm:min-h-10"
          placeholder={connected ? 'Send G-code or $ command…' : 'Connect to machine to send commands'}
          disabled={!connected}
          value={input}
          onChange={e => {
            if (historyIndex !== null) setHistoryIndex(null);
            setInput(e.target.value);
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete="off"
        />
        <Button type="submit" className="max-sm:h-10" disabled={!connected}>
          Send
        </Button>
      </form>
      <div className="flex flex-row gap-3 items-center">
        <Label className="text-xs flex flex-row gap-2 items-center max-sm:h-10">
          <Checkbox checked={showOk} onCheckedChange={v => setShowOk(v === true)} /> Show ok
        </Label>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-sm:h-10"
          onClick={() => {
            api.clearConsole();
            setStickToBottom(true);
          }}>
          Clear
        </Button>
      </div>
    </div>
  );
}
