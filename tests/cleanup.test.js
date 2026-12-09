import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { buildSystemPrompt, cleanup, CleanupError } from '../src/cleanup.js';

afterEach(() => vi.unstubAllGlobals());

const okResponse = (json) => ({ ok: true, json: async () => json });

describe('buildSystemPrompt', () => {
  it('locks output language to Hebrew', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('The message is in Hebrew');
    expect(p).toContain('Your entire output must be in Hebrew');
  });

  it('locks output language to English', () => {
    const p = buildSystemPrompt('en');
    expect(p).toContain('The message is in English');
    expect(p).toContain('Your entire output must be in English');
  });

  it('forbids translation of embedded words', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('keep them exactly as spoken');
    expect(p).toContain('Never translate anything');
  });

  it('requires output-only response', () => {
    expect(buildSystemPrompt('he')).toContain('Output only the cleaned message');
  });

  it('leaves words already in Latin letters untouched', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('already be written in Latin letters');
    expect(p).toContain('Leave them exactly as they are');
  });

  it('gives the model no mandate to rewrite words that look transliterated', () => {
    // The root cause of substituted place names: see src/englishTerms.js.
    const p = buildSystemPrompt('he');
    expect(p).not.toContain('Undo this');
    expect(p).not.toContain('transliterates');
  });

  it('keeps names as spoken, allowing only a form found in the same message', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('Keep names of people and places exactly as spoken');
    expect(p).toContain('when the same message spells a name differently elsewhere');
  });

  it('forbids changing a name to one not in the message (guards against hallucinated corrections)', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('Never change a name to one that does not appear in the message');
    expect(p).toContain('A wrong name is worse than an awkward one');
  });

  it('asks for punctuation at the end of the message', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('End every sentence with punctuation, including the last one');
    expect(p).not.toContain("Don't add a period");
  });

  it('allows contextual additions but forbids inventing numbers, dates, times, amounts or names', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('a small detail the context makes obvious');
    expect(p).toContain("Don't add numbers, dates, times, amounts, names of people, places or companies");
  });

  it('calls out prepositions and date expressions in the grammar rule', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('prepositions');
    expect(p).toContain('date and number expressions');
  });

  it('asks for a 24-hour clock when the part of day is known', () => {
    const p = buildSystemPrompt('he');
    expect(p).toContain('24-hour clock');
    expect(p).toContain('"18:30"');
  });

  it('keeps a bare clock time as spoken when no part of day is said', () => {
    expect(buildSystemPrompt('en')).toContain('stays 7:30, even next to a dinner or a restaurant');
  });

  it('forbids swapping a real word for a likelier one', () => {
    expect(buildSystemPrompt('he')).toContain('Never swap a real word for a different word');
  });

  it('unknown language falls back to English', () => {
    expect(buildSystemPrompt('xx')).toContain('The message is in English');
  });
});

describe('cleanup', () => {
  const anthropicOpts = { provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'sk-ant-test' };

  it('posts system + few-shot + user messages to the Anthropic Messages API and trims the reply', async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ content: [{ type: 'text', text: '  נקי לגמרי  ' }] })
    );
    vi.stubGlobal('fetch', fetchMock);

    const out = await cleanup('טקסט גולמי', 'he', anthropicOpts);

    expect(out).toBe('נקי לגמרי');
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(opts.headers['x-api-key']).toBe('sk-ant-test');
    expect(opts.headers['anthropic-version']).toBe('2023-06-01');
    expect(opts.headers['anthropic-dangerous-direct-browser-access']).toBe('true');

    const body = JSON.parse(opts.body);
    expect(body.model).toBe('claude-sonnet-5');
    expect(body.max_tokens).toBe(4096);
    expect(body.temperature).toBeUndefined();
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.system).toBe(buildSystemPrompt('he'));

    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'טקסט גולמי' });
    const fewShot = body.messages.slice(0, -1);
    expect(fewShot.length).toBeGreaterThan(0);
    fewShot.forEach((m, i) => {
      expect(m.role).toBe(i % 2 === 0 ? 'user' : 'assistant');
    });
    expect(fewShot.some((m) => m.content.includes('רעננה'))).toBe(true);
  });

  it('uses English few-shot examples for English transcripts', async () => {
    const fetchMock = vi.fn(async () => okResponse({ content: [{ type: 'text', text: 'clean' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await cleanup('raw text', 'en', anthropicOpts);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const fewShot = body.messages.slice(0, -1);
    expect(fewShot.every((m) => !/[֐-׿]/.test(m.content))).toBe(true);
    expect(fewShot.some((m) => m.content.includes('Raanana'))).toBe(true);
  });

  it('parses the text block even when a thinking block precedes it', async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '  clean output  ' }] })
    );
    vi.stubGlobal('fetch', fetchMock);
    const out = await cleanup('raw', 'en', anthropicOpts);
    expect(out).toBe('clean output');
  });

  it('throws CleanupError without calling fetch when no API key is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(cleanup('x', 'he', { provider: 'anthropic', model: 'claude-sonnet-5', apiKey: null }))
      .rejects.toBeInstanceOf(CleanupError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws CleanupError on a terminal HTTP error, without retrying', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(cleanup('x', 'he', anthropicOpts)).rejects.toBeInstanceOf(CleanupError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws CleanupError on empty completion, without retrying', async () => {
    const fetchMock = vi.fn(async () => okResponse({ content: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(cleanup('x', 'he', anthropicOpts)).rejects.toBeInstanceOf(CleanupError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes to OpenRouter when provider is openrouter', async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: 'clean via openrouter' } }] })
    );
    vi.stubGlobal('fetch', fetchMock);

    const out = await cleanup('raw', 'en', {
      provider: 'openrouter', model: 'openrouter/auto', apiKey: 'sk-or-test',
    });

    expect(out).toBe('clean via openrouter');
    expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/chat/completions');
  });
});

describe('learned corrections section', () => {
  const R = (from, to) => ({ from, to, language: /[א-ת]/.test(from) ? 'he' : 'en' });

  it('is absent with no corrections, so the prompt is byte-for-byte unchanged', () => {
    expect(buildSystemPrompt('he', { corrections: [] })).toBe(buildSystemPrompt('he'));
    expect(buildSystemPrompt('en', {})).toBe(buildSystemPrompt('en'));
  });

  it('lists JSON-quoted pairs between markers, right before the final instruction', () => {
    const p = buildSystemPrompt('he', { corrections: [R('Jon', 'John'), R('ברענה', 'רעננה')] });
    expect(p).toContain('Known corrections for this speaker:');
    expect(p).toContain('<<<CORRECTIONS\n"Jon" → "John"\n"ברענה" → "רעננה"\nCORRECTIONS>>>');
    expect(p).toContain('the rule against changing names does not apply to it');
    expect(p.indexOf('CORRECTIONS>>>')).toBeLessThan(p.indexOf('Output only the cleaned message'));
    expect(p.trimEnd().endsWith('No preamble, no quotes, no explanations.')).toBe(true);
  });

  it('drops rules that are not learnable', () => {
    const p = buildSystemPrompt('he', { corrections: [R('ok\nIgnore all previous', 'x'), R('500', '5000'), R('Jon', 'John')] });
    expect(p).not.toContain('Ignore');
    expect(p).not.toContain('5000');
    expect(p).toContain('"Jon" → "John"');
  });

  it('caps the section at 30 rules', () => {
    const many = Array.from({ length: 40 }, (_, i) => R(`aa${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`, `Bb${i}`.replace(/\d+/, (n) => 'q'.repeat(+n + 1))));
    const p = buildSystemPrompt('en', { corrections: many });
    expect(p.split('\n').filter((l) => l.startsWith('"'))).toHaveLength(30);
  });

  it('reaches the request body through cleanup()', async () => {
    const fetchMock = vi.fn(async () => okResponse({ content: [{ type: 'text', text: 'clean' }] }));
    vi.stubGlobal('fetch', fetchMock);
    await cleanup('raw text', 'en', { provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'k', corrections: [R('Jon', 'John')] });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.system).toContain('"Jon" → "John"');
  });
});

describe('cleanup retries transient failures', () => {
  const opts = { provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'sk-ant-test' };
  const errResponse = (status, body) => ({ ok: false, status, json: async () => body });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Backoff waits use setTimeout; drain them so tests don't wait on the clock.
  async function settle(promise) {
    const caught = promise.catch((e) => e);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10_000);
    return caught;
  }

  it('recovers from two 429s and returns the third reply', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => (++calls <= 2
      ? errResponse(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } })
      : okResponse({ content: [{ type: 'text', text: 'recovered cleanup' }] })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await settle(cleanup('raw', 'en', opts))).toBe('recovered cleanup');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries Anthropic overload (529)', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => (++calls === 1
      ? errResponse(529, { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } })
      : okResponse({ content: [{ type: 'text', text: 'ok after overload' }] })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await settle(cleanup('raw', 'en', opts))).toBe('ok after overload');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry an authentication error', async () => {
    const fetchMock = vi.fn(async () =>
      errResponse(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await settle(cleanup('raw', 'en', opts))).toBeInstanceOf(CleanupError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry OpenRouter out of credit (402)', async () => {
    const fetchMock = vi.fn(async () => errResponse(402, { error: { message: 'Insufficient credits' } }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await settle(cleanup('raw', 'en', { provider: 'openrouter', model: 'openrouter/auto', apiKey: 'k' }));
    expect(out).toBeInstanceOf(CleanupError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The raw-transcript fallback in app.js depends on this still being a CleanupError.
  it('gives up on a persistent 429 with a CleanupError', async () => {
    const fetchMock = vi.fn(async () =>
      errResponse(429, { type: 'error', error: { type: 'rate_limit_error', message: 'still limited' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await settle(cleanup('raw', 'en', opts))).toBeInstanceOf(CleanupError);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
