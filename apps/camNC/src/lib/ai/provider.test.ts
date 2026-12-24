import { describe, expect, it, vi } from 'vitest';
import {
  parseProviderMessage,
  providerPayload,
  providerUrl,
  requestAssistant,
  type AssistantMessage,
  type AssistantReasoningEffort,
  type AssistantRequestOptions,
  type ProviderConfig,
} from './provider';
import {
  ASSISTANT_KEY_STORAGE,
  defaultProvider,
  readAssistantCredentials,
  rememberAssistantCredentials,
  setAssistantCredentials,
} from './keyStore';

const config: ProviderConfig = { ...defaultProvider, model: 'recorded-model', images: true };
const tools = [{ name: 'check_design', description: 'Check a design', parameters: { type: 'object', properties: {} } }];

function sseResponse(events: string[], chunkSize = 19): Response {
  const payload = events.join('');
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < payload.length; i += chunkSize) {
        controller.enqueue(encoder.encode(payload.slice(i, i + chunkSize)));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

const sseEvent = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\r\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\r\n\r\n`;
const messages: AssistantMessage[] = [
  { role: 'user', text: 'No visible screws. Make a shelf.', images: [{ name: 'shelf.png', mediaType: 'image/png', data: 'aGVsbG8=' }] },
  { role: 'assistant', text: '', calls: [{ id: 'call-1', name: 'check_design', arguments: { source: 'd => {}' } }] },
  { role: 'tool', callId: 'call-1', text: '{"ok":true}' },
];

describe('assistant provider protocols', () => {
  it('encodes Anthropic tools, results, images and prior user constraints', () => {
    const payload = providerPayload({ config, system: 'Designs only', messages, tools });
    expect(payload).toMatchObject({ model: 'recorded-model', tools: [{ name: 'check_design', input_schema: { type: 'object' } }] });
    expect(JSON.stringify(payload)).toContain('No visible screws');
    expect(JSON.stringify(payload)).toContain('tool_result');
    expect(JSON.stringify(payload)).toContain('image/png');
    expect(
      parseProviderMessage(config, {
        content: [
          { type: 'text', text: 'Ready' },
          { type: 'tool_use', id: '1', name: 'check_design', input: { source: 'x' } },
        ],
      })
    ).toMatchObject({ text: 'Ready', calls: [{ arguments: { source: 'x' } }] });
  });

  it('supports compatible Chat Completions and Responses with preserved reasoning items', () => {
    const chat = { ...config, kind: 'compatible' as const };
    expect(providerUrl(chat)).toBe('https://api.anthropic.com/v1/chat/completions');
    expect(providerPayload({ config: chat, system: 'Designs only', messages, tools })).toMatchObject({
      messages: [
        { role: 'system' },
        { role: 'user' },
        { role: 'assistant', tool_calls: [{ id: 'call-1' }] },
        { role: 'tool', tool_call_id: 'call-1' },
      ],
    });
    expect(
      parseProviderMessage(chat, {
        choices: [
          { message: { content: null, tool_calls: [{ id: '2', function: { name: 'check_design', arguments: '{"source":"x"}' } }] } },
        ],
      }).calls?.[0].arguments
    ).toEqual({ source: 'x' });
    // Gemini 3 refuses a follow-up whose tool calls lack the thought signature it returned with them.
    const signed = parseProviderMessage(chat, {
      choices: [
        {
          message: {
            tool_calls: [
              { id: '3', function: { name: 'read_design', arguments: '{}' }, extra_content: { google: { thought_signature: 'sig' } } },
            ],
          },
        },
      ],
    });
    expect(providerPayload({ config: chat, system: '', messages: [messages[0], signed], tools })).toMatchObject({
      messages: [{}, {}, { tool_calls: [{ id: '3', extra_content: { google: { thought_signature: 'sig' } } }] }],
    });
    const responses = { ...chat, protocol: 'responses' as const };
    const output = [
      { type: 'reasoning', id: 'reason-1', summary: [] },
      { type: 'function_call', call_id: 'call-1', name: 'check_design', arguments: '{}' },
    ];
    const parsed = parseProviderMessage(responses, { output });
    const payload = providerPayload({ config: responses, system: 'Designs only', messages: [messages[0], parsed, messages[2]], tools });
    expect(payload).toMatchObject({ store: false, input: expect.arrayContaining(output) });
    expect(JSON.stringify(payload)).toContain('function_call_output');
  });

  it('forbids tool calls with tool_choice while still offering the tools', () => {
    const chat = { ...config, kind: 'compatible' as const };
    for (const [provider, choice] of [
      [config, { type: 'none' }],
      [chat, 'none'],
      [{ ...chat, protocol: 'responses' as const }, 'none'],
    ] as const) {
      const payload = providerPayload({ config: provider, system: '', messages, tools, toolChoice: 'none' });
      expect(payload).toMatchObject({ tool_choice: choice, tools: [expect.anything()] });
      expect(providerPayload({ config: provider, system: '', messages, tools })).not.toHaveProperty('tool_choice');
    }
  });

  it('requires tool and image capability, validates addresses and refuses malformed calls', () => {
    expect(() => providerPayload({ config: { ...config, tools: false }, system: '', messages, tools })).toThrow(/tools/);
    expect(() => providerPayload({ config: { ...config, images: false }, system: '', messages, tools })).toThrow(/text-only/);
    for (const endpoint of ['http://example.com', 'https://user:secret@example.com', 'https://example.com?key=secret'])
      expect(() => providerUrl({ ...config, endpoint })).toThrow();
    for (const invalid of ['', '   ', 'not-a-url', 'api.openai.com/v1'])
      expect(() => providerUrl({ ...config, endpoint: invalid })).toThrow('Enter a full endpoint URL starting with https:// or http://.');
    expect(providerUrl({ ...config, endpoint: 'http://localhost:1234/v1' })).toContain('localhost');
    expect(() => parseProviderMessage(config, { content: [{ type: 'tool_use', input: [] }] })).toThrow(/invalid/);
  });

  it('keeps every result adjacent to a parallel tool-call batch before adding view images', () => {
    const image = messages[0].images![0];
    const batch: AssistantMessage[] = [
      messages[0],
      {
        role: 'assistant',
        text: '',
        calls: [
          { id: 'a', name: 'check_design', arguments: {} },
          { id: 'b', name: 'cad_script_guide', arguments: {} },
        ],
      },
      { role: 'tool', callId: 'a', text: 'checked', images: [image] },
      { role: 'tool', callId: 'b', text: 'guide' },
    ];
    const chat = providerPayload({ config: { ...config, kind: 'compatible' }, system: '', messages: batch, tools });
    expect((chat.messages as { role: string }[]).map(message => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);
    const responses = providerPayload({
      config: { ...config, kind: 'compatible', protocol: 'responses' },
      system: '',
      messages: batch,
      tools,
    });
    const items = responses.input as { type?: string; role?: string }[];
    expect(items.map(item => item.type ?? item.role)).toEqual([
      'user',
      'assistant',
      'function_call',
      'function_call',
      'function_call_output',
      'function_call_output',
      'user',
    ]);
  });

  it('calls only the chosen provider and keeps keys out of bodies and failures', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'Ready' }] }), { status: 200 })
    );
    const request = { config, system: 'Designs only', messages, tools, key: 'test-private-key', signal: new AbortController().signal };
    expect((await requestAssistant(request, fetcher)).text).toBe('Ready');
    expect(fetcher.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages');
    const options = fetcher.mock.calls[0][1] as RequestInit;
    expect(options.credentials).toBe('omit');
    expect(options.redirect).toBe('error');
    expect(options.body).not.toContain(request.key);
    expect(options.headers).toMatchObject({ 'x-api-key': request.key, 'anthropic-dangerous-direct-browser-access': 'true' });
    await expect(
      requestAssistant(
        request,
        vi.fn(async () => new Response(request.key, { status: 401 }))
      )
    ).rejects.toThrow('HTTP 401');
    await expect(
      requestAssistant(
        request,
        vi.fn(async () => {
          throw Error(request.key);
        })
      )
    ).rejects.toThrow(/browser/);
  });
});

describe('assistant SSE streaming, JSON fallback, and reasoning effort', () => {
  it('streams Anthropic text deltas and preserves signed thinking, tool calls, usage, and stop_reason', async () => {
    const deltas: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async () =>
      sseResponse([
        sseEvent(
          {
            type: 'message_start',
            message: {
              usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 0 },
            },
          },
          'message_start'
        ),
        sseEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start'),
        sseEvent(
          { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Planning ' } },
          'content_block_delta'
        ),
        sseEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'cut.' } }, 'content_block_delta'),
        sseEvent(
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } },
          'content_block_delta'
        ),
        sseEvent({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
        sseEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start'),
        sseEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking ' } }, 'content_block_delta'),
        sseEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'tray.' } }, 'content_block_delta'),
        sseEvent({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
        sseEvent(
          { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-1', name: 'check_design', input: {} } },
          'content_block_start'
        ),
        sseEvent(
          { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"source":' } },
          'content_block_delta'
        ),
        sseEvent(
          { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"d => {}"}' } },
          'content_block_delta'
        ),
        sseEvent({ type: 'content_block_stop', index: 2 }, 'content_block_stop'),
        sseEvent(
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 45, output_tokens_details: { thinking_tokens: 20 } },
          },
          'message_delta'
        ),
        sseEvent({ type: 'message_stop' }, 'message_stop'),
      ])
    );
    const req: AssistantRequestOptions = {
      config: { ...config, model: 'claude-sonnet-5-5' },
      key: 'test-key',
      system: 'Guide',
      messages: [{ role: 'user', text: 'Make a tray.' }],
      tools,
      signal: new AbortController().signal,
      onTextDelta: delta => deltas.push(delta),
    };
    const reply = await requestAssistant(req, fetcher);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ stream: true });
    expect(deltas).toEqual(['Checking ', 'tray.']);
    expect(reply).toMatchObject({
      role: 'assistant',
      text: 'Checking tray.',
      completion: 'complete',
      calls: [{ id: 'call-1', name: 'check_design', arguments: { source: 'd => {}' } }],
      usage: { inputTokens: 130, outputTokens: 45, cacheReadTokens: 100, cacheWriteTokens: 20, reasoningTokens: 20 },
      anthropicContent: [
        { type: 'thinking', thinking: 'Planning cut.', signature: 'sig-abc' },
        { type: 'text', text: 'Checking tray.' },
        { type: 'tool_use', id: 'call-1', name: 'check_design', input: { source: 'd => {}' } },
      ],
    });
    const replay = providerPayload({
      config: req.config,
      system: 'Guide',
      tools,
      messages: [{ role: 'user', text: 'Make a tray.' }, reply, { role: 'tool', callId: 'call-1', text: 'ok' }],
      reasoningEffort: 'high',
    });
    expect(replay).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
    expect((replay.messages as { role: string; content: unknown[] }[]).find(m => m.role === 'assistant')?.content).toEqual(
      reply.anthropicContent
    );
  });

  it('marks incomplete Anthropic streams as incomplete without parsing truncated tool JSON', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      sseResponse([
        sseEvent({ type: 'message_start', message: { usage: { input_tokens: 5 } } }, 'message_start'),
        sseEvent(
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call-1', name: 'check_design', input: {} } },
          'content_block_start'
        ),
        sseEvent(
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"source":"broken' } },
          'content_block_delta'
        ),
        sseEvent({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 100 } }, 'message_delta'),
        sseEvent({ type: 'message_stop' }, 'message_stop'),
      ])
    );
    const reply = await requestAssistant(
      {
        config: { ...config, model: 'claude-sonnet-5-5' },
        key: 'test-key',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Make a tray.' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      fetcher
    );
    expect(reply).toMatchObject({ completion: 'incomplete', calls: [] });
    expect(reply.anthropicContent).toBeUndefined();
  });

  it('streams OpenAI Responses text deltas and assembles completed and incomplete items', async () => {
    const responsesConfig: ProviderConfig = { ...config, kind: 'compatible', protocol: 'responses', model: 'gpt-5.4-mini' };
    const deltas: string[] = [];
    const output = [
      { type: 'reasoning', id: 'rs-1', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working on it.' }] },
      { type: 'function_call', call_id: 'fc-1', name: 'check_design', arguments: '{"source":"d => {}"}' },
    ];
    const fetcher = vi.fn<typeof fetch>(async () =>
      sseResponse([
        sseEvent({ type: 'response.created', response: { status: 'in_progress' } }),
        sseEvent({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Working ' }),
        sseEvent({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'on it.' }),
        sseEvent({
          type: 'response.completed',
          response: {
            status: 'completed',
            output,
            usage: { input_tokens: 50, output_tokens: 25, output_tokens_details: { reasoning_tokens: 10 } },
          },
        }),
      ])
    );
    const reply = await requestAssistant(
      {
        config: responsesConfig,
        key: 'sk-x',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Build' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: delta => deltas.push(delta),
      },
      fetcher
    );
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ stream: true });
    expect(deltas).toEqual(['Working ', 'on it.']);
    expect(reply).toMatchObject({
      text: 'Working on it.',
      completion: 'complete',
      calls: [{ id: 'fc-1', name: 'check_design', arguments: { source: 'd => {}' } }],
      responseItems: output,
      usage: { inputTokens: 50, outputTokens: 25, reasoningTokens: 10 },
    });

    const incompleteReply = await requestAssistant(
      {
        config: responsesConfig,
        key: 'sk-x',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Build' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        sseResponse([
          sseEvent({
            type: 'response.incomplete',
            response: {
              status: 'incomplete',
              output: [{ type: 'function_call', call_id: 'fc-2', name: 'check_design', arguments: '{"broken' }],
            },
          }),
        ])
    );
    expect(incompleteReply).toMatchObject({ completion: 'incomplete', calls: [] });
  });

  it('streams OpenAI-compatible Chat deltas, assembles tool calls + extra_content, and falls back when stream_options is rejected', async () => {
    const chatConfig: ProviderConfig = { ...config, kind: 'compatible', protocol: 'chat', model: 'gemini-3.5-flash' };
    const deltas: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if ('stream_options' in body) {
        return new Response(JSON.stringify({ error: { message: 'Unknown name "stream_options"' } }), { status: 400 });
      }
      return sseResponse([
        sseEvent({ choices: [{ delta: { role: 'assistant', content: 'Checking ' } }] }),
        sseEvent({ choices: [{ delta: { content: 'design.' } }] }),
        sseEvent({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'tc-1',
                    type: 'function',
                    function: { name: 'check_design', arguments: '{"src":' },
                    extra_content: { google: { thought_signature: 'sig-1' } },
                  },
                ],
              },
            },
          ],
        }),
        sseEvent({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '1}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        sseEvent({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 12 } }),
        sseEvent('[DONE]'),
      ]);
    });
    const reply = await requestAssistant(
      {
        config: chatConfig,
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Build' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: delta => deltas.push(delta),
      },
      fetcher
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).not.toHaveProperty('stream_options');
    expect(deltas).toEqual(['Checking ', 'design.']);
    expect(reply).toMatchObject({
      text: 'Checking design.',
      completion: 'complete',
      calls: [{ id: 'tc-1', name: 'check_design', arguments: { src: 1 }, extraContent: { google: { thought_signature: 'sig-1' } } }],
      usage: { inputTokens: 40, outputTokens: 12 },
    });
  });

  it('falls back to JSON parsing when fetch returns application/json despite onTextDelta', async () => {
    const jsonHeader = { 'content-type': 'application/json' };
    const anthropicReply = await requestAssistant(
      {
        config: { ...config, model: 'claude-sonnet-5-5' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        new Response(JSON.stringify({ content: [{ type: 'text', text: 'From JSON' }], stop_reason: 'end_turn' }), {
          status: 200,
          headers: jsonHeader,
        })
    );
    expect(anthropicReply).toMatchObject({ text: 'From JSON', completion: 'complete' });

    const responsesReply = await requestAssistant(
      {
        config: { ...config, kind: 'compatible', protocol: 'responses', model: 'gpt-5.4-mini' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        new Response(
          JSON.stringify({
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses JSON' }] }],
          }),
          { status: 200, headers: jsonHeader }
        )
    );
    expect(responsesReply).toMatchObject({ text: 'Responses JSON', completion: 'complete' });

    const chatReply = await requestAssistant(
      {
        config: { ...config, kind: 'compatible', protocol: 'chat', model: 'gemini-3.5-flash' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'Chat JSON' }, finish_reason: 'stop' }] }), {
          status: 200,
          headers: jsonHeader,
        })
    );
    expect(chatReply).toMatchObject({ text: 'Chat JSON', completion: 'complete' });
  });

  it('maps reasoningEffort cleanly for Anthropic and OpenAI Responses without breaking non-reasoning models or replay', async () => {
    const efforts: AssistantReasoningEffort[] = ['low', 'medium', 'high'];
    for (const effort of efforts) {
      expect(
        providerPayload({
          config: { ...config, model: 'claude-sonnet-5-5' },
          system: 'Guide',
          messages: [{ role: 'user', text: 'Hi' }],
          tools,
          reasoningEffort: effort,
        })
      ).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort } });

      expect(
        providerPayload({
          config: { ...config, kind: 'compatible', protocol: 'responses', model: 'gpt-5.4-mini' },
          system: 'Guide',
          messages: [{ role: 'user', text: 'Hi' }],
          tools,
          reasoningEffort: effort,
        })
      ).toMatchObject({ reasoning: { effort } });
    }

    expect(
      providerPayload({
        config: { ...config, model: 'claude-sonnet-4-5-20250929' },
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        reasoningEffort: 'high',
      })
    ).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 4096 } });

    expect(
      providerPayload({
        config: { ...config, model: 'claude-sonnet-4-5-20250929' },
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        maxOutputTokens: 1024,
        reasoningEffort: 'high',
      })
    ).not.toHaveProperty('thinking');

    // Non-thinking Claude 3.5 and non-reasoning OpenAI models omit thinking/reasoning fields.
    for (const nonReasoning of [
      { ...config, model: 'claude-3-5-sonnet-latest' },
      { ...config, kind: 'compatible' as const, protocol: 'responses' as const, model: 'gpt-4o' },
      { ...config, kind: 'compatible' as const, protocol: 'responses' as const, model: 'gpt-5-chat-latest' },
      { ...config, kind: 'compatible' as const, protocol: 'chat' as const, model: 'gemini-3.5-flash' },
    ]) {
      const encoded = providerPayload({
        config: nonReasoning,
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        reasoningEffort: 'high',
      });
      expect(encoded).not.toHaveProperty('thinking');
      expect(encoded).not.toHaveProperty('output_config');
      expect(encoded).not.toHaveProperty('reasoning');
    }

    // Active tool loop without thinking blocks must not inject thinking: { type: 'enabled' | 'adaptive' }.
    const unsignedToolHistory: AssistantMessage[] = [
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: {} }] },
      { role: 'tool', callId: 'c1', text: 'ok' },
    ];
    expect(
      providerPayload({
        config: { ...config, model: 'claude-sonnet-4-5-20250929' },
        system: 'Guide',
        messages: unsignedToolHistory,
        tools,
        reasoningEffort: 'high',
      })
    ).not.toHaveProperty('thinking');
    expect(
      providerPayload({
        config: { ...config, model: 'claude-sonnet-5-5' },
        system: 'Guide',
        messages: unsignedToolHistory,
        tools,
        reasoningEffort: 'high',
      })
    ).not.toHaveProperty('thinking');
    // A subsequent user message starts a fresh turn where thinking can re-enable safely.
    expect(
      providerPayload({
        config: { ...config, model: 'claude-sonnet-5-5' },
        system: 'Guide',
        messages: [...unsignedToolHistory, { role: 'assistant', text: 'Done.' }, { role: 'user', text: 'Adjust width.' }],
        tools,
        reasoningEffort: 'high',
      })
    ).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });

    // Endpoint rejecting reasoning/thinking params falls back cleanly on 400.
    const fallbackFetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if ('thinking' in body || 'output_config' in body) return new Response('Unsupported', { status: 400 });
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Fallback ok' }], stop_reason: 'end_turn' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const fallbackReply = await requestAssistant(
      {
        config: { ...config, model: 'claude-sonnet-5-5' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        reasoningEffort: 'medium',
      },
      fallbackFetcher
    );
    expect(fallbackFetcher).toHaveBeenCalledTimes(2);
    expect(fallbackReply.text).toBe('Fallback ok');
  });

  it('preserves redacted_thinking, assembles parallel Chat tool calls, and aborts a stalled SSE stream cleanly', async () => {
    const redactedReply = await requestAssistant(
      {
        config: { ...config, model: 'claude-sonnet-5-5' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        sseResponse([
          sseEvent({ type: 'message_start', message: { usage: { input_tokens: 5 } } }, 'message_start'),
          sseEvent(
            { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque-redacted' } },
            'content_block_start'
          ),
          sseEvent({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
          sseEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start'),
          sseEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Ok.' } }, 'content_block_delta'),
          sseEvent({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
          sseEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }, 'message_delta'),
          sseEvent({ type: 'message_stop' }, 'message_stop'),
        ])
    );
    expect(redactedReply.anthropicContent).toEqual([
      { type: 'redacted_thinking', data: 'opaque-redacted' },
      { type: 'text', text: 'Ok.' },
    ]);

    const chatCallsReply = await requestAssistant(
      {
        config: { ...config, kind: 'compatible', protocol: 'chat', model: 'gpt-4o' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: new AbortController().signal,
        onTextDelta: () => {},
      },
      async () =>
        sseResponse([
          sseEvent({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'a', function: { name: 'check_design', arguments: '{"x":1}' } },
                    { index: 1, id: 'b', function: { name: 'read_design', arguments: '' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        ])
    );
    expect(chatCallsReply.calls).toEqual([
      { id: 'a', name: 'check_design', arguments: { x: 1 } },
      { id: 'b', name: 'read_design', arguments: {} },
    ]);

    const controller = new AbortController();
    const deltas: string[] = [];
    const encoder = new TextEncoder();
    const stalledStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode(sseEvent({ choices: [{ delta: { content: 'Start ' } }] })));
      },
    });
    const pending = requestAssistant(
      {
        config: { ...config, kind: 'compatible', protocol: 'chat', model: 'gpt-4o' },
        key: 'k',
        system: 'Guide',
        messages: [{ role: 'user', text: 'Hi' }],
        tools,
        signal: controller.signal,
        onTextDelta: delta => {
          deltas.push(delta);
          controller.abort();
        },
      },
      async () => new Response(stalledStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    );
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(deltas).toEqual(['Start ']);
  });
});

describe('local assistant credentials', () => {
  it('retains a session-only connection across dock remounts and forgets both stores', () => {
    const value = { config, key: 'session-only-test-key' };
    setAssistantCredentials(value, false);
    expect(localStorage.getItem(ASSISTANT_KEY_STORAGE)).toBeNull();
    expect(readAssistantCredentials()).toEqual(value);
    rememberAssistantCredentials(null);
    expect(readAssistantCredentials()).toBeNull();
    expect(localStorage.getItem(ASSISTANT_KEY_STORAGE)).toBeNull();
  });
  it('touches only its dedicated key and forgets it without settings or account sync', () => {
    const entries = new Map<string, string>();
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        entries.set(key, value);
      },
      removeItem: (key: string) => {
        entries.delete(key);
      },
    };
    const value = { config, key: 'private-key' };
    rememberAssistantCredentials(value, storage);
    expect([...entries.keys()]).toEqual([ASSISTANT_KEY_STORAGE]);
    expect(readAssistantCredentials(storage)).toEqual(value);
    rememberAssistantCredentials(null, storage);
    expect(readAssistantCredentials(storage)).toBeNull();
    storage.setItem(ASSISTANT_KEY_STORAGE, '{bad json');
    expect(readAssistantCredentials(storage)).toBeNull();
  });
});
