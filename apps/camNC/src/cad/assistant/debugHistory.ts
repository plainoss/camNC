import type { CadDocument } from '@wbcnc/cad';
import type { AssistantMessage } from '@/lib/ai/provider';

const fence = (text: string, language = '') => {
  // A fence longer than any backtick run inside keeps scripts and reports that contain fences intact.
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length));
  const marks = '`'.repeat(longest + 1);
  return `${marks}${language}\n${text}\n${marks}`;
};

function heading(message: AssistantMessage, index: number) {
  const who = message.role === 'tool' ? 'Tool result' : message.event ? 'App event' : message.role === 'user' ? 'User' : 'Assistant';
  const facts = [
    message.callId && `call ${message.callId}`,
    message.isError && 'error',
    message.completion && message.completion !== 'complete' && message.completion,
    message.latencyMs != null && `${(message.latencyMs / 1000).toFixed(1)} s`,
    message.usage && `tokens in ${message.usage.inputTokens ?? '?'} / out ${message.usage.outputTokens ?? '?'}`,
  ].filter(Boolean);
  return `### ${index + 1}. ${who}${facts.length ? ` (${facts.join(', ')})` : ''}`;
}

/**
 * The whole session-only conversation as Markdown for pasting into a coding agent's chat: every message, every tool
 * call with its full arguments (the scripts), every tool result, and the open design. Images are named, not embedded,
 * and provider replay data (signed thinking, reasoning items) is left out. Messages are stored with the key removed.
 */
export function assistantDebugHistory(
  messages: AssistantMessage[],
  context: { document: CadDocument; connection?: string; requirements?: unknown; at?: Date }
): string {
  const lines = [
    '# camNC design assistant history',
    '',
    `- Exported: ${(context.at ?? new Date()).toISOString()}`,
    `- Design: ${context.document.name} (${context.document.parts.length} parts, unit ${context.document.lengthUnit ?? 'mm'})`,
    ...(context.connection ? [`- Model: ${context.connection}`] : []),
    `- Messages: ${messages.length}`,
  ];
  if (context.requirements && Object.keys(context.requirements).length)
    lines.push('', '## Confirmed brief', '', fence(JSON.stringify(context.requirements, null, 2), 'json'));
  lines.push('', '## Conversation');
  messages.forEach((message, index) => {
    lines.push('', heading(message, index));
    if (message.text.trim()) lines.push('', message.role === 'tool' ? fence(message.text) : message.text);
    for (const image of message.images ?? []) lines.push('', `[image: ${image.name}, ${image.mediaType}]`);
    for (const call of message.calls ?? []) {
      const { source, script, ...rest } = call.arguments as { source?: unknown; script?: unknown };
      const code = typeof source === 'string' ? source : typeof script === 'string' ? script : undefined;
      lines.push('', `Tool call \`${call.name}\` (${call.id})`);
      if (Object.keys(rest).length || code === undefined)
        lines.push('', fence(JSON.stringify(code === undefined ? call.arguments : rest, null, 2), 'json'));
      if (code !== undefined) lines.push('', fence(code, 'js'));
    }
  });
  lines.push('', '## Open design', '', fence(JSON.stringify(context.document), 'json'), '');
  return lines.join('\n');
}
