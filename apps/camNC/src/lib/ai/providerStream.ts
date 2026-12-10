import type { ProviderConfig } from './provider';

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const mergeDefined = (target: Record<string, unknown>, source: unknown) => {
  for (const [key, value] of Object.entries(record(source))) {
    if (value !== undefined) target[key] = value;
  }
};

/** Reads an SSE byte stream and invokes `onEvent` for every non-`[DONE]` JSON event payload. */
async function readSseEvents(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: unknown) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];
  const dispatch = () => {
    if (!dataLines.length) {
      eventName = '';
      return;
    }
    const raw = dataLines.join('\n');
    const name = eventName;
    eventName = '';
    dataLines = [];
    if (raw === '[DONE]') return;
    onEvent(name, JSON.parse(raw));
  };
  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) processLine(buffer);
    dispatch();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void
): Promise<Record<string, unknown>> {
  const blocks: (Record<string, unknown> & { _inputJson?: string })[] = [];
  let stopReason: unknown;
  const usage: Record<string, unknown> = {};
  let sawEvent = false;
  await readSseEvents(body, (eventName, raw) => {
    const data = record(raw);
    const kind = typeof data.type === 'string' ? data.type : eventName;
    if (kind === 'error') throw new Error('Provider stream error.');
    if (kind === 'ping') return;
    sawEvent = true;
    if (kind === 'message_start') {
      const msg = record(data.message);
      if (msg.stop_reason !== undefined && msg.stop_reason !== null) stopReason = msg.stop_reason;
      mergeDefined(usage, msg.usage);
      return;
    }
    if (kind === 'content_block_start') {
      const index = typeof data.index === 'number' ? data.index : blocks.length;
      const block: Record<string, unknown> & { _inputJson?: string } = { ...record(data.content_block) };
      if (block.type === 'tool_use') block._inputJson = '';
      if (block.type === 'text' && typeof block.text === 'string' && block.text) onTextDelta(block.text);
      blocks[index] = block;
      return;
    }
    if (kind === 'content_block_delta') {
      const index = typeof data.index === 'number' ? data.index : Math.max(0, blocks.length - 1);
      const delta = record(data.delta);
      const block = (blocks[index] ??= {
        type: delta.type === 'thinking_delta' || delta.type === 'signature_delta' ? 'thinking' : 'text',
      });
      if (delta.type === 'text_delta') {
        const text = typeof delta.text === 'string' ? delta.text : '';
        block.text = `${typeof block.text === 'string' ? block.text : ''}${text}`;
        if (text) onTextDelta(text);
      } else if (delta.type === 'thinking_delta') {
        const thinking = typeof delta.thinking === 'string' ? delta.thinking : '';
        block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${thinking}`;
      } else if (delta.type === 'signature_delta') {
        const signature = typeof delta.signature === 'string' ? delta.signature : '';
        block.signature = `${typeof block.signature === 'string' ? block.signature : ''}${signature}`;
      } else if (delta.type === 'input_json_delta') {
        const partial = typeof delta.partial_json === 'string' ? delta.partial_json : '';
        block._inputJson = `${block._inputJson ?? ''}${partial}`;
      }
      return;
    }
    if (kind === 'message_delta') {
      const delta = record(data.delta);
      if (delta.stop_reason !== undefined && delta.stop_reason !== null) stopReason = delta.stop_reason;
      mergeDefined(usage, data.usage);
    }
  });
  if (!sawEvent) throw new Error('The provider returned no message.');
  const interrupted = ['refusal', 'max_tokens', 'pause_turn', 'model_context_window_exceeded'].includes(String(stopReason));
  const content = blocks.filter(Boolean).map(({ _inputJson, ...block }) => {
    if (block.type !== 'tool_use' || !_inputJson) return block;
    // Truncated tool calls on incomplete/refused turns keep raw partial JSON so parseProviderMessage discards calls without throwing.
    return { ...block, input: interrupted ? _inputJson : (JSON.parse(_inputJson) as unknown) };
  });
  return {
    content,
    ...(stopReason !== undefined && { stop_reason: stopReason }),
    ...(Object.keys(usage).length > 0 && { usage }),
  };
}

function ensureResponsesContentPart(item: Record<string, unknown>, contentIndex: number, type: 'output_text' | 'refusal') {
  if (!Array.isArray(item.content)) item.content = [];
  const parts = item.content as Record<string, unknown>[];
  return (parts[contentIndex] ??= { type, ...(type === 'output_text' ? { text: '' } : { refusal: '' }) });
}

async function parseResponsesStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void
): Promise<Record<string, unknown>> {
  let finalResponse: Record<string, unknown> | undefined;
  const outputItems: Record<string, unknown>[] = [];
  let sawEvent = false;
  await readSseEvents(body, (eventName, raw) => {
    const data = record(raw);
    const kind = typeof data.type === 'string' ? data.type : eventName;
    if (kind === 'error') throw new Error('Provider stream error.');
    sawEvent = true;
    const outputIndex = typeof data.output_index === 'number' ? data.output_index : Math.max(0, outputItems.length - 1);
    if (kind === 'response.output_item.added') {
      const index = typeof data.output_index === 'number' ? data.output_index : outputItems.length;
      outputItems[index] = structuredClone(record(data.item));
    } else if (kind === 'response.content_part.added' || kind === 'response.content_part.done') {
      const item = outputItems[outputIndex];
      if (item) {
        if (!Array.isArray(item.content)) item.content = [];
        const contentIndex = typeof data.content_index === 'number' ? data.content_index : 0;
        (item.content as unknown[])[contentIndex] = structuredClone(record(data.part));
      }
    } else if (kind === 'response.output_text.delta') {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (delta) onTextDelta(delta);
      const item = (outputItems[outputIndex] ??= { type: 'message', role: 'assistant', content: [] });
      const part = ensureResponsesContentPart(item, typeof data.content_index === 'number' ? data.content_index : 0, 'output_text');
      part.text = `${typeof part.text === 'string' ? part.text : ''}${delta}`;
    } else if (kind === 'response.output_text.done' && typeof data.text === 'string') {
      const item = (outputItems[outputIndex] ??= { type: 'message', role: 'assistant', content: [] });
      const part = ensureResponsesContentPart(item, typeof data.content_index === 'number' ? data.content_index : 0, 'output_text');
      part.text = data.text;
    } else if (kind === 'response.refusal.delta') {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      const item = (outputItems[outputIndex] ??= { type: 'message', role: 'assistant', content: [] });
      const part = ensureResponsesContentPart(item, typeof data.content_index === 'number' ? data.content_index : 0, 'refusal');
      part.refusal = `${typeof part.refusal === 'string' ? part.refusal : ''}${delta}`;
    } else if (kind === 'response.function_call_arguments.delta') {
      const item = outputItems[outputIndex];
      if (item?.type === 'function_call' && typeof data.delta === 'string') {
        item.arguments = `${typeof item.arguments === 'string' ? item.arguments : ''}${data.delta}`;
      }
    } else if (kind === 'response.function_call_arguments.done' && typeof data.arguments === 'string') {
      const item = outputItems[outputIndex];
      if (item?.type === 'function_call') item.arguments = data.arguments;
    } else if (kind === 'response.output_item.done') {
      if (data.item && typeof data.item === 'object') outputItems[outputIndex] = data.item as Record<string, unknown>;
    } else if (kind === 'response.completed' || kind === 'response.incomplete' || kind === 'response.failed') {
      const resp = record(data.response);
      finalResponse = resp.status ? resp : { ...resp, status: kind.replace('response.', '') };
    }
  });
  if (!sawEvent) throw new Error('The provider returned no message.');
  const assembled = outputItems.filter(Boolean);
  if (finalResponse) {
    if (Array.isArray(finalResponse.output) && (finalResponse.output.length > 0 || assembled.length === 0)) {
      return finalResponse;
    }
    return { ...finalResponse, output: assembled };
  }
  if (assembled.length === 0) throw new Error('The provider returned no message.');
  return { status: 'completed', output: assembled };
}

async function parseChatStream(body: ReadableStream<Uint8Array>, onTextDelta: (delta: string) => void): Promise<Record<string, unknown>> {
  let text = '';
  let refusal = '';
  let finishReason: unknown;
  let usage: Record<string, unknown> | undefined;
  const toolCalls: { id: string; name: string; arguments: string; extra_content?: unknown }[] = [];
  let sawChunk = false;
  await readSseEvents(body, (_eventName, raw) => {
    const data = record(raw);
    if (data.error) throw new Error('Provider stream error.');
    sawChunk = true;
    if (data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage)) {
      usage = data.usage as Record<string, unknown>;
    }
    const choice = Array.isArray(data.choices) && data.choices.length > 0 ? record(data.choices[0]) : undefined;
    if (!choice) return;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = choice.finish_reason;
    const delta = record(choice.delta);
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      onTextDelta(delta.content);
    }
    if (typeof delta.refusal === 'string' && delta.refusal) refusal += delta.refusal;
    if (!Array.isArray(delta.tool_calls)) return;
    for (const rawCall of delta.tool_calls) {
      const tc = record(rawCall);
      const index = typeof tc.index === 'number' ? tc.index : tc.id ? toolCalls.length : Math.max(0, toolCalls.length - 1);
      const entry = (toolCalls[index] ??= { id: '', name: '', arguments: '' });
      if (typeof tc.id === 'string' && tc.id && !entry.id) entry.id = tc.id;
      const fn = record(tc.function);
      if (typeof fn.name === 'string' && fn.name && entry.name !== fn.name) entry.name += fn.name;
      if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
      if (tc.extra_content !== undefined) entry.extra_content = tc.extra_content;
    }
  });
  if (!sawChunk) throw new Error('The provider returned no message.');
  const compactCalls = toolCalls.filter(Boolean);
  const message: Record<string, unknown> = { content: text };
  if (refusal) message.refusal = refusal;
  if (compactCalls.length > 0) {
    message.tool_calls = compactCalls.map(tc => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments || '{}' },
      ...(tc.extra_content !== undefined && { extra_content: tc.extra_content }),
    }));
  }
  return {
    choices: [{ ...(finishReason !== undefined && { finish_reason: finishReason }), message }],
    ...(usage && { usage }),
  };
}

/** Assembles an SSE response stream into the matching non-streaming JSON shape while emitting text deltas. */
export async function parseProviderStream(
  config: ProviderConfig,
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void
): Promise<Record<string, unknown>> {
  if (config.kind === 'anthropic') return parseAnthropicStream(body, onTextDelta);
  if (config.protocol === 'responses') return parseResponsesStream(body, onTextDelta);
  return parseChatStream(body, onTextDelta);
}
