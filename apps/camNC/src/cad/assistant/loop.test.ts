import { createCadDocument, createPlateDocument } from '@wbcnc/cad';
import { editCad } from '@wbcnc/cad-script';
import { describe, expect, it, vi } from 'vitest';
import { assistantQuestion, resumeAssistantMessages, runDesignAssistant, type AssistantRunOptions } from './loop';
import { createAssistantScriptSession } from '@wbcnc/cad-assistant-core';
import { defaultProvider } from '@/lib/ai/keyStore';
import type { AssistantMessage } from '@/lib/ai/provider';

const answer = (name: string, source?: string): AssistantMessage => ({
  role: 'assistant',
  text: '',
  calls: [{ id: crypto.randomUUID(), name, arguments: source === undefined ? {} : { source } }],
});
const setup = (): AssistantRunOptions => {
  const base = createPlateDocument();
  return {
    base,
    config: { ...defaultProvider, model: 'recorded' },
    key: 'private',
    context: 'selected Plate',
    guide: 'Guide',
    examples: { plate: 'example' },
    signal: new AbortController().signal,
    messages: [
      { role: 'user', text: 'No visible screws.' },
      { role: 'user', text: 'Make it wider.' },
    ],
    check: vi.fn(async (_source, start) => ({ ok: true, document: { ...start, name: 'Changed' }, report: { ok: true } })),
  };
};

describe('recorded assistant repair loop', () => {
  it('pairs interrupted tool calls before continuing a conversation', () => {
    const call = answer('check_design', 'interrupted');
    const recovered = resumeAssistantMessages([call]);
    expect(recovered[1]).toMatchObject({ role: 'tool', callId: call.calls![0].id, text: expect.stringMatching(/interrupted/) });
    expect(resumeAssistantMessages(recovered)).toEqual(recovered);
  });
  it('reads tools, repairs on the original snapshot, offers a candidate and preserves earlier constraints', async () => {
    const options = setup();
    const replies = [
      answer('cad_script_guide'),
      answer('check_design', 'first'),
      answer('check_design', 'repaired'),
      { role: 'assistant', text: 'Proposal: wider, with no visible screws.' } as AssistantMessage,
    ];
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async request => {
      expect(request.messages[0].text).toBe('No visible screws.');
      expect(request.system).toContain('selected Plate');
      return replies.shift()!;
    });
    options.check = vi.fn(async (source, start) => {
      expect(start).toEqual(options.base);
      start.parts[0].name = 'Changed in isolated copy';
      return { ok: source === 'repaired', document: start, report: { source } };
    });
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('proposal');
    expect(result.checks).toBe(2);
    expect(options.base.parts[0].name).toBe('Plate');
    expect(result.proposal?.base).toEqual(options.base);
    expect(result.proposal?.document.parts[0].name).toBe('Changed in isolated copy');
    expect(result.messages.filter(message => message.role === 'tool')).toHaveLength(3);
  });

  it('supports a clarifying question without any design change', async () => {
    const options = setup();
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => ({
      role: 'assistant',
      text: 'Question: What height and joints should the stool have?',
    }));
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('question');
    expect(result.proposal).toBeUndefined();
    expect(options.check).not.toHaveBeenCalled();
  });

  it('offers explicit choices and completes the tool protocol before waiting for a reply', async () => {
    const options = setup();
    const question: AssistantMessage = {
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'question-1',
          name: 'ask_user',
          arguments: {
            question: 'Which thickness?',
            choices: ['18 mm', '24 mm'],
          },
        },
      ],
    };
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => question);
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('question');
    expect(assistantQuestion(question)).toEqual({ question: 'Which thickness?', choices: ['18 mm', '24 mm'] });
    expect(result.messages.at(-1)).toMatchObject({ role: 'tool', callId: 'question-1' });
    expect(resumeAssistantMessages(result.messages)).toEqual(result.messages);
    expect(options.request).toHaveBeenCalledTimes(1);
    expect(options.check).not.toHaveBeenCalled();
    expect(result.proposal).toBeUndefined();
  });

  it('keeps optional illustrations in a question and falls back to text when a sketch is invalid', async () => {
    const options = setup();
    const sketches = [{ choiceIndex: 0, shapes: [{ kind: 'rect', coords: [10, 10, 80, 50] }] }];
    const question: AssistantMessage = {
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'visual-question',
          name: 'ask_user',
          arguments: {
            question: 'Which shape?',
            choices: ['Rectangle', 'Ellipse'],
            sketches,
          },
        },
      ],
    };
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => question);
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('question');
    expect(assistantQuestion(question)?.sketches).toEqual(sketches);
    expect(options.request).toHaveBeenCalledTimes(1);
    expect(options.check).not.toHaveBeenCalled();
    question.calls![0].arguments.sketches = [{ choiceIndex: 0, shapes: '<svg onload="bad()" />' }];
    expect(assistantQuestion(question)).toEqual({ question: 'Which shape?', choices: ['Rectangle', 'Ellipse'] });
  });

  it('rejects malformed options and mixed question/edit batches without running their edits', async () => {
    const options = setup();
    const invalid: AssistantMessage = {
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'bad-question',
          name: 'ask_user',
          arguments: {
            question: 'Thickness?',
            choices: ['18 mm', '18 mm'],
          },
        },
      ],
    };
    const mixed: AssistantMessage = {
      ...invalid,
      calls: [
        { id: 'mixed-question', name: 'ask_user', arguments: { question: 'Thickness?', choices: ['18 mm', '24 mm'] } },
        { id: 'mixed-check', name: 'check_design', arguments: { source: 'd => {}' } },
      ],
    };
    const replies: AssistantMessage[] = [invalid, mixed, { role: 'assistant', text: 'Question: what thickness?' }];
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => replies.shift()!);
    const result = await runDesignAssistant(options);
    expect(assistantQuestion(invalid)).toBeUndefined();
    expect(assistantQuestion(mixed)).toBeUndefined();
    expect(result.status).toBe('question');
    expect(result.messages.filter(message => message.role === 'tool')).toHaveLength(3);
    expect(resumeAssistantMessages(result.messages)).toEqual(result.messages);
    expect(options.check).not.toHaveBeenCalled();
  });

  it.each([
    { question: '', choices: ['18 mm', '24 mm'] },
    { question: 'Thickness?', choices: ['18 mm'] },
    { question: 'Thickness?', choices: ['1', '2', '3', '4', '5'] },
    { question: 'Thickness?', choices: ['18 mm', 24] },
    { question: 'Thickness?', choices: ['18 mm', ' '] },
    { question: 'Thickness?', choices: ['18 mm', ' 18 mm '] },
    { question: 'Thickness?', choices: ['18 mm', 'x'.repeat(201)] },
  ])('does not turn malformed question arguments into response buttons: %j', argumentsValue => {
    expect(
      assistantQuestion({
        role: 'assistant',
        text: '',
        calls: [{ id: 'question', name: 'ask_user', arguments: argumentsValue }],
      })
    ).toBeUndefined();
  });

  it('never exposes Apply and bounds both model turns and checked scripts', async () => {
    const options = setup();
    options.maxChecks = 2;
    options.maxTurns = 4;
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async request => {
      expect(request.tools.map(tool => tool.name)).not.toContain('apply');
      return answer('check_design', `script ${crypto.randomUUID()}`);
    });
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('exhausted');
    expect(result.proposal).toBeUndefined();
    expect(options.check).toHaveBeenCalledTimes(2);
    expect(options.request).toHaveBeenCalledTimes(3);
  });

  it('does not offer a previously passing candidate after the last check fails', async () => {
    const options = setup();
    const replies = [
      answer('check_design', 'good'),
      answer('check_design', 'bad'),
      { role: 'assistant', text: 'Please clarify.' } as AssistantMessage,
    ];
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => replies.shift()!);
    options.check = vi.fn(async (source, start) => ({ ok: source === 'good', document: start, report: {} }));
    expect((await runDesignAssistant(options)).proposal).toBeUndefined();
  });

  it('stops without publishing a proposal when aborted during a check', async () => {
    const options = setup();
    const abort = new AbortController();
    options.signal = abort.signal;
    options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async () => answer('check_design', 'd => {}'));
    options.check = vi.fn(async (_source, start) => {
      abort.abort();
      return { ok: true, document: start, report: {} };
    });
    const result = await runDesignAssistant(options);
    expect(result.status).toBe('stopped');
    expect(result.proposal).toBeUndefined();
  });
});

it('uses one final response without execution tools after the last permitted check', async () => {
  const options = setup();
  options.maxChecks = 1;
  options.request = vi.fn(async request =>
    request.toolChoice !== 'none' ? answer('check_design', 'good') : { role: 'assistant' as const, text: 'Proposal: checked.' }
  );
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  expect(result.usage.calls).toBe(2);
  expect(options.check).toHaveBeenCalledTimes(1);
  const final = vi.mocked(options.request).mock.calls[1][0];
  const first = vi.mocked(options.request).mock.calls[0][0];
  // Same system and tools as the first turn keep the cached prefix; tool_choice and a trailing note end the run.
  expect(final.toolChoice).toBe('none');
  expect(final.tools).toEqual(first.tools);
  expect(final.system).toBe(first.system);
  expect(final.messages.at(-1)?.text).toContain('final response');
});

it('reuses an identical script on the same snapshot without spending another check', async () => {
  const options = setup();
  const replies = [
    answer('check_design', 'same'),
    answer('check_design', 'same'),
    { role: 'assistant' as const, text: 'Proposal: checked.' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(options.check).toHaveBeenCalledTimes(1);
  expect(result.checks).toBe(1);
  expect(result.usage.reusedChecks).toBe(1);
});

it.each(['incomplete', 'refused'] as const)('does not publish a candidate for a %s final response', async completion => {
  const options = setup();
  const replies = [answer('check_design', 'good'), { role: 'assistant' as const, text: 'Proposal: checked.', completion }];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('exhausted');
  expect(result.proposal).toBeUndefined();
});

it.each(['', 'Ready', 'Proposal:', 'Question:'])('rejects an ambiguous final response %j', async text => {
  const options = setup();
  const replies = [answer('check_design', 'good'), { role: 'assistant' as const, text }];
  options.request = vi.fn(async () => replies.shift()!);
  expect((await runDesignAssistant(options)).proposal).toBeUndefined();
});

it('does not lose a checked proposal when a later unrelated tool fails', async () => {
  const options = setup();
  options.guideSections = Object.defineProperty({}, 'broken', {
    get() {
      throw new Error('bad section');
    },
  });
  const broken = answer('cad_script_guide');
  broken.calls![0].arguments = { section: 'broken' };
  const replies = [answer('check_design', 'good'), broken, { role: 'assistant' as const, text: 'Proposal: checked.' }];
  options.request = vi.fn(async () => replies.shift()!);
  expect((await runDesignAssistant(options)).status).toBe('proposal');
});

it('explains a Proposal: reply that no passing check backs', async () => {
  const options = setup();
  options.request = vi.fn(async () => ({ role: 'assistant' as const, text: 'Proposal: a tray.' }));
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('exhausted');
  expect(result.stopReason).toContain('no check of it passed');
});

it('requests views only on demand and automatically for the latest reference image', async () => {
  const options = setup();
  options.config.images = true;
  options.messages.push({ role: 'user', text: 'Match this', images: [{ name: 'ref', mediaType: 'image/png', data: 'AA==' }] });
  const replies = [answer('check_design', 'good'), { role: 'assistant' as const, text: 'Proposal: checked.' }];
  options.request = vi.fn(async () => replies.shift()!);
  await runDesignAssistant(options);
  expect(vi.mocked(options.check).mock.calls[0][3]).toEqual({ views: true });
});

it('checks with the cutter the assistant names, as its own check, and refuses an implausible bit', async () => {
  const options = setup();
  const withBit = (bit: unknown) => {
    const call = answer('check_design', 'mortise');
    call.calls![0].arguments.bit = bit;
    return call;
  };
  const replies = [withBit(6), withBit(6), withBit(3), withBit(0), { role: 'assistant' as const, text: 'Proposal: checked.' }];
  const emitted: AssistantMessage[] = [];
  options.onMessage = message => emitted.push(message);
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(vi.mocked(options.check).mock.calls.map(call => call[3])).toEqual([
    { views: false, bit: 6 },
    { views: false, bit: 3 },
  ]);
  expect(result.usage.reusedChecks).toBe(1);
  expect(emitted.filter(message => message.role === 'tool').at(-1)?.text).toContain('flat bit diameter');
});

it('plans the full check with the bit its geometry check named', async () => {
  const options = setup();
  options.finalize = vi.fn(async checked => checked);
  const checkWith6 = answer('check_design', 'mortise');
  checkWith6.calls![0].arguments.bit = 6;
  const replies = [checkWith6, answer('finalize_design'), { role: 'assistant' as const, text: 'Proposal: checked.' }];
  options.request = vi.fn(async () => replies.shift()!);
  await runDesignAssistant(options);
  expect(vi.mocked(options.finalize).mock.calls[0]![0].bit).toBe(6);
});

it('stops before requesting overlarge input and stops when capped provider usage is unknown', async () => {
  const options = setup();
  options.limits = { maxInputCharacters: 1 };
  options.request = vi.fn(async () => answer('cad_script_guide'));
  expect((await runDesignAssistant(options)).status).toBe('exhausted');
  expect(options.request).not.toHaveBeenCalled();
  options.limits = { maxTotalTokens: 1000 };
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('exhausted');
  expect(result.usage.calls).toBe(1);
  expect(result.usage.inputTokens).toBeNull();
  expect(result.stopReason).toContain('unknown');
});

it('passes output and request limits and keeps actual usage on an explicit question', async () => {
  const options = setup();
  options.limits = { maxOutputTokens: 123, maxRequestMs: 456 };
  options.request = vi.fn(async () => ({
    role: 'assistant' as const,
    text: 'Question: Which joint?',
    usage: { inputTokens: 10, outputTokens: 5 },
  }));
  const result = await runDesignAssistant(options);
  expect(vi.mocked(options.request).mock.calls[0][0]).toMatchObject({ maxOutputTokens: 123, timeoutMs: 456 });
  expect(result.usage).toMatchObject({ calls: 1, inputTokens: 10, outputTokens: 5, costUsd: null });
});

it('enforces the image byte budget independently of text length', async () => {
  const options = setup();
  options.config.images = true;
  options.limits = { maxImageBytes: 1 };
  options.messages.push({ role: 'user', text: 'Match', images: [{ name: 'ref', mediaType: 'image/png', data: 'AAAA' }] });
  options.request = vi.fn(async () => ({ role: 'assistant' as const, text: 'Question: How wide?' }));
  const result = await runDesignAssistant(options);
  expect(result.stopReason).toContain('Image');
  expect(options.request).not.toHaveBeenCalled();
});

it('offers detailed report data only when requested', async () => {
  const options = setup();
  options.report = { errors: [], warnings: [], parts: [{ id: 'p', name: 'Plate', features: [{ name: 'Detailed hole' }] }] };
  const read = answer('read_design_report');
  read.calls![0].arguments = { section: 'parts' };
  const replies = [read, { role: 'assistant' as const, text: 'Question: Which hole?' }];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.messages.find(message => message.role === 'tool')?.text).toContain('Detailed hole');
});

it.each(['constructor', '__proto__', 'toString'])('treats inherited guide name %s as unknown', async section => {
  const options = setup();
  options.guideSections = { editing: 'Edit guide' };
  const read = answer('cad_script_guide');
  read.calls![0].arguments = { section };
  const replies = [read, { role: 'assistant' as const, text: 'Question: Which section?' }];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.messages.find(message => message.role === 'tool')?.text).toBe('Unknown guide section. Available: editing');
});

it('counts a failed paid request as unknown usage before surfacing its error', async () => {
  const options = setup();
  options.onUsage = vi.fn();
  options.request = vi.fn(async () => {
    throw new Error('Provider request failed');
  });
  await expect(runDesignAssistant(options)).rejects.toThrow('Provider request failed');
  expect(options.onUsage).toHaveBeenCalledWith(expect.objectContaining({ calls: 1, inputTokens: null, costUsd: null }));
});

it('continues a dollar-capped compatible run without write counts when input pricing explicitly includes writes', async () => {
  const options = setup();
  options.limits = { maxCostUsd: 1 };
  options.pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWritesAtInputPrice: true };
  const replies = [answer('cad_script_guide'), { role: 'assistant' as const, text: 'Question: Which size?' }];
  options.request = vi.fn(async () => ({ ...replies.shift()!, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } }));
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('question');
  expect(result.usage.calls).toBe(2);
  expect(result.usage.costUsd).toBeCloseTo(0.0009);
});

it('keeps sectioned guides and suggested questions available before finalization', async () => {
  const options = setup();
  options.guideSections = { editing: 'Targeted edit instructions' };
  const read = answer('cad_script_guide');
  read.calls![0].arguments = { section: 'editing' };
  const question = answer('ask_user');
  question.calls![0].arguments = { question: 'Which thickness?', choices: ['18 mm', '24 mm'] };
  const replies = [read, question];
  options.request = vi.fn<NonNullable<AssistantRunOptions['request']>>(async request => {
    expect(request.tools.find(tool => tool.name === 'ask_user')).toBeDefined();
    expect(request.tools.find(tool => tool.name === 'cad_script_guide')?.parameters).toMatchObject({
      properties: { section: { type: 'string' } },
    });
    return replies.shift()!;
  });
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('question');
  expect(result.messages.find(message => message.role === 'tool')?.text).toBe('Targeted edit instructions');
  expect(resumeAssistantMessages(result.messages)).toEqual(result.messages);
});

it('does not let suggested questions bypass the final response budget', async () => {
  const options = setup();
  options.maxTurns = 1;
  const question = answer('ask_user');
  question.calls![0].arguments = { question: 'Which thickness?', choices: ['18 mm', '24 mm'] };
  options.request = vi.fn(async request => {
    expect(request.toolChoice).toBe('none');
    return question;
  });
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('exhausted');
  expect(result.stopReason).toContain('execution budget');
  expect(result.messages.at(-1)).toMatchObject({ role: 'tool', callId: question.calls![0].id });
  expect(options.request).toHaveBeenCalledTimes(1);
  expect(options.check).not.toHaveBeenCalled();
});

it('rejects questions and other tools while only finalize_design may run, then finalizes', async () => {
  const options = setup();
  options.maxChecks = 1;
  options.finalize = vi.fn(async checked => checked);
  const question = answer('ask_user');
  question.calls![0].arguments = { question: 'Which thickness?', choices: ['18 mm', '24 mm'] };
  const checkOnly: AssistantMessage = {
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name: 'check_design', arguments: { source: 'good', finalize: false } }],
  };
  const replies = [
    checkOnly,
    question,
    answer('cad_script_guide'),
    answer('finalize_design'),
    { role: 'assistant' as const, text: 'Proposal: checked.' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  // The question and the guide read were refused, so the run went on to the final check instead of stopping to ask.
  expect(result.status).toBe('proposal');
  expect(options.finalize).toHaveBeenCalledTimes(1);
  const refused = result.messages.filter(message => message.role === 'tool' && message.text.includes('only finalize_design remains'));
  expect(refused.map(message => message.callId)).toEqual([question.calls![0].id, expect.any(String)]);
  expect(result.messages.some(message => message.text.includes('Question shown to the user'))).toBe(false);
});

it("returns the final verification's report with the proposal, also after a cached check", async () => {
  const options = setup();
  options.check = vi.fn(async (source, start) => ({
    ok: source === 'good',
    document: { ...start, name: source },
    report: {},
    trustedReport: { warnings: [{ code: 'geometry', message: source }] } as never,
  }));
  options.finalize = vi.fn(async checked => ({
    ...checked,
    trustedReport: { warnings: [{ code: 'toolpath-missing', message: `No tool can cut ${checked.document.name}.` }] } as never,
  }));
  const replies = [
    answer('check_design', 'good'),
    answer('check_design', 'bad'),
    answer('check_design', 'good'),
    answer('finalize_design'),
    { role: 'assistant' as const, text: 'Proposal: checked.' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  // The third check is a cache hit, so the report must come from the candidate, not from the last check that ran.
  expect(options.check).toHaveBeenCalledTimes(2);
  expect(result.report).toEqual({ warnings: [{ code: 'toolpath-missing', message: 'No tool can cut good.' }] });
});

it('budgets the final note before keeping history verbatim, compacting instead of stopping', async () => {
  const options = setup();
  options.maxChecks = 1;
  // An earlier, already superseded check whose script is long; the history fits only without the final note.
  const script = 'x'.repeat(2000);
  const earlier = answer('check_design', script);
  options.messages = [
    { role: 'user', text: 'Make it wider.' },
    earlier,
    { role: 'tool', callId: earlier.calls![0].id, text: '{"ok":false}' },
    { role: 'user', text: 'Try again.' },
  ];
  const sent: AssistantMessage[][] = [];
  options.request = vi.fn(async request => {
    sent.push(request.messages);
    return request.toolChoice !== 'none' ? answer('check_design', 'good') : { role: 'assistant' as const, text: 'Proposal: checked.' };
  });
  // Measure a first run's fixed prompt, then set the limit so the verbatim history plus the note just overflows.
  const probe = await runDesignAssistant({ ...options, request: options.request, limits: {} });
  expect(probe.status).toBe('proposal');
  const finalTurn = sent[1]!;
  const verbatim = JSON.stringify(finalTurn.map(({ images: _images, ...message }) => message)).length;
  const fixed =
    vi.mocked(options.request).mock.calls[1][0].system.length + JSON.stringify(vi.mocked(options.request).mock.calls[1][0].tools).length;
  sent.length = 0;
  vi.mocked(options.request).mockClear();
  const result = await runDesignAssistant({ ...options, limits: { maxInputCharacters: fixed + verbatim - 50 } });
  expect(result.status).toBe('proposal');
  expect(result.stopReason).toBeUndefined();
  // The final turn compacted the superseded long script instead of ending with "Input character budget exceeded".
  expect(JSON.stringify(sent[1])).not.toContain(script);
  expect(sent[1]!.at(-1)?.text).toContain('final response');
});

it('finalizes a multi-part assembly with assembly dimensions and shared board thickness requirements', async () => {
  const base = createCadDocument();
  const built = await editCad(
    base,
    d => {
      d.folder('Dollhouse bed', f => {
        f.variable('board', '3mm');
        const head = f.newPart('Headboard', { thickness: 'board' });
        head.profile.rect({ at: [0, 0], w: 60, h: 50 });
        head.drawOn('front', { offset: '-board' });
        const foot = f.newPart('Footboard', { thickness: 'board' });
        foot.profile.rect({ at: [0, 0], w: 60, h: 30 });
        foot.drawOn('front', { offset: '-100mm' });
        const rail = f.newPart('Center rail', { thickness: 'board' });
        rail.profile.rect({ at: [3, 8], w: 94, h: 14 });
        rail.drawOn('right', { offset: 28.5 });
        f.joint(rail, [head, foot], { style: 'tabs', count: 1, shoulder: 2 });
      });
    },
    { toolpaths: false }
  );
  expect(built.ok).toBe(true);
  const options = setup();
  options.base = base;
  options.requirements = { assemblyWidth: 60, assemblyDepth: 100, assemblyHeight: 50, thickness: 3 };
  options.check = vi.fn(async () => ({
    ok: true,
    document: built.document,
    report: built.report,
    trustedReport: built.report,
    parts: built.parts,
  }));
  options.finalize = vi.fn(async checked => checked);
  const replies: AssistantMessage[] = [
    answer('check_design', 'd => {}'),
    answer('finalize_design'),
    { role: 'assistant', text: 'Proposal: 3 mm dollhouse bed ready to review.' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  expect(result.proposal).toBeDefined();
  expect(options.finalize).toHaveBeenCalledTimes(1);
});

it('persists scriptId and read_design across refinement turns on an unchanged base and invalidates when the base changes', async () => {
  const base = createPlateDocument();
  const scripts = createAssistantScriptSession(base);
  const callTool = (name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name, arguments: args }],
  });

  // Turn 1: initial check on base.
  const turn1 = setup();
  turn1.base = base;
  turn1.scripts = scripts;
  const turn1Replies: AssistantMessage[] = [
    callTool('check_design', { source: 'd => { /* v1 */ }' }),
    { role: 'assistant', text: 'Proposal: initial draft.' },
  ];
  turn1.request = vi.fn(async () => turn1Replies.shift()!);
  const result1 = await runDesignAssistant(turn1);
  expect(result1.status).toBe('proposal');
  const firstCheck = JSON.parse(result1.messages.find(message => message.role === 'tool')!.text) as { scriptId: string; hash: string };
  expect(firstCheck.scriptId).toMatch(/^script-/);

  // Turn 2: follow-up refinement on the unchanged base can read_design({}) and patch scriptId directly.
  const turn2 = setup();
  turn2.base = structuredClone(base);
  turn2.scripts = scripts;
  turn2.messages = [...result1.messages, { role: 'user', text: 'Refine it to v2.' }];
  const turn2Replies: AssistantMessage[] = [
    callTool('read_design', {}),
    callTool('read_design', { scriptId: firstCheck.scriptId }),
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v2' }],
    }),
    callTool('read_design', {}),
    { role: 'assistant', text: 'Proposal: refined to v2.' },
  ];
  turn2.request = vi.fn(async () => turn2Replies.shift()!);
  const result2 = await runDesignAssistant(turn2);
  expect(result2.status).toBe('proposal');
  const turn2Tools = result2.messages.slice(turn2.messages.length).filter(message => message.role === 'tool');
  expect(turn2Tools[0]!.text).toBe('d => { /* v1 */ }');
  expect(turn2Tools[1]!.text).toBe('d => { /* v1 */ }');
  const secondCheck = JSON.parse(turn2Tools[2]!.text) as { ok: boolean; scriptId: string; hash: string };
  expect(secondCheck.ok).toBe(true);
  expect(secondCheck.scriptId).not.toBe(firstCheck.scriptId);
  expect(turn2Tools[3]!.text).toBe('d => { /* v2 */ }');
  expect(vi.mocked(turn2.check)).toHaveBeenCalledWith('d => { /* v2 */ }', expect.anything(), expect.anything(), expect.anything());

  // Turn 3: after the design revision changes (edit/apply/undo), stale scriptIds and read_design({}) are rejected,
  // even if the caller passes the previous session object; a fresh script still works on the new revision.
  const edited = { ...structuredClone(base), revision: base.revision + 1 };
  const turn3 = setup();
  turn3.base = edited;
  turn3.scripts = scripts;
  turn3.messages = [...result2.messages, { role: 'user', text: 'Adjust after applying.' }];
  const turn3Replies: AssistantMessage[] = [
    callTool('read_design', {}),
    callTool('read_design', { scriptId: secondCheck.scriptId }),
    callTool('check_design', {
      scriptId: secondCheck.scriptId,
      expectedHash: secondCheck.hash,
      patches: [{ oldText: 'v2', newText: 'v3' }],
    }),
    callTool('check_design', { source: 'd => { /* fresh */ }' }),
    { role: 'assistant', text: 'Proposal: updated on new revision.' },
  ];
  turn3.request = vi.fn(async () => turn3Replies.shift()!);
  const result3 = await runDesignAssistant(turn3);
  expect(result3.status).toBe('proposal');
  const turn3Tools = result3.messages.slice(turn3.messages.length).filter(message => message.role === 'tool');
  expect(turn3Tools[0]!.text).toContain('No script has been checked');
  expect(turn3Tools[1]!.text).toContain('Unknown scriptId');
  expect(turn3Tools[1]!.isError).toBe(true);
  expect(turn3Tools[2]!.text).toContain('Unknown scriptId');
  expect(turn3Tools[2]!.isError).toBe(true);
  expect(JSON.parse(turn3Tools[3]!.text).ok).toBe(true);
  expect(vi.mocked(turn3.check)).toHaveBeenCalledWith('d => { /* fresh */ }', expect.anything(), expect.anything(), expect.anything());
});

it('does not pollute persisted scriptSession or read_design on invalid views, throwing checks or user abort', async () => {
  const base = createPlateDocument();
  const scripts = createAssistantScriptSession(base, { maxScripts: 2 });
  const callTool = (name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name, arguments: args }],
  });

  // Turn 1: check v1 successfully (uses 1 of 2 maxScripts slots).
  const turn1 = setup();
  turn1.base = base;
  turn1.scripts = scripts;
  const turn1Replies: AssistantMessage[] = [
    callTool('check_design', { source: 'd => { /* v1 */ }' }),
    { role: 'assistant', text: 'Proposal: v1.' },
  ];
  turn1.request = vi.fn(async () => turn1Replies.shift()!);
  const result1 = await runDesignAssistant(turn1);
  expect(result1.status).toBe('proposal');
  const firstCheck = JSON.parse(result1.messages.find(message => message.role === 'tool')!.text) as { scriptId: string; hash: string };

  // Turn 2: invalid views and throwing check must leave read_design({}) at v1 and not burn the remaining maxScripts slot.
  const turn2 = setup();
  turn2.base = structuredClone(base);
  turn2.scripts = scripts;
  turn2.messages = [...result1.messages, { role: 'user', text: 'Try bad views and crashing check.' }];
  turn2.check = vi.fn(async () => {
    throw new Error('Sandbox crashed');
  });
  const turn2Replies: AssistantMessage[] = [
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v-bad-views' }],
      views: ['bogus'],
    }),
    callTool('read_design', {}),
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v-crashed' }],
    }),
    callTool('read_design', {}),
    { role: 'assistant', text: 'Question: Retry?' },
  ];
  turn2.request = vi.fn(async () => turn2Replies.shift()!);
  const result2 = await runDesignAssistant(turn2);
  expect(result2.status).toBe('question');
  const turn2Tools = result2.messages.slice(turn2.messages.length).filter(message => message.role === 'tool');
  expect(turn2Tools[0]!.isError).toBe(true);
  expect(turn2Tools[1]!.text).toBe('d => { /* v1 */ }');
  expect(turn2Tools[2]!.isError).toBe(true);
  expect(turn2Tools[2]!.text).toContain('Sandbox crashed');
  expect(turn2Tools[3]!.text).toBe('d => { /* v1 */ }');

  // Turn 3: user aborts during options.check — scriptId is never returned, so rollback restores latest() to v1 and frees the slot.
  const abort = new AbortController();
  const turn3 = setup();
  turn3.base = structuredClone(base);
  turn3.scripts = scripts;
  turn3.signal = abort.signal;
  turn3.messages = [...result2.messages, { role: 'user', text: 'Abort mid-check.' }];
  turn3.check = vi.fn(async () => {
    abort.abort();
    return { ok: false, document: base, report: {} };
  });
  turn3.request = vi.fn(async () =>
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v-aborted' }],
    })
  );
  const result3 = await runDesignAssistant(turn3);
  expect(result3.status).toBe('stopped');
  expect(scripts.latest(base)?.source).toBe('d => { /* v1 */ }');

  // Turn 4: the second (and final) maxScripts slot is still available and patches v1 cleanly.
  const turn4 = setup();
  turn4.base = structuredClone(base);
  turn4.scripts = scripts;
  turn4.messages = [...result2.messages, { role: 'user', text: 'Patch cleanly.' }];
  const turn4Replies: AssistantMessage[] = [
    callTool('read_design', {}),
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v2' }],
    }),
    { role: 'assistant', text: 'Proposal: v2.' },
  ];
  turn4.request = vi.fn(async () => turn4Replies.shift()!);
  const result4 = await runDesignAssistant(turn4);
  expect(result4.status).toBe('proposal');
  const turn4Tools = result4.messages.slice(turn4.messages.length).filter(message => message.role === 'tool');
  expect(turn4Tools[0]!.text).toBe('d => { /* v1 */ }');
  expect(JSON.parse(turn4Tools[1]!.text).ok).toBe(true);
});

it('rolls back resolved script and frees maxScripts slot when runSignal deadline expires mid-check', async () => {
  const base = createPlateDocument();
  const scripts = createAssistantScriptSession(base, { maxScripts: 2 });
  const callTool = (name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name, arguments: args }],
  });

  // Turn 1: check v1 successfully (uses 1 of 2 maxScripts slots).
  const turn1 = setup();
  turn1.base = base;
  turn1.scripts = scripts;
  const turn1Replies: AssistantMessage[] = [
    callTool('check_design', { source: 'd => { /* v1 */ }' }),
    { role: 'assistant', text: 'Proposal: v1.' },
  ];
  turn1.request = vi.fn(async () => turn1Replies.shift()!);
  const result1 = await runDesignAssistant(turn1);
  expect(result1.status).toBe('proposal');
  const firstCheck = JSON.parse(result1.messages.find(message => message.role === 'tool')!.text) as { scriptId: string; hash: string };

  // Turn 2: maxRunMs expires while check resolves cleanly (not throwing) -> must roll back resolved script and exhaust.
  const turn2 = setup();
  turn2.base = structuredClone(base);
  turn2.scripts = scripts;
  turn2.limits = { maxRunMs: 15 };
  turn2.messages = [...result1.messages, { role: 'user', text: 'Slow check.' }];
  turn2.check = vi.fn(async (_source, _doc, signal) => {
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { ok: true, document: base, report: {} };
  });
  turn2.request = vi.fn(async () =>
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v-deadline' }],
    })
  );
  const result2 = await runDesignAssistant(turn2);
  expect(result2.status).toBe('exhausted');
  expect(result2.stopReason).toBe('Run deadline reached.');
  expect(scripts.latest(base)?.source).toBe('d => { /* v1 */ }');

  // Turn 3: the remaining maxScripts slot was rolled back so v2 still succeeds.
  const turn3 = setup();
  turn3.base = structuredClone(base);
  turn3.scripts = scripts;
  turn3.messages = [...result1.messages, { role: 'user', text: 'Patch cleanly.' }];
  const turn3Replies: AssistantMessage[] = [
    callTool('check_design', {
      scriptId: firstCheck.scriptId,
      expectedHash: firstCheck.hash,
      patches: [{ oldText: 'v1', newText: 'v2' }],
    }),
    { role: 'assistant', text: 'Proposal: v2.' },
  ];
  turn3.request = vi.fn(async () => turn3Replies.shift()!);
  const result3 = await runDesignAssistant(turn3);
  expect(result3.status).toBe('proposal');
});

it('streams accumulated prose deltas via onStreamText and resets on start, completion, and abort', async () => {
  const options = setup();
  const streamed: string[] = [];
  options.onStreamText = text => streamed.push(text);
  const replies: AssistantMessage[] = [answer('check_design', 'good'), { role: 'assistant', text: 'Proposal: streamed.' }];
  options.request = vi.fn(async request => {
    const ext = request as typeof request & { onTextDelta?: (delta: string) => void };
    const next = replies.shift()!;
    if (!next.calls) {
      ext.onTextDelta?.('Proposal: ');
      ext.onTextDelta?.('streamed.');
    }
    return next;
  });
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  expect(streamed).toEqual(['', '', '', 'Proposal: ', 'Proposal: streamed.', '']);

  const abortController = new AbortController();
  const abortStreamed: string[] = [];
  const abortOptions = setup();
  abortOptions.signal = abortController.signal;
  abortOptions.onStreamText = text => abortStreamed.push(text);
  abortOptions.request = vi.fn(async request => {
    const ext = request as typeof request & { onTextDelta?: (delta: string) => void };
    ext.onTextDelta?.('Partial');
    abortController.abort();
    throw new DOMException('Stopped', 'AbortError');
  });
  const aborted = await runDesignAssistant(abortOptions);
  expect(aborted.status).toBe('stopped');
  expect(abortStreamed).toEqual(['', 'Partial', '']);
});

it('defaults reasoningEffort to medium on checks === 0, escalates to high after a check, and respects caller override', async () => {
  const seen: Array<string | undefined> = [];
  const options = setup();
  options.check = vi.fn(async (source, start) => ({ ok: source === 'repaired', document: start, report: {} }));
  const replies: AssistantMessage[] = [
    answer('check_design', 'broken'),
    answer('check_design', 'repaired'),
    { role: 'assistant', text: 'Proposal: repaired.' },
  ];
  options.request = vi.fn(async request => {
    const ext = request as typeof request & { reasoningEffort?: string };
    seen.push(ext.reasoningEffort);
    return replies.shift()!;
  });
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  expect(seen).toEqual(['medium', 'high', 'high']);

  const overrideSeen: Array<string | undefined> = [];
  const overrideOptions = setup();
  overrideOptions.reasoningEffort = 'low';
  overrideOptions.check = vi.fn(async (source, start) => ({ ok: source === 'repaired', document: start, report: {} }));
  const overrideReplies: AssistantMessage[] = [
    answer('check_design', 'broken'),
    answer('check_design', 'repaired'),
    { role: 'assistant', text: 'Proposal: low effort.' },
  ];
  overrideOptions.request = vi.fn(async request => {
    const ext = request as typeof request & { reasoningEffort?: string };
    overrideSeen.push(ext.reasoningEffort);
    return overrideReplies.shift()!;
  });
  await runDesignAssistant(overrideOptions);
  expect(overrideSeen).toEqual(['low', 'low', 'low']);
});

it('rolls back scriptSession and clears proposal when aborted during auto-finalize', async () => {
  const base = createPlateDocument();
  const scripts = createAssistantScriptSession(base);
  const abort = new AbortController();
  const options = setup();
  options.base = base;
  options.scripts = scripts;
  options.signal = abort.signal;
  const drafts: string[] = [];
  options.onDraftProposal = draft => drafts.push(draft.document.name);
  options.finalize = vi.fn(async checked => {
    abort.abort();
    return checked;
  });
  options.request = vi.fn(async () => answer('check_design', 'd => { /* aborted finalize */ }'));
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('stopped');
  expect(result.proposal).toBeUndefined();
  expect(drafts).toEqual(['Changed']);
  expect(scripts.latest(base)).toBeUndefined();
});

it('blocks open-joint-notch candidates, emits retry escape after 2 failures, and persists lastBit across patches', async () => {
  const base = createCadDocument();
  const broken = await editCad(
    base,
    d => {
      const end = d.newPart('End', { thickness: 6 });
      end.profile.rect({ at: [0, 0], w: 60, h: 40 });
      end.drawOn('front', { offset: 0, inward: true });
      const rail = d.newPart('Rail', { thickness: 6 });
      rail.profile.rect({ at: [6, 10], w: 50, h: 16 });
      rail.drawOn('right', { offset: 0 });
      d.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
    },
    { toolpaths: false }
  );
  const fixed = await editCad(
    base,
    d => {
      const end = d.newPart('End', { thickness: 6 });
      end.profile.rect({ at: [0, 0], w: 60, h: 40 });
      end.drawOn('front', { offset: 0, inward: true });
      const rail = d.newPart('Rail', { thickness: 6 });
      rail.profile.rect({ at: [6, 10], w: 50, h: 16 });
      rail.drawOn('right', { offset: 12 });
      d.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
    },
    { toolpaths: false }
  );
  const seenBits: Array<number | undefined> = [];
  const options = setup();
  options.base = base;
  options.check = vi.fn(async (source, _start, _signal, opts) => {
    seenBits.push(opts?.bit);
    const chosen = source.includes('fixed') ? fixed : broken;
    return { ok: true, document: chosen.document, report: chosen.report, trustedReport: chosen.report, parts: chosen.parts };
  });
  options.finalize = vi.fn(async checked => {
    seenBits.push(checked.bit);
    return checked;
  });
  const replies: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: { source: 'd => { /* broken1 */ }', bit: 6 } }] },
    { role: 'assistant', text: '', calls: [{ id: 'c2', name: 'check_design', arguments: { source: 'd => { /* broken2 */ }' } }] },
    { role: 'assistant', text: '', calls: [{ id: 'c3', name: 'check_design', arguments: { source: 'd => { /* fixed */ }' } }] },
    { role: 'assistant', text: 'Proposal: fixed with enclosed slot.' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('proposal');
  const toolTexts = result.messages.filter(m => m.role === 'tool').map(m => m.text);
  expect(JSON.parse(toolTexts[0]!).ok).toBe(false);
  expect(JSON.parse(toolTexts[1]!).next).toContain('interlocking-frame');
  expect(JSON.parse(toolTexts[2]!).ok).toBe(true);
  // bit: 6 persisted onto check 2, check 3, and finalize!
  expect(seenBits).toEqual([6, 6, 6, 6]);
});

it('preserves checked bit across finalize when finalize omits bit, passing cutterCheck and reporting custom bit in cutterFitNotes', async () => {
  const base = createCadDocument();
  const built = await editCad(
    base,
    d => {
      const end = d.newPart('End', { thickness: 6 });
      end.profile.rect({ at: [0, 0], w: 60, h: 40 });
      end.drawOn('front', { offset: 0, inward: true });
      const rail = d.newPart('Rail', { thickness: 6 });
      rail.profile.rect({ at: [6, 10], w: 50, h: 16 });
      rail.drawOn('right', { offset: 12 });
      d.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
    },
    { toolpaths: false }
  );

  // Case 1: user requested 6mm bit, finalize strips bit field (as finalizeBrowserCandidate does).
  const options1 = setup();
  options1.base = base;
  options1.messages = [{ role: 'user', text: 'Build a frame with mortises for a 6 mm bit.' }];
  options1.check = vi.fn(async () => ({
    ok: true,
    document: built.document,
    report: built.report,
    trustedReport: built.report,
    parts: built.parts,
  }));
  options1.finalize = vi.fn(async checked => {
    const { bit: _dropped, ...withoutBit } = checked;
    return withoutBit;
  });
  const replies1: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: { source: 'd => {}', bit: 6 } }] },
    { role: 'assistant', text: 'Proposal: checked with 6 mm bit.' },
  ];
  options1.request = vi.fn(async () => replies1.shift()!);
  const res1 = await runDesignAssistant(options1);
  expect(res1.status).toBe('proposal');

  // Case 2: user did not name a bit, assistant checked with 6mm bit -> cutterFitNotes reports custom 6mm bit, not default 3.175mm.
  const options2 = setup();
  options2.base = base;
  options2.messages = [{ role: 'user', text: 'Build a frame with mortises.' }];
  options2.check = options1.check;
  options2.finalize = options1.finalize;
  const replies2: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'c2', name: 'check_design', arguments: { source: 'd => {}', bit: 6 } }] },
    { role: 'assistant', text: 'Proposal: checked with 6 mm bit.' },
  ];
  options2.request = vi.fn(async () => replies2.shift()!);
  const res2 = await runDesignAssistant(options2);
  expect(res2.status).toBe('proposal');
  const finalAssistantMsg = res2.messages.findLast(m => m.role === 'assistant');
  expect(finalAssistantMsg?.text).toContain('custom ⌀6 mm bit');
  expect(finalAssistantMsg?.text).not.toContain('checked only for the default ⌀3.175 mm bit');
});

it('does not reset consecutiveStabilityFailures on geometry-only passes across repeated complete-stage CAM stability failures, and does not mutate lastBit on resolve error', async () => {
  const base = createCadDocument();
  const built = await editCad(
    base,
    d => {
      const post = d.newPart('Post', { thickness: 18 });
      post.profile.rect({ at: [0, 0], w: 60, h: 120 });
      post.drawOn('right', { offset: 0 });
      const rail = d.newPart('Rail', { thickness: 18 });
      rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
      rail.drawOn('front', { offset: '-21', inward: true });
      d.joint(rail, post, { style: 'tabs', count: 1, shoulder: 5, fit: 0.1, cornerRelief: { dogbone: 1.5 } });
    },
    { toolpaths: false }
  );
  const { inspectCadDocument } = await import('@wbcnc/cad-script');
  const camFail = await inspectCadDocument(structuredClone(built.document), new Map(), { toolpaths: true, bit: 6 });

  const scripts = createAssistantScriptSession(base);
  const options = setup();
  options.base = base;
  options.scripts = scripts;
  options.check = vi.fn(async () => ({
    ok: true,
    document: structuredClone(built.document),
    report: structuredClone(built.report),
    trustedReport: structuredClone(built.report),
    parts: built.parts,
  }));
  options.finalize = vi.fn(async checked => ({
    ...checked,
    ok: true,
    report: structuredClone(camFail.report),
    trustedReport: structuredClone(camFail.report),
    parts: camFail.parts,
  }));

  const replies: AssistantMessage[] = [
    // Bad scriptId with bit: 1.5 throws in scripts.resolve — must NOT mutate scripts.lastBit()!
    { role: 'assistant', text: '', calls: [{ id: 'bad-ref', name: 'check_design', arguments: { scriptId: 'missing-id', bit: 1.5 } }] },
    // Attempt 1: passes geometry-only, auto-finalizes -> fails CAM corner-unreachable (count = 1).
    { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: { source: 'd => { /* v1 */ }', bit: 6 } }] },
    // Attempt 2: passes geometry-only (must NOT reset count!), auto-finalizes -> fails CAM corner-unreachable (count = 2 -> retry escape!).
    { role: 'assistant', text: '', calls: [{ id: 'c2', name: 'check_design', arguments: { source: 'd => { /* v2 */ }' } }] },
    { role: 'assistant', text: 'Question: Should we use a 3 mm bit instead of 6 mm?' },
  ];
  options.request = vi.fn(async () => replies.shift()!);
  const result = await runDesignAssistant(options);
  expect(result.status).toBe('question');
  // bad-ref errored before setting lastBit=1.5, then c1 set bit=6.
  expect(scripts.lastBit?.()).toBe(6);
  const toolMsgs = result.messages.filter(m => m.role === 'tool');
  expect(toolMsgs[0]!.isError).toBe(true);
  const res1 = JSON.parse(toolMsgs[1]!.text) as { ok: boolean; stage: string; next: string };
  expect(res1.ok).toBe(false);
  expect(res1.stage).toBe('complete');
  expect(res1.next).not.toContain('interlocking-frame');
  const res2 = JSON.parse(toolMsgs[2]!.text) as { ok: boolean; stage: string; next: string };
  expect(res2.ok).toBe(false);
  expect(res2.stage).toBe('complete');
  expect(res2.next).toContain('interlocking-frame');
});

it('blocks unrequested two-sided milling by default, then accepts it when the user confirms via ask_user reply', async () => {
  const base = createCadDocument();
  const twoSided = await editCad(
    base,
    d => {
      const divider = d.newPart('Divider', { thickness: 18 });
      divider.profile.rect({ at: [0, 0], w: 300, h: 200 });
      const top = divider.sketchOn('top');
      top.rect({ at: [50, 50], w: 100, h: 20 });
      divider.cut(top.regionAt(100, 60), { depth: 6 });
      const under = divider.sketchOn('underside');
      under.rect({ at: [-150, 120], w: 100, h: 20 });
      divider.cut(under.regionAt(-100, 130), { depth: 6 });
    },
    { toolpaths: false }
  );

  // Turn 1: generic divider request -> check_design blocks two-sided milling, assistant asks user via ask_user.
  const options1 = setup();
  options1.base = base;
  options1.messages = [{ role: 'user', text: 'Build a shelf divider board.' }];
  options1.check = vi.fn(async () => ({
    ok: true,
    document: structuredClone(twoSided.document),
    report: structuredClone(twoSided.report),
    trustedReport: structuredClone(twoSided.report),
    parts: twoSided.parts,
  }));
  const replies1: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: { source: 'd => { /* two-sided */ }' } }] },
    {
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'q1',
          name: 'ask_user',
          arguments: {
            question: 'Blind dados on both faces of Divider require two-sided milling (flipping the board). Is that acceptable?',
            choices: ['Yes, two-sided milling is fine', 'Keep it single-sided'],
          },
        },
      ],
    },
  ];
  options1.request = vi.fn(async () => replies1.shift()!);
  const res1 = await runDesignAssistant(options1);
  expect(res1.status).toBe('question');
  const checkMsg1 = JSON.parse(res1.messages.find(m => m.role === 'tool' && m.callId === 'c1')!.text) as {
    ok: boolean;
    requirements?: { checks: Array<{ requirement: string; passed: boolean }> };
  };
  expect(checkMsg1.ok).toBe(false);
  expect(checkMsg1.requirements?.checks.some(c => c.requirement === 'single-sided milling' && !c.passed)).toBe(true);

  // Turn 2: user answers simply "Yes" -> two-sided milling is now accepted and proposal carries two-sided-milling warning.
  const options2 = setup();
  options2.base = base;
  options2.messages = [...res1.messages, { role: 'user', text: 'Yes' }];
  options2.check = options1.check;
  const replies2: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'c2', name: 'check_design', arguments: { source: 'd => { /* two-sided */ }' } }] },
    { role: 'assistant', text: 'Proposal: divider with blind dados on both faces (two-sided milling).' },
  ];
  options2.request = vi.fn(async () => replies2.shift()!);
  const res2 = await runDesignAssistant(options2);
  expect(res2.status).toBe('proposal');
  expect(res2.report?.warnings.some(w => w.code === 'two-sided-milling')).toBe(true);
});

it('auto-finalizes in one check_design call when only accepted informational disclaimers (two-sided-milling / custom-seating-unverified) are present', async () => {
  const { frameStool } = await import('@wbcnc/cad-script');
  const base = createCadDocument();

  // Case 1: frameStool carries a non-blocking two-sided-milling disclaimer — must still auto-finalize in one call.
  const stool = await editCad(base, frameStool(), { toolpaths: false });
  const stoolOptions = setup();
  stoolOptions.base = base;
  stoolOptions.messages = [{ role: 'user', text: 'Build a 650 mm bar stool.' }];
  stoolOptions.check = vi.fn(async () => ({
    ok: true,
    document: structuredClone(stool.document),
    report: structuredClone(stool.report),
    trustedReport: structuredClone(stool.report),
    parts: stool.parts,
  }));
  stoolOptions.finalize = vi.fn(async checked => ({
    ...checked,
    ok: true,
    report: structuredClone(stool.report),
    trustedReport: structuredClone(stool.report),
    parts: stool.parts,
  }));
  const stoolReplies: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 's1', name: 'check_design', arguments: { source: 'd => { /* frameStool */ }' } }] },
    { role: 'assistant', text: 'Proposal: 650 mm frameStool.' },
  ];
  stoolOptions.request = vi.fn(async () => stoolReplies.shift()!);
  const stoolRes = await runDesignAssistant(stoolOptions);
  expect(stoolRes.status).toBe('proposal');
  expect(stoolOptions.finalize).toHaveBeenCalledTimes(1);
  const stoolTool = JSON.parse(stoolRes.messages.find(m => m.role === 'tool' && m.callId === 's1')!.text) as {
    ok: boolean;
    stage: string;
    next: string;
  };
  expect(stoolTool.ok).toBe(true);
  expect(stoolTool.stage).toBe('complete');
  expect(stoolTool.next).not.toContain('Fix any that matter');
  expect(stoolRes.report?.warnings.some(w => w.code === 'two-sided-milling')).toBe(true);

  // Case 2: explicit custom glued chair carries custom-seating-unverified disclaimer — must also auto-finalize in one call.
  const customChair = await editCad(
    base,
    d => {
      const side = d.newPart('Side', { thickness: 18 });
      side.profile.rect({ at: [0, 0], w: 400, h: 450 });
      side.drawOn('right', { offset: 0 });
      const seat = d.newPart('Seat', { thickness: 18 });
      seat.profile.rect({ at: [18, 40], w: 382, h: 320 });
      seat.drawOn('top', { offset: 360 });
      d.joint(seat, side, { style: 'tabs', count: 2, shoulder: 20 });
    },
    { toolpaths: false }
  );
  const chairOptions = setup();
  chairOptions.base = base;
  chairOptions.messages = [{ role: 'user', text: 'Build a glued custom chair.' }];
  chairOptions.check = vi.fn(async () => ({
    ok: true,
    document: structuredClone(customChair.document),
    report: structuredClone(customChair.report),
    trustedReport: structuredClone(customChair.report),
    parts: customChair.parts,
  }));
  chairOptions.finalize = vi.fn(async checked => ({
    ...checked,
    ok: true,
    report: structuredClone(customChair.report),
    trustedReport: structuredClone(customChair.report),
    parts: customChair.parts,
  }));
  const chairReplies: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'ch1', name: 'check_design', arguments: { source: 'd => { /* custom chair */ }' } }] },
    { role: 'assistant', text: 'Proposal: custom glued chair.' },
  ];
  chairOptions.request = vi.fn(async () => chairReplies.shift()!);
  const chairRes = await runDesignAssistant(chairOptions);
  expect(chairRes.status).toBe('proposal');
  expect(chairOptions.finalize).toHaveBeenCalledTimes(1);
  const chairTool = JSON.parse(chairRes.messages.find(m => m.role === 'tool' && m.callId === 'ch1')!.text) as {
    ok: boolean;
    stage: string;
    next: string;
  };
  expect(chairTool.ok).toBe(true);
  expect(chairTool.stage).toBe('complete');
  expect(chairTool.next).not.toContain('Fix any that matter');
  expect(chairRes.report?.warnings.some(w => w.code === 'custom-seating-unverified')).toBe(true);

  // Case 3: explicitly accepted two-sided divider carries a non-blocking two-sided-milling disclaimer — must auto-finalize in one call.
  const twoSidedDivider = await editCad(
    base,
    d => {
      const divider = d.newPart('Divider', { thickness: 18 });
      divider.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = divider.sketchOn('top');
      top.rect({ at: [20, 20], w: 60, h: 30 });
      divider.cut(top.regionAt(50, 35), { depth: 6 });
      const under = divider.sketchOn('underside');
      under.rect({ at: [-150, 70], w: 60, h: 30 });
      divider.cut(under.regionAt(-120, 85), { depth: 6 });
    },
    { toolpaths: false }
  );
  const dividerOptions = setup();
  dividerOptions.base = base;
  dividerOptions.messages = [{ role: 'user', text: 'Build a divider with pockets on both faces (two-sided milling is fine).' }];
  dividerOptions.check = vi.fn(async () => ({
    ok: true,
    document: structuredClone(twoSidedDivider.document),
    report: structuredClone(twoSidedDivider.report),
    trustedReport: structuredClone(twoSidedDivider.report),
    parts: twoSidedDivider.parts,
  }));
  dividerOptions.finalize = vi.fn(async checked => ({
    ...checked,
    ok: true,
    report: structuredClone(twoSidedDivider.report),
    trustedReport: structuredClone(twoSidedDivider.report),
    parts: twoSidedDivider.parts,
  }));
  const dividerReplies: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'd1', name: 'check_design', arguments: { source: 'd => { /* two-sided divider */ }' } }] },
    { role: 'assistant', text: 'Proposal: two-sided divider.' },
  ];
  dividerOptions.request = vi.fn(async () => dividerReplies.shift()!);
  const dividerRes = await runDesignAssistant(dividerOptions);
  expect(dividerRes.status).toBe('proposal');
  expect(dividerOptions.finalize).toHaveBeenCalledTimes(1);
  const dividerTool = JSON.parse(dividerRes.messages.find(m => m.role === 'tool' && m.callId === 'd1')!.text) as {
    ok: boolean;
    stage: string;
    next: string;
  };
  expect(dividerTool.ok).toBe(true);
  expect(dividerTool.stage).toBe('complete');
  expect(dividerTool.next).not.toContain('Fix any that matter');
  expect(dividerRes.report?.warnings.some(w => w.code === 'two-sided-milling')).toBe(true);
});
