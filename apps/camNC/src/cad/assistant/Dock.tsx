import { useEffect, useMemo, useRef, useState } from 'react';
import { evaluateCadDocument, type CadDocument } from '@wbcnc/cad';
import { compactCadReport, inspectCadDocument } from '@wbcnc/cad-script';
import type { CadProposal } from '@wbcnc/cad-editor/proposal';
import {
  assistantExamples,
  assistantGuide,
  clearScriptSession,
  finalizeBrowserCandidate,
  guideSections,
  renderAssistantViews,
  scriptSessionForDocument,
  summarizeAssistantReport,
  type AssistantRequirements,
} from '@wbcnc/cad-assistant-core';
import { ASSISTANT_KEY_STORAGE, readAssistantCredentials, redactAssistantText, type AssistantCredentials } from '@/lib/ai/keyStore';
import type { AssistantImage, AssistantMessage } from '@/lib/ai/provider';
import { ProviderDraftProvider, ProviderSettings } from '@/lib/ai/ProviderSettings';
import { rasterizeAssistantView } from './images';
import { assistantQuestion, resumeAssistantMessages, runDesignAssistant, type AssistantRunOptions } from './loop';
import { BriefChips } from './BriefChips';
import { Composer } from './Composer';
import { Transcript } from './Transcript';
import { AssistantSettingsDialog } from '@/lib/ai/SettingsDialog';
import { useAssistantSettings } from '@/lib/ai/useAssistantSettings';
import { bindProposalOrigin } from './recheck';
import { bindProposalWarnings } from './proposalWarnings';
import { connectionLabel } from '@/lib/ai/connectionPresets';
import { checkScriptInBrowser } from './scriptCheck';
import { appendConversation, readConversation, recordAssistantEvent, subscribeConversation, writeConversation } from './conversationStore';
import { RunSettings, type AssistantRunSettings } from '@/lib/ai/RunSettings';
import type { AssistantRunUsage } from '@/lib/ai/runBudget';
import './dock.css';
import type { AssistantSelection } from './selection';
import { Requirements } from './RequirementSettings';
import { readRequirements, confirmRequirements, subscribeRequirements, bindProposalRequirements } from './requirementStore';
import { checkAssistantSvg } from './svgCheck';
import { svgAssetsForDocument } from '../svg/svgAssets';
import { holdPending } from '@/lib/settled';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { assistantDebugHistory } from './debugHistory';
import { AssistantSetup, ChatLinkSetup } from './AssistantSetup';

export function AssistantDock({
  document,
  selection,
  disabled,
  onProposal,
  onDraftProposal,
  proposal,
  onCheckedProposal,
  onDiscardProposal,
  onClose,
}: {
  document: CadDocument;
  selection?: AssistantSelection;
  disabled?: boolean;
  onProposal: (proposal: CadProposal) => void;
  onDraftProposal?: (proposal: CadProposal | null) => void;
  proposal: CadProposal | null;
  onCheckedProposal: (proposal: CadProposal | null) => void;
  onDiscardProposal: () => void;
  onClose: () => void;
}) {
  const [credentials, setCredentials] = useState<AssistantCredentials | null>(() => readAssistantCredentials());
  useEffect(() => {
    const sync = () => setCredentials(readAssistantCredentials());
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === ASSISTANT_KEY_STORAGE) sync();
    };
    window.addEventListener('camnc:assistant-credentials', sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('camnc:assistant-credentials', sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const settingsDialog = useAssistantSettings();
  const [messages, setMessages] = useState<AssistantMessage[]>(() => readConversation(document.id));
  const [runSettings, setRunSettings] = useState<AssistantRunSettings>({ limits: {} });
  const [usage, setUsage] = useState<AssistantRunUsage | null>(null);
  const [text, setText] = useState('');
  const [images, setImages] = useState<AssistantImage[]>([]);
  const [readingImage, setReadingImage] = useState(false);
  const [running, setRunning] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [activity, setActivity] = useState('');
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(() => readRequirements(document.id));
  const onDraftProposalRef = useRef(onDraftProposal);
  onDraftProposalRef.current = onDraftProposal;
  useEffect(
    () =>
      subscribeRequirements(document.id, () => {
        setConfirmed(readRequirements(document.id));
        onCheckedProposal(null);
        onDraftProposalRef.current?.(null);
        controller.current?.abort();
      }),
    [document.id, onCheckedProposal]
  );
  const staleProposal = !!proposal && JSON.stringify(document) !== JSON.stringify(proposal.base);
  const controller = useRef<AbortController | null>(null);
  const activeBase = useRef<string | null>(null);
  const stopReason = useRef('Stopped. The design is unchanged.');
  const previousDocument = useRef(JSON.stringify(document));
  const previousDocumentId = useRef(document.id);
  const mounted = useRef(true);
  // The last proposal and, once applied, its before and after: applying, undoing and redoing it are the proposal's own
  // changes, reported as such rather than as a generic design change.
  const latestProposal = useRef(proposal);
  latestProposal.current = proposal ?? latestProposal.current;
  const applied = useRef<{ before: string; after: string } | null>(null);
  useEffect(
    () =>
      subscribeConversation(document.id, () => {
        const next = readConversation(document.id);
        setMessages(next);
        if (!next.length) clearScriptSession(document.id);
        const outcome = next.at(-1)?.proposalOutcome;
        if (outcome === 'applied' && latestProposal.current)
          applied.current = { before: contentOf(latestProposal.current.base), after: contentOf(latestProposal.current.document) };
        if (outcome) {
          onCheckedProposal(null);
          setActivity(next.at(-1)?.proposalOutcome === 'applied' ? 'Proposal applied.' : 'Proposal discarded. The design is unchanged.');
        }
      }),
    [document.id, onCheckedProposal]
  );
  useEffect(() => {
    const snapshot = JSON.stringify(document);
    if (previousDocument.current === snapshot) return;
    const sameDocument = previousDocumentId.current === document.id;
    previousDocument.current = snapshot;
    previousDocumentId.current = document.id;
    if (sameDocument) clearScriptSession(document.id);
    if (activeBase.current && activeBase.current !== snapshot) {
      stopReason.current = 'The design changed. Send again to work from the current design.';
      controller.current?.abort();
      onDraftProposalRef.current?.(null);
      setActivity(stopReason.current);
    }
    const content = contentOf(document);
    if (applied.current && (content === applied.current.before || content === applied.current.after)) {
      setActivity(content === applied.current.before ? 'Proposal undone. The design is back as it was.' : 'Proposal applied.');
      return;
    }
    if (readConversation(document.id).length)
      recordAssistantEvent(
        document.id,
        'The open design changed. Its current context supersedes earlier candidate geometry. Earlier user constraints still apply.'
      );
  }, [document]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcriptEnd = useRef<HTMLDivElement>(null);
  const replyAnchor = useRef<HTMLDivElement>(null);
  const latest = messages.at(-1);
  const questionMessage = messages.findLast(message => message.role === 'assistant');
  const question = useMemo(
    () => (latest?.role !== 'user' && questionMessage ? assistantQuestion(questionMessage) : undefined),
    [latest, questionMessage]
  );
  useEffect(() => {
    if (question) replyAnchor.current?.scrollIntoView({ block: 'start' });
    else if (messages.length || streamText) transcriptEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [messages, activity, question, streamText]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
      onDraftProposalRef.current?.(null);
    };
  }, []);
  const canSend = (reply: string) => !running && !readingImage && !!credentials && (!!reply.trim() || !!images.length);
  const send = async (reply = text) => {
    if (!canSend(reply) || !credentials) return;
    const start = structuredClone(document);
    // Read here, not from state: a typed answer confirms requirements in the same click that sends it.
    const brief = readRequirements(document.id);
    const user: AssistantMessage = { role: 'user', text: reply.trim(), ...(images.length && { images }) };
    const prior = readConversation(document.id);
    // Starting from an empty conversation (including after clearing while closed) must never inherit earlier scripts.
    if (!prior.length) clearScriptSession(start.id);
    const transcript = [...resumeAssistantMessages(prior), user];
    const abort = new AbortController();
    controller.current = abort;
    activeBase.current = JSON.stringify(start);
    stopReason.current = 'Stopped. The design is unchanged.';
    setText('');
    setImages([]);
    setMessages(transcript);
    setRunning(true);
    setStreamText('');
    setError('');
    onDraftProposalRef.current?.(null);
    writeConversation(start.id, transcript);
    const turn = holdPending('assistant');
    let finalized = false;
    try {
      setActivity('Reading the open design…');
      const inspected = await inspectCadDocument(start);
      if (abort.signal.aborted) return;
      const runOptions: AssistantRunOptions = {
        base: start,
        scripts: scriptSessionForDocument(start),
        config: credentials.config,
        key: credentials.key,
        messages: transcript,
        guide: assistantGuide,
        guideSections,
        examples: assistantExamples,
        requirements: brief.requirements,
        svg: {
          assets: svgAssetsForDocument(start.id).list(),
          check: (input, signal, options) => checkAssistantSvg(start, input, signal, options.views),
        },
        limits: runSettings.limits,
        pricing: runSettings.pricing,
        onUsage: value => {
          if (mounted.current) setUsage(value);
        },
        signal: abort.signal,
        report: compactCadReport(inspected.document, inspected.report),
        context: JSON.stringify({
          selection,
          design: summarizeAssistantReport(compactCadReport(inspected.document, inspected.report), {
            partId: selection?.partId,
            partName: selection?.name,
          }),
        }),
        onMessage: message => {
          if (!mounted.current) return;
          const safe = JSON.parse(redactAssistantText(JSON.stringify(message), credentials.key)) as AssistantMessage;
          appendConversation(start.id, safe);
        },
        onActivity: message => {
          if (mounted.current) setActivity(message);
        },
        onDraftProposal: draft => {
          if (mounted.current && !abort.signal.aborted) onDraftProposalRef.current?.(draft);
        },
        onStreamText: value => {
          if (mounted.current && !abort.signal.aborted) setStreamText(value);
        },
        check: async (source, base, signal, options) => {
          const checked = await checkScriptInBrowser(base, source, {
            signal,
            toolpaths: false,
            ...(options?.bit !== undefined && { bit: options.bit }),
          });
          if (signal.aborted) return checked;
          const views =
            checked.ok && credentials.config.images && options?.views
              ? await Promise.all(
                  renderAssistantViews(checked.document, checked.parts ?? evaluateCadDocument(checked.document).parts, options?.views).map(
                    view =>
                      signal.aborted
                        ? Promise.reject(new DOMException('Stopped', 'AbortError'))
                        : rasterizeAssistantView(view.svg, view.name)
                  )
                )
              : undefined;
          const detailReport = compactCadReport(checked.document, checked.report);
          return {
            ...checked,
            trustedReport: checked.report,
            detailReport,
            report: summarizeAssistantReport(detailReport, { partId: selection?.partId, partName: selection?.name }),
            images: views,
          };
        },
        finalize: async (candidate, signal) => {
          if (!candidate.trustedReport) throw new Error('Missing trusted geometry check.');
          const checked = await finalizeBrowserCandidate(
            { ...candidate, report: candidate.trustedReport, parts: candidate.parts ?? [] },
            signal,
            { bit: candidate.bit }
          );
          const detailReport = compactCadReport(checked.document, checked.report);
          return {
            ...checked,
            ...(candidate.bit !== undefined && { bit: candidate.bit }),
            trustedReport: checked.report,
            detailReport,
            report: summarizeAssistantReport(detailReport, { partId: selection?.partId, partName: selection?.name }),
          };
        },
      };
      const result = await runDesignAssistant(runOptions);
      if (!mounted.current) return;
      setStreamText('');
      if (result.proposal && !abort.signal.aborted) {
        finalized = true;
        bindProposalRequirements(result.proposal, brief.revision);
        bindProposalOrigin(result.proposal, result.origin);
        bindProposalWarnings(result.proposal, result.report);
        onCheckedProposal(result.proposal);
      }
      setActivity(
        result.status === 'stopped'
          ? 'Stopped. The design is unchanged.'
          : result.status === 'exhausted'
            ? (result.stopReason ?? `Stopped after ${result.checks} checks. No proposal was offered.`)
            : result.proposal
              ? 'Checked proposal ready to review.'
              : 'Waiting for your reply.'
      );
    } catch (cause) {
      if (mounted.current && !abort.signal.aborted)
        setError(redactAssistantText(cause instanceof Error ? cause.message : 'The assistant could not finish.', credentials.key));
    } finally {
      activeBase.current = null;
      if (mounted.current) {
        setRunning(false);
        setStreamText('');
        if (!finalized) onDraftProposalRef.current?.(null);
        if (abort.signal.aborted) setActivity(stopReason.current);
      }
      turn();
    }
  };
  const removeRequirement = (key: string) => {
    const next = { ...readRequirements(document.id).requirements };
    delete (next as Record<string, unknown>)[key];
    confirmBrief(next);
  };
  const confirmBrief = (value: AssistantRequirements) => {
    confirmRequirements(document.id, value);
    recordAssistantEvent(
      document.id,
      `Confirmed application requirements: ${JSON.stringify(value)}. These supersede earlier application requirements.`
    );
  };
  const newConversation = () => {
    clearScriptSession(document.id);
    writeConversation(document.id, []);
    setActivity('');
    setStreamText('');
    setUsage(null);
    setText('');
    setImages([]);
    setError('');
  };
  const copyHistory = async () => {
    const history = assistantDebugHistory(readConversation(document.id), {
      document,
      connection: credentials ? connectionLabel(credentials.config) : undefined,
      requirements: confirmed.requirements,
    });
    try {
      await navigator.clipboard.writeText(history);
      if (mounted.current) setActivity('History copied. Paste it into a coding agent to debug this conversation.');
    } catch {
      if (mounted.current) setError('The history could not be copied to the clipboard.');
    }
  };
  const canChatLink = !isDemoMode() && !isDesktopApp();
  return (
    <aside className="cad-assistant-dock" aria-label="Design assistant" onKeyDown={event => event.stopPropagation()}>
      <header>
        <h2>Design assistant</h2>
        {usage?.costUsd != null && (
          <span className="cad-assistant-cost" title={`Last turn: ${usage.calls} requests, ${usage.checks} checks`}>
            ${usage.costUsd.toFixed(3)}
          </span>
        )}
        <button
          type="button"
          className="cad-assistant-icon"
          aria-label="Copy history for debugging"
          title="Copy history for debugging: the whole conversation, scripts, check results and the open design as Markdown"
          disabled={!messages.length}
          onClick={() => void copyHistory()}>
          ⧉
        </button>
        <button
          type="button"
          className="cad-assistant-icon"
          aria-label="New conversation"
          title="New conversation"
          disabled={running || !messages.length}
          onClick={newConversation}>
          ＋
        </button>
        <button
          type="button"
          className="cad-assistant-icon"
          aria-label="Assistant settings"
          title={credentials ? `Settings · ${connectionLabel(credentials.config)}` : 'Settings'}
          disabled={running}
          onClick={() => settingsDialog.show()}>
          ⚙
        </button>
        <button type="button" className="cad-assistant-close" onClick={onClose} aria-label="Close assistant">
          ✕
        </button>
      </header>
      <ProviderDraftProvider initialValue={credentials}>
        <AssistantSettingsDialog
          open={settingsDialog.open}
          section={settingsDialog.section}
          onSection={settingsDialog.setSection}
          onClose={settingsDialog.close}
          sections={[
            {
              id: 'connection',
              label: 'Connection',
              content: (
                <>
                  <ProviderSettings
                    value={credentials}
                    onSave={value => {
                      setCredentials(value);
                      if (value) settingsDialog.close();
                    }}
                  />
                  {canChatLink && (
                    <div className="cad-assistant-promo">
                      <button type="button" className="cad-assistant-promo-btn" onClick={() => settingsDialog.setSection('chat-agents')}>
                        Prefer no API key? Use Claude, ChatGPT, or Gemini with Chat link →
                      </button>
                    </div>
                  )}
                </>
              ),
            },
            ...(canChatLink
              ? [
                  {
                    id: 'chat-agents',
                    label: 'Chat link',
                    content: <ChatLinkSetup documentId={document.id} />,
                  },
                ]
              : []),
            {
              id: 'brief',
              label: 'Brief',
              content: <Requirements value={confirmed.requirements} disabled={running} onConfirm={confirmBrief} />,
            },
            {
              id: 'usage',
              label: 'Cost and limits',
              content: <RunSettings value={runSettings} usage={usage} disabled={running} onChange={setRunSettings} />,
            },
          ]}
        />
        {!credentials ? (
          // First run: Chat link is the recommended zero-key entry point, with BYO API key behind a disclosure.
          <AssistantSetup documentId={document.id} value={credentials} onSave={setCredentials} />
        ) : (
          <>
            <BriefChips
              value={confirmed.requirements}
              disabled={running}
              onRemove={removeRequirement}
              onEdit={() => settingsDialog.show('brief')}
            />
            <Transcript
              messages={messages}
              running={running}
              streamText={streamText}
              activity={activity}
              readingImage={readingImage}
              proposal={proposal}
              staleProposal={staleProposal}
              disabled={disabled}
              replyAnchor={replyAnchor}
              transcriptEnd={transcriptEnd}
              onStarter={prompt => {
                setText(prompt);
                composer.current?.focus();
              }}
              onReply={(reply, requirements) => {
                // Confirm the brief only together with a message that actually goes out.
                if (!canSend(reply)) return;
                if (requirements && Object.keys(requirements).length)
                  confirmBrief({ ...readRequirements(document.id).requirements, ...requirements });
                void send(reply);
              }}
              onReview={() => proposal && onProposal(proposal)}
              onDiscard={onDiscardProposal}
            />
            {error && <p role="alert">{error}</p>}
            <Composer
              composer={composer}
              text={text}
              onText={setText}
              images={images}
              onImages={update => {
                if (mounted.current) setImages(update);
              }}
              imagesSupported={!!credentials?.config.images}
              readingImage={readingImage}
              onReadingImage={value => {
                if (mounted.current) setReadingImage(value);
              }}
              context={`Working on: ${selection ? selection.name : 'whole studio'}`}
              running={running}
              canSend={!readingImage && !!credentials && (!!text.trim() || !!images.length)}
              onSend={() => void send()}
              onStop={() => {
                controller.current?.abort();
                setActivity('Stopping…');
              }}
              onError={message => {
                if (mounted.current) setError(message);
              }}
            />
          </>
        )}
      </ProviderDraftProvider>
    </aside>
  );
}

/** A design's content without its edit counter, which Undo and Redo change without changing the design. */
function contentOf(document: CadDocument): string {
  const { revision: _revision, ...content } = document;
  return JSON.stringify(content);
}
