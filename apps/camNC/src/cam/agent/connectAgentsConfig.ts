export const kDefaultMcpUrl = 'https://mcp.camnc.app/mcp';

export type ChatAgentClientId = 'claude' | 'chatgpt' | 'gemini' | 'antigravity';

export interface ChatAgentGuide {
  id: ChatAgentClientId;
  label: string;
  steps: [string, string, string];
}

export const kChatAgentGuides: readonly ChatAgentGuide[] = [
  {
    id: 'claude',
    label: 'Claude',
    steps: [
      'Open Settings -> Connectors in Claude and choose Add custom connector.',
      'Paste the camNC MCP URL above and save.',
      'Sign in with your camNC account when prompted, then ask Claude to build or edit a design.',
    ],
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    steps: [
      'Open Settings -> Apps & Connectors in ChatGPT and add a new MCP connector.',
      'Paste the camNC MCP URL above with OAuth authentication.',
      'Authorize with your camNC account and use the connector in chat.',
    ],
  },
  {
    id: 'gemini',
    label: 'Gemini',
    steps: [
      'Open your Gemini MCP connector settings and add the camNC MCP URL above with OAuth.',
      'Set read-only tools on the connector page to Always allow so multi-step checks run without repeated prompts.',
      'Complete OAuth sign-in, then mention @camNC (or your connector name) in chat to start designing.',
    ],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    steps: [
      'Open MCP Servers in Antigravity and add a remote HTTP server.',
      'Paste the camNC MCP URL above and connect via OAuth with your camNC account.',
      'Keep camNC open (or enable Chat link in Part Studio to share the open design).',
    ],
  },
];

export function resolveMcpUrl(envUrl = import.meta.env.VITE_MCP_URL as string | undefined): string {
  const trimmed = envUrl?.trim();
  return trimmed || kDefaultMcpUrl;
}
