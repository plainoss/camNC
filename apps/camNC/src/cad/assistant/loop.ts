import type { CadDocument, EvaluatedCadPart } from '@wbcnc/cad';
import type { CadReport, CadViewName } from '@wbcnc/cad-script';
import {
  assistantInstructions,
  cadAssistantTools,
  checkAssistantRequirements,
  checkNextStep,
  compactCheckReport,
  createAskUserTool,
  createAssistantScriptSession,
  cutterCheck,
  cutterFitNotes,
  evaluateDesignStability,
  evaluateMillingSides,
  evaluateSeatingConstruction,
  kInformationalWarningCodes,
  normalizeAssistantViews,
  openRequests,
  readAssistantReport,
  svgAssistantTool,
  validateAssistantRequirements,
  type AssistantRecipeName,
  type AssistantRecipeParameters,
  type AssistantRequirements,
  type AssistantScriptSession,
} from '@wbcnc/cad-assistant-core';
import { assistantContextCharacters, buildAssistantContext } from './context';
import { choiceSketchesSchema, readChoiceSketches, type AssistantChoiceSketch } from './choiceSketch';
import { questionFieldsSchema, readQuestionFields, type AssistantQuestionField } from './questionFields';
import {
  assistantBudgetStop,
  createAssistantUsage,
  recordAssistantUsage,
  validateAssistantBudget,
  type AssistantLimits,
  type AssistantPricing,
  type AssistantRunUsage,
} from '@/lib/ai/runBudget';
import { cadProposal, type CadProposal } from '@wbcnc/cad-editor/proposal';
import {
  requestAssistant,
  type AssistantImage,
  type AssistantMessage,
  type AssistantReasoningEffort,
  type AssistantTool,
  type ProviderConfig,
  type ProviderRequest,
} from '@/lib/ai/provider';

export const assistantTools: AssistantTool[] = [
  createAskUserTool({ sketchesSchema: choiceSketchesSchema, fieldsSchema: questionFieldsSchema }),
  ...cadAssistantTools,
];

export { assistantInstructions, svgAssistantTool };

/** Only explicit, bounded reply options from a standalone question become UI actions. */
export function assistantQuestion(
  message: AssistantMessage
): { question: string; choices: string[]; sketches?: AssistantChoiceSketch[]; fields?: AssistantQuestionField[] } | undefined {
  if (message.role !== 'assistant' || message.calls?.length !== 1 || message.calls[0].name !== 'ask_user') return;
  const { question, choices } = message.calls[0].arguments;
  if (typeof question !== 'string' || !question.trim() || question.length > 1000 || !Array.isArray(choices)) return;
  if (
    choices.length < 2 ||
    choices.length > 4 ||
    choices.some(choice => typeof choice !== 'string' || !choice.trim() || choice.length > 200)
  )
    return;
  const replies = choices.map(choice => (choice as string).trim());
  if (new Set(replies).size !== replies.length) return;
  const sketches = readChoiceSketches(message.calls[0].arguments.sketches, replies.length);
  const fields = readQuestionFields(message.calls[0].arguments.fields);
  return { question: question.trim(), choices: replies, ...(sketches.length && { sketches }), ...(fields.length && { fields }) };
}

export interface AssistantCheck {
  ok: boolean;
  document: CadDocument;
  report: unknown;
  detailReport?: unknown;
  scriptError?: string;
  images?: AssistantImage[];
  parts?: EvaluatedCadPart[];
  trustedReport?: CadReport;
  asset?: unknown;
  /** The flat bit diameter the check was asked for, mm; the full check plans toolpaths with it. */
  bit?: number;
}
export interface AssistantRunOptions {
  base: CadDocument;
  /** Optional persisted script session; reused only when it still matches `base` (including revision). */
  scripts?: AssistantScriptSession;
  config: ProviderConfig;
  key: string;
  messages: AssistantMessage[];
  context: string;
  guide: string;
  guideSections?: Record<string, string>;
  report?: unknown;
  requirements?: AssistantRequirements;
  limits?: AssistantLimits;
  pricing?: AssistantPricing;
  onUsage?: (usage: AssistantRunUsage) => void;
  examples: Record<string, string>;
  signal: AbortSignal;
  check(
    source: string,
    base: CadDocument,
    signal: AbortSignal,
    options?: { views: boolean | readonly CadViewName[]; bit?: number }
  ): Promise<AssistantCheck>;
  /** When supplied, check is the cheap geometry lane; only this full trusted check can produce a proposal. */
  finalize?(checked: AssistantCheck, signal: AbortSignal): Promise<AssistantCheck>;
  svg?: {
    assets: unknown[];
    check(
      input: Record<string, unknown>,
      signal: AbortSignal,
      options: { views: boolean | readonly CadViewName[] }
    ): Promise<AssistantCheck>;
  };
  request?: typeof requestAssistant;
  onMessage?: (message: AssistantMessage) => void;
  onActivity?: (message: string) => void;
  onDraftProposal?: (proposal: CadProposal) => void;
  onStreamText?: (text: string) => void;
  reasoningEffort?: AssistantReasoningEffort;
  maxChecks?: number;
  maxTurns?: number;
}
/** How a proposal was made, so the app can check it again without the model: on a changed design, or with new recipe values. */
export interface AssistantProposalOrigin {
  source: string;
  recipe?: { name: AssistantRecipeName; parameters: AssistantRecipeParameters };
}
export interface AssistantRunResult {
  status: 'proposal' | 'question' | 'stopped' | 'exhausted';
  messages: AssistantMessage[];
  proposal?: CadProposal;
  origin?: AssistantProposalOrigin;
  /** The trusted report of the check the proposal came from: the final verification when there is one. */
  report?: CadReport;
  checks: number;
  usage: AssistantRunUsage;
  stopReason?: string;
}

/** Closing the dock can interrupt a tool call. Complete its protocol pair before the next user message. */
export function resumeAssistantMessages(messages: AssistantMessage[]): AssistantMessage[] {
  const result: AssistantMessage[] = [];
  const pending = new Map<string, string>();
  const flush = () => {
    for (const [callId, name] of pending)
      result.push({ role: 'tool', callId, text: `${name} was interrupted. No proposal from it was applied.` });
    pending.clear();
  };
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    result.push(message);
    if (message.role === 'assistant') for (const call of message.calls ?? []) pending.set(call.id, call.name);
    if (message.role === 'tool' && message.callId) pending.delete(message.callId);
  }
  flush();
  return result;
}

/** One bounded repair loop shared by real and recorded providers. No action here can apply a document. */
export async function runDesignAssistant(options: AssistantRunOptions): Promise<AssistantRunResult> {
  const base = structuredClone(options.base);
  const requirements = validateAssistantRequirements(options.requirements ?? {});
  const messages = structuredClone(options.messages);
  const limits = options.limits ?? {};
  validateAssistantBudget(limits, options.pricing);
  const usage = createAssistantUsage();
  const startedAt = Date.now();
  const runSignal = AbortSignal.any([options.signal, AbortSignal.timeout(limits.maxRunMs ?? 180_000)]);
  const cache = new Map<string, AssistantCheck>();
  const scripts = options.scripts?.matches(base) ? options.scripts : createAssistantScriptSession(base);
  let latestCandidate: AssistantCheck | undefined;
  const origins = new WeakMap<AssistantCheck, AssistantProposalOrigin>();
  const finalized = new WeakMap<AssistantCheck, AssistantCheck>();
  // Only the request still open counts: one before an applied proposal is done, so a later shelf isn't held to it.
  const requests = openRequests(messages);
  let consecutiveStabilityFailures = 0;
  const appendReportWarnings = (target: unknown, warnings: readonly { code: string; message: string; part?: string }[]) => {
    if (!warnings.length || !target || typeof target !== 'object') return;
    const container = target as { warnings?: unknown };
    if (!Array.isArray(container.warnings)) return;
    const known = new Set(container.warnings.map(item => JSON.stringify(item)));
    for (const warning of warnings) {
      const key = JSON.stringify(warning);
      if (!known.has(key)) {
        known.add(key);
        container.warnings.push(warning);
      }
    }
  };
  const acceptanceOf = (checked: AssistantCheck, stage: 'geometry-only' | 'complete') => {
    const accepted = confirmedAcceptance(checked);
    const stability =
      checked.trustedReport && checked.parts?.length
        ? evaluateDesignStability({
            base,
            document: checked.document,
            report: checked.trustedReport,
            parts: checked.parts,
            requests,
            bit: checked.bit,
            stage,
          })
        : { warnings: [], blockingChecks: [], hasOpenNotches: false };
    const seating = evaluateSeatingConstruction(base, checked.document, requests, messages);
    const milling = checked.scriptError
      ? { twoSidedParts: [] }
      : evaluateMillingSides({
          base,
          document: checked.document,
          parts: checked.parts,
          report: checked.trustedReport ?? (checked.report as CadReport | undefined),
          requests,
          messages,
        });
    const extraWarnings = [
      ...stability.warnings,
      ...(seating.warning ? [seating.warning] : []),
      ...(milling.warning ? [milling.warning] : []),
    ];
    if (extraWarnings.length) {
      appendReportWarnings(checked.trustedReport, extraWarnings);
      appendReportWarnings(checked.detailReport, extraWarnings);
      appendReportWarnings(checked.report, extraWarnings);
    }
    const failed = [
      seating.check,
      milling.check,
      cutterCheck(requests, base, checked.document, checked.bit),
      ...stability.blockingChecks,
    ].filter(check => check !== undefined);
    const stabilityBlocked = stability.blockingChecks.length > 0;
    return failed.length ? { ok: false, checks: [...accepted.checks, ...failed], stabilityBlocked } : { ...accepted, stabilityBlocked };
  };
  const confirmedAcceptance = (checked: AssistantCheck) =>
    Object.keys(requirements).length
      ? checked.trustedReport && checked.parts
        ? checkAssistantRequirements(requirements, base, checked.document, checked.trustedReport, checked.parts)
        : {
            ok: false,
            checks: [{ requirement: 'trusted geometry', passed: false, message: 'The checker did not supply trusted evaluated geometry.' }],
          }
      : { ok: true, checks: [] };
  let latestReport = options.report;
  let stopReason: string | undefined;
  const latestUser = messages.findLast(message => message.role === 'user' && !message.event);
  const referenceImages = Boolean(latestUser?.images?.length);
  const maxChecks = options.maxChecks ?? 5,
    maxTurns = options.maxTurns ?? 12;
  if (!Number.isInteger(maxChecks) || maxChecks < 1 || maxChecks > 20 || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 30)
    throw new Error('Assistant limits are out of range.');
  let checks = 0,
    proposal: CadProposal | undefined;
  const finish = (status: AssistantRunResult['status']): AssistantRunResult => ({
    status,
    messages,
    checks,
    usage: { ...usage },
    ...(stopReason && { stopReason }),
    ...(status === 'proposal' && proposal && { proposal }),
    ...(status === 'proposal' && proposal && latestCandidate && origins.has(latestCandidate) && { origin: origins.get(latestCandidate) }),

    ...(status === 'proposal' &&
      proposal &&
      latestCandidate && { report: (finalized.get(latestCandidate) ?? latestCandidate).trustedReport }),
  });
  const finalizeCandidate = async (candidate: AssistantCheck): Promise<AssistantCheck> => {
    const existing = finalized.get(candidate);
    if (existing) return existing;
    options.onActivity?.('Running the complete final check…');
    const candidateSnapshot = JSON.stringify(candidate.document);
    const rawFull = await options.finalize!(structuredClone(candidate), runSignal);
    // Preserve the candidate's checked bit when finalize returns a fresh inspect result without a bit field (e.g. Dock.tsx).
    const full = candidate.bit !== undefined && rawFull.bit === undefined ? { ...rawFull, bit: candidate.bit } : rawFull;
    if (JSON.stringify(full.document) !== candidateSnapshot)
      throw new Error('Final verification changed the candidate. Check that geometry again.');
    if (!runSignal.aborted) finalized.set(candidate, full);
    return full;
  };
  const completeCheckResult = (full: AssistantCheck, extra: Record<string, unknown> = {}): { text: string; isError: boolean } => {
    const acceptance = acceptanceOf(full, 'complete');
    const ok = full.ok && acceptance.ok;
    if (acceptance.stabilityBlocked) consecutiveStabilityFailures++;
    else if (ok && !full.scriptError) consecutiveStabilityFailures = 0;
    latestReport = full.detailReport ?? full.report;
    if (!runSignal.aborted && ok) proposal = cadProposal(base, full.document);
    if (!ok) latestCandidate = undefined;
    // A stopped script built nothing: the unchanged design's report would only bury the error.
    return {
      text: JSON.stringify({
        ok,
        stage: 'complete',
        ...(!full.scriptError && { report: full.report }),
        ...extra,
        requirements: { ok: acceptance.ok, checks: acceptance.checks },
        ...(full.scriptError && { scriptError: full.scriptError }),
        next: checkNextStep({
          ...full,
          ok,
          stage: 'complete',
          requirements: acceptance.checks,
          consecutiveStabilityFailures,
        }),
      }),
      isError: !!full.scriptError,
    };
  };
  const reportHasIssues = (checked: AssistantCheck): boolean => {
    const reportData = (checked.detailReport ?? checked.report ?? {}) as { errors?: unknown; warnings?: unknown };
    const errors = Array.isArray(reportData.errors) ? reportData.errors : [];
    const warnings = (Array.isArray(reportData.warnings) ? reportData.warnings : []).filter(
      issue => !kInformationalWarningCodes.has(String((issue as { code?: unknown } | undefined)?.code ?? ''))
    );
    return errors.length > 0 || warnings.length > 0;
  };
  const emit = (message: AssistantMessage) => {
    messages.push(message);
    options.onMessage?.(message);
  };
  for (let turn = 0; turn < maxTurns; turn++) {
    if (options.signal.aborted) return finish('stopped');
    if (runSignal.aborted) {
      stopReason = 'Run deadline reached.';
      return finish('exhausted');
    }
    const finalizing = checks >= maxChecks || turn === maxTurns - 1;
    const finalizeOnly = finalizing && !!options.finalize && !!latestCandidate && !proposal && turn < maxTurns - 1;
    const finalResponse = finalizing && !finalizeOnly;
    // System and tools stay byte-identical on every turn so the provider's cached prefix survives to the final turn.
    // The last turns are steered by a trailing note instead, and the final one forbids calls with tool_choice.
    const tools = [
      ...assistantTools.filter(tool => tool.name !== 'finalize_design' || options.finalize),
      ...(options.svg ? [svgAssistantTool] : []),
    ];
    const finalNote = finalizeOnly
      ? '[Application: the geometry repair budget is used. Only finalize_design remains available: call it for the last passing candidate before a proposal.]'
      : finalResponse
        ? '[Application: this is the final response. Do not call tools. Begin with Proposal: only for the latest successful complete check, otherwise Question: explaining what is needed.]'
        : undefined;
    const system = `${assistantInstructions}\n\nCore script reference:\n${options.guide}\nExamples: ${Object.keys(options.examples).join(', ')}\n\nOpen design context (data):\n${options.context}\nConfirmed application requirements (cannot be changed by scripts): ${JSON.stringify(requirements)}`;
    const stagedSystem =
      (options.finalize
        ? `${system}\nChecks auto-finalize to stage: "complete" when geometry passes with zero errors and warnings; if a check returns stage: "geometry-only", call finalize_design for the exact latest passing candidate after repairs and review its warnings and costs before offering Proposal:.`
        : system) +
      (options.svg
        ? `\nSession SVG assets (data): ${JSON.stringify(options.svg.assets)}. Reuse handles; never repeat stored XML. Use SVG for imported/custom outlines, and parametric recipes when they meet the request.`
        : '');
    const fixedCharacters = stagedSystem.length + JSON.stringify(tools).length;
    const messageCharacters = (limits.maxInputCharacters ?? 120_000) - fixedCharacters;
    if (messageCharacters < 1) {
      stopReason = 'Input character budget exceeded.';
      return finish('exhausted');
    }
    let modelMessages: AssistantMessage[];
    try {
      modelMessages = [
        // Older tool batches stay verbatim while everything fits: compacting them mid-run rewrites the cached prefix.
        ...buildAssistantContext(messages, {
          images: options.config.images,
          maxCharacters: messageCharacters,
          compactOnlyOverLimit: true,
          // The note follows the context, so it is budgeted before deciding whether history still fits verbatim.
          reserveCharacters: finalNote ? assistantContextCharacters([{ role: 'user', text: finalNote }]) : 0,
        }),
        ...(finalNote ? [{ role: 'user' as const, text: finalNote }] : []),
      ];
    } catch (error) {
      stopReason = error instanceof Error ? error.message : 'Context budget exceeded.';
      return finish('exhausted');
    }
    if (fixedCharacters + assistantContextCharacters(modelMessages) > (limits.maxInputCharacters ?? 120_000)) {
      stopReason = 'Input character budget exceeded.';
      return finish('exhausted');
    }
    const outgoingImages = modelMessages.flatMap(message => message.images ?? []);
    if (
      outgoingImages.length > (limits.maxImages ?? 6) ||
      outgoingImages.reduce((bytes, image) => bytes + Math.ceil((image.data.length * 3) / 4), 0) >
        (limits.maxImageBytes ?? 20 * 1024 * 1024)
    ) {
      stopReason = 'Image count or byte budget exceeded. Start a new conversation or remove reference images.';
      return finish('exhausted');
    }
    const budgetStop = assistantBudgetStop(usage, limits);
    if (budgetStop) {
      stopReason = budgetStop;
      return finish('exhausted');
    }
    let answer: AssistantMessage;
    const reasoningEffort = options.reasoningEffort ?? (checks === 0 ? 'medium' : 'high');
    let streamed = '';
    const onTextDelta = options.onStreamText
      ? (delta: string) => {
          streamed += delta;
          options.onStreamText?.(streamed);
        }
      : undefined;
    options.onStreamText?.('');
    try {
      const requestPayload: ProviderRequest = {
        config: options.config,
        key: options.key,
        system: stagedSystem,
        messages: modelMessages,
        tools,
        ...(finalResponse && { toolChoice: 'none' as const }),
        maxOutputTokens: Math.min(
          limits.maxOutputTokens ?? 8192,
          limits.maxTotalTokens === undefined
            ? Infinity
            : Math.max(1, limits.maxTotalTokens - (usage.inputTokens ?? 0) - (usage.outputTokens ?? 0))
        ),
        timeoutMs: Math.max(1, Math.min(limits.maxRequestMs ?? 90_000, (limits.maxRunMs ?? 180_000) - (Date.now() - startedAt))),
        signal: runSignal,
        reasoningEffort,
        ...(onTextDelta && { onTextDelta }),
      };
      answer = await (options.request ?? requestAssistant)(requestPayload);
    } catch (error) {
      recordAssistantUsage(usage, { role: 'assistant', text: '' }, options.pricing);
      options.onUsage?.({ ...usage });
      if (options.signal.aborted) return finish('stopped');
      if (runSignal.aborted) {
        stopReason = 'Run deadline reached.';
        return finish('exhausted');
      }
      throw error;
    } finally {
      options.onStreamText?.('');
    }
    recordAssistantUsage(usage, answer, options.pricing);
    options.onUsage?.({ ...usage });
    if (options.signal.aborted) return finish('stopped');
    if (runSignal.aborted) {
      stopReason = 'Run deadline reached.';
      return finish('exhausted');
    }
    if (answer.completion === 'incomplete' || answer.completion === 'refused') {
      // Partial provider items may contain a truncated call without a matching tool result. Never replay them.
      const { responseItems: _items, anthropicContent: _content, calls: _calls, ...terminal } = answer;
      answer = terminal;
    }
    // The application, not the model, says what a proposal's mortises were checked for and which ones won't seat.
    if (!answer.calls?.length && proposal && latestCandidate && /^\s*Proposal:\s*\S/i.test(answer.text)) {
      const verified = finalized.get(latestCandidate) ?? latestCandidate;
      const notes = cutterFitNotes(requests, base, proposal.document, verified.trustedReport, verified.bit);
      if (notes.length)
        answer = { ...answer, text: `${answer.text}\n\nCutter fit, checked by the app:\n${notes.map(note => `- ${note}`).join('\n')}` };
    }
    emit(answer);
    if (answer.completion === 'incomplete' || answer.completion === 'refused') {
      stopReason = answer.completion === 'incomplete' ? 'The provider did not finish its response.' : 'The provider refused this request.';
      return finish('exhausted');
    }
    if (!answer.calls?.length) {
      if (/^\s*Proposal:\s*\S/i.test(answer.text) && proposal) return finish('proposal');
      if (/^\s*Question:\s*\S/i.test(answer.text)) return finish('question');
      stopReason = /^\s*Proposal:/i.test(answer.text)
        ? 'The assistant offered a proposal, but no check of it passed, so there is nothing to review. Ask it to fix the failed check.'
        : 'The assistant did not return a complete Proposal: or Question: response.';
      return finish('exhausted');
    }
    if (finalResponse) {
      for (const call of answer.calls) emit({ role: 'tool', callId: call.id, text: 'Not run: the run has reached its final response.' });
      stopReason = 'The assistant requested tools after its execution budget ended.';
      return finish('exhausted');
    }
    // A provider can return a large batch; never let that bypass the turn/check budgets.
    if (answer.calls.length > 12) {
      for (const call of answer.calls) emit({ role: 'tool', callId: call.id, text: 'Not run: too many tool calls in one turn.' });
      return finish('exhausted');
    }
    // With the repair budget spent, only the final check may run; a question would otherwise end the run early here.
    if (finalizeOnly && answer.calls.some(call => call.name !== 'finalize_design')) {
      for (const call of answer.calls)
        emit({
          role: 'tool',
          callId: call.id,
          text: 'Not run: only finalize_design remains available. Call it alone for the last passing candidate.',
          isError: true,
        });
      continue;
    }
    // Questions must be isolated: a mixed batch must not run edits after asking for consent.
    if (answer.calls.some(call => call.name === 'ask_user')) {
      const question = assistantQuestion(answer);
      for (const call of answer.calls)
        emit({
          role: 'tool',
          callId: call.id,
          text: question
            ? 'Question shown to the user. Wait for their next message; no design changes were applied.'
            : 'Not run: ask_user must be called alone with a nonempty question and 2–4 distinct, nonempty replies (at most 200 characters each).',
        });
      if (question) return finish('question');
      continue;
    }
    for (const call of answer.calls) {
      let text: string,
        images: AssistantImage[] | undefined,
        isError = false;
      if (runSignal.aborted) {
        emit({
          role: 'tool',
          callId: call.id,
          text: options.signal.aborted ? 'Stopped by the user; this tool was not run.' : 'Run deadline reached; this tool was not run.',
        });
        continue;
      }
      try {
        if (call.name === 'cad_script_guide') {
          const section = call.arguments.section;
          text =
            typeof section === 'string'
              ? options.guideSections && Object.hasOwn(options.guideSections, section)
                ? options.guideSections[section]!
                : `Unknown guide section. Available: ${Object.keys(options.guideSections ?? {}).join(', ')}`
              : `${options.guide}\nExamples: ${Object.keys(options.examples).join(', ')}`;
        } else if (call.name === 'cad_script_example') {
          const name = call.arguments.name;
          text =
            typeof name === 'string' && Object.hasOwn(options.examples, name)
              ? options.examples[name]
              : `Unknown example. Available: ${Object.keys(options.examples).join(', ')}`;
        } else if (call.name === 'read_design_report')
          text = JSON.stringify(
            readAssistantReport(latestReport, {
              section: typeof call.arguments.section === 'string' ? call.arguments.section : undefined,
              part: typeof call.arguments.part === 'string' ? call.arguments.part : undefined,
            })
          );
        else if (call.name === 'read_design')
          text =
            call.arguments.scriptId !== undefined
              ? scripts.get(call.arguments.scriptId, base).source
              : (scripts.latest(base)?.source ?? 'No script has been checked for this design revision.');
        else if (call.name === 'finalize_design' && options.finalize) {
          proposal = undefined;
          if (!latestCandidate?.ok) throw new Error('Check passing geometry before finalizing.');
          if (Object.keys(call.arguments).length) throw new Error('finalize_design takes no arguments.');
          const full = await finalizeCandidate(latestCandidate);
          ({ text, isError } = completeCheckResult(full));
        } else if (call.name === 'check_design' || (call.name === 'check_svg' && options.svg)) {
          if (checks >= maxChecks) text = `Stopped after ${maxChecks} checks. Explain what you found and ask the user how to continue.`;
          else {
            proposal = undefined;
            latestCandidate = undefined;
            const { views: _views, bit, finalize: requestedFinalize, ...scriptInput } = call.arguments;
            if (bit !== undefined && (call.name !== 'check_design' || !(typeof bit === 'number' && bit >= 0.5 && bit <= 25)))
              throw new Error('check_design bit is a flat bit diameter in mm, from 0.5 to 25.');
            if (requestedFinalize !== undefined && (call.name !== 'check_design' || typeof requestedFinalize !== 'boolean'))
              throw new Error('check_design finalize must be a boolean.');
            const previousLastBit = call.name === 'check_design' ? scripts.lastBit?.() : undefined;
            const effectiveBit = call.name === 'check_design' ? (bit !== undefined ? bit : previousLastBit) : undefined;
            const requestedViews = normalizeAssistantViews(call.arguments.views ?? (referenceImages ? true : false));
            const views = options.config.images
              ? Array.isArray(call.arguments.views)
                ? requestedViews
                : requestedViews.length > 0
              : false;
            const previousLatest = call.name === 'check_design' ? scripts.latest(base) : undefined;
            const reusedExisting =
              call.name === 'check_design' && typeof scriptInput.scriptId === 'string' && scriptInput.patches === undefined;
            const script = call.name === 'check_design' ? await scripts.resolve(scriptInput, base) : undefined;
            if (call.name === 'check_design' && bit !== undefined) scripts.setLastBit?.(bit);
            const rollbackResolved = () => {
              if (script) scripts.rollback(script.scriptId, previousLatest, !reusedExisting, base);
              if (call.name === 'check_design' && bit !== undefined) scripts.setLastBit?.(previousLastBit);
            };
            const scriptSource = script?.source ?? '';
            const cacheKey = `${call.name}:${views}:${effectiveBit ?? ''}:${script ? scriptSource : JSON.stringify(scriptInput)}`;
            try {
              let checked = cache.get(cacheKey);
              if (checked) usage.reusedChecks++;
              else {
                checks++;
                usage.checks = checks;
                options.onActivity?.(`Checking attempt ${checks} of ${maxChecks}…`);
                checked = script
                  ? await options.check(scriptSource, structuredClone(base), runSignal, {
                      views,
                      ...(effectiveBit !== undefined && { bit: effectiveBit }),
                    })
                  : await options.svg!.check(scriptInput, runSignal, { views });
                // finalize_design plans toolpaths for this candidate, with the bit it was checked for.
                if (effectiveBit !== undefined) checked = { ...checked, bit: effectiveBit };
                if (!runSignal.aborted) cache.set(cacheKey, checked);
              }
              latestReport = checked.detailReport ?? checked.report;
              options.onUsage?.({ ...usage });
              if (runSignal.aborted) {
                rollbackResolved();
                text = options.signal.aborted
                  ? 'Stopped by the user. No proposal was offered.'
                  : 'Run deadline reached. No proposal was offered.';
              } else {
                const checkStage = options.finalize ? 'geometry-only' : 'complete';
                const acceptance = acceptanceOf(checked, checkStage);
                const geometryPassed = checked.ok && acceptance.ok;
                if (acceptance.stabilityBlocked) consecutiveStabilityFailures++;
                else if (checkStage === 'complete' && geometryPassed && !checked.scriptError) consecutiveStabilityFailures = 0;
                if (geometryPassed) {
                  latestCandidate = checked;
                  if (script)
                    origins.set(checked, {
                      source: scriptSource,
                      ...(script.recipe && script.parameters && { recipe: { name: script.recipe, parameters: script.parameters } }),
                    });
                  if (call.name === 'check_design') options.onDraftProposal?.(cadProposal(base, checked.document));
                  if (!options.finalize) proposal = cadProposal(base, checked.document);
                }
                const shouldAutoFinalize =
                  call.name === 'check_design' &&
                  !!options.finalize &&
                  geometryPassed &&
                  requestedFinalize !== false &&
                  (requestedFinalize === true || !reportHasIssues(checked));
                if (shouldAutoFinalize) {
                  const full = await finalizeCandidate(checked);
                  if (runSignal.aborted) {
                    rollbackResolved();
                    proposal = undefined;
                    latestCandidate = undefined;
                    text = options.signal.aborted
                      ? 'Stopped by the user. No proposal was offered.'
                      : 'Run deadline reached. No proposal was offered.';
                  } else {
                    ({ text, isError } = completeCheckResult(full, {
                      ...(script && { scriptId: script.scriptId, hash: script.hash }),
                      ...(script?.recipe && { recipe: script.recipe, parameters: script.parameters }),
                      ...(checked.asset !== undefined && { asset: checked.asset }),
                    }));
                    images = options.config.images ? (full.images ?? checked.images) : undefined;
                    options.onActivity?.(proposal ? `Attempt ${checks} checked. Reviewing the result.` : `Attempt ${checks} needs repair.`);
                  }
                } else {
                  const stage = checkStage;
                  text = JSON.stringify({
                    ok: geometryPassed,
                    stage,
                    // Only what changed against the open design; read_design_report keeps the full detail.
                    ...(!checked.scriptError && { report: compactCheckReport(checked.detailReport ?? checked.report, options.report) }),
                    ...(script && { scriptId: script.scriptId, hash: script.hash }),
                    ...(script?.recipe && { recipe: script.recipe, parameters: script.parameters }),
                    ...(checked.asset !== undefined && { asset: checked.asset }),
                    ...(acceptance.checks.length && { requirements: { ok: acceptance.ok, checks: acceptance.checks } }),
                    ...(checked.scriptError && { scriptError: checked.scriptError }),
                    next: checkNextStep({
                      ...checked,
                      ok: geometryPassed,
                      stage,
                      requirements: acceptance.checks,
                      consecutiveStabilityFailures,
                    }),
                  });
                  isError = !!checked.scriptError;
                  images = options.config.images ? checked.images : undefined;
                  options.onActivity?.(checked.ok ? `Attempt ${checks} checked. Reviewing the result.` : `Attempt ${checks} needs repair.`);
                }
              }
            } catch (error) {
              rollbackResolved();
              throw error;
            }
          }
        } else
          text = `Unknown tool ${call.name}. Available: ${assistantTools.map(tool => tool.name).join(', ')}. Only the user can apply a proposal.`;
      } catch (error) {
        if (call.name === 'check_design' || call.name === 'check_svg' || call.name === 'finalize_design') {
          proposal = undefined;
          latestCandidate = undefined;
        }
        text = error instanceof Error ? error.message : 'The check failed.';
        isError = true;
      }
      emit({ role: 'tool', callId: call.id, text, ...(images?.length && { images }), ...(isError && { isError }) });
    }
    if (options.signal.aborted) return finish('stopped');
    if (runSignal.aborted) {
      stopReason = 'Run deadline reached.';
      return finish('exhausted');
    }
  }
  return finish('exhausted');
}
