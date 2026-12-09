/** USD per million tokens. gpt-5.4-mini: published list price (2026-11). gemini-3.5-flash: a conservative estimate. */
export const kLivePrices: Record<string, { input: number; cached: number; output: number }> = {
  'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 },
  'gemini-3.5-flash': { input: 1.5, cached: 0.15, output: 9 },
  'claude-sonnet-5-5': { input: 3, cached: 0.3, output: 15 },
  'claude-sonnet-4-6': { input: 3, cached: 0.3, output: 15 },
  'claude-sonnet-4-5-20250929': { input: 3, cached: 0.3, output: 15 },
  'claude-haiku-5-5': { input: 1, cached: 0.1, output: 5 },
  'claude-opus-5-5': { input: 15, cached: 1.5, output: 75 },
};

/** Models without a listed price are booked at this deliberately high rate. */
export const livePrice = (model: string) => kLivePrices[model] ?? { input: 5, cached: 2, output: 25 };
