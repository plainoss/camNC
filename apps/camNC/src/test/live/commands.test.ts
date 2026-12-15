import { describe, expect, it, vi } from 'vitest';
import { liveCostUsd } from './commands';
import { livePrice } from './prices';
import { liveProvider } from './page';

vi.mock('@vitest/browser/context', () => ({ commands: {} }));

describe('live harness pricing and providers', () => {
  it('prices Anthropic uncached, 1.25x cache write, cache read, and output tokens', () => {
    // claude-sonnet-5-5: input 3, cached 0.3, output 15 USD / 1M tokens.
    const cost = liveCostUsd('claude-sonnet-5-5', {
      input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(3 + 3.75 + 0.3 + 15, 6);
  });

  it('prices OpenAI cached tokens and Gemini thinking remainder tokens', () => {
    // gpt-5.4-mini: input 0.75, cached 0.075, output 4.5 USD / 1M tokens.
    expect(
      liveCostUsd('gpt-5.4-mini', {
        input_tokens: 2_000_000,
        input_tokens_details: { cached_tokens: 500_000 },
        output_tokens: 1_000_000,
      })
    ).toBeCloseTo(1.5 * 0.75 + 0.5 * 0.075 + 4.5, 6);

    // gemini-3.5-flash: input 1.5, cached 0.15, output 9 USD / 1M tokens.
    expect(
      liveCostUsd('gemini-3.5-flash', {
        prompt_tokens: 1_000_000,
        completion_tokens: 200_000,
        total_tokens: 1_500_000,
      })
    ).toBeCloseTo(1.5 + 0.5 * 9, 6);
  });

  it('includes Opus rate and conservative fallback price for unknown models', () => {
    expect(livePrice('claude-opus-5-5')).toEqual({ input: 15, cached: 1.5, output: 75 });
    expect(livePrice('unknown-future-model')).toEqual({ input: 5, cached: 2, output: 25 });
  });

  it('builds Anthropic provider config and cacheWrite pricing for Claude models', () => {
    const provider = liveProvider('claude-sonnet-5-5');
    expect(provider.config).toEqual({
      kind: 'anthropic',
      endpoint: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5-5',
      protocol: 'chat',
      tools: true,
      images: false,
    });
    expect(provider.pricing).toEqual({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cacheReadUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
    });
  });
});
