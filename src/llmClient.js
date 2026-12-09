import { estimateCost } from './pricing.js';
import { classifyAnthropicError, classifyOpenAIError, isNetworkError, readErrorBody } from './api-errors.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ATTRIBUTION_TITLE = 'Voice Note Transcriber';
const ATTRIBUTION_REFERER = 'https://the-transcriber.netlify.app';

// Newer Claude models reject `thinking: { type: 'disabled' }` with a 400, so
// each gets the closest "think as little as possible" setting it accepts.
// Always-thinking models also get output headroom so a short thinking pass
// can't eat into the cleaned text.
function anthropicThinkingParams(model, maxTokens) {
  if (model === 'claude-sonnet-5-5') {
    return { thinking: { type: 'between_tools' } };
  }
  if (model === 'claude-opus-5-5' || model.startsWith('claude-fable-')) {
    return { output_config: { effort: 'low' }, max_tokens: Math.max(maxTokens, 16000) };
  }
  return { thinking: { type: 'disabled' } };
}

// Reports token usage and estimated cost of a completed request. Called even
// when the reply is then rejected (refusal, empty), since it was still billed.
function reportUsage(onUsage, { provider, model, inputTokens = 0, outputTokens = 0, reportedCost }) {
  if (!onUsage) return;
  onUsage({
    provider, model, inputTokens, outputTokens,
    costUsd: estimateCost({ model, inputTokens, outputTokens, reportedCost }),
  });
}

// Errors carry `retryable` so callers that retry (cleanup) can tell a rate limit
// or blip from a bad key or billing problem.
function networkError(err) {
  const e = new Error(`Network error: ${err.message}`);
  e.retryable = isNetworkError(err);
  return e;
}

async function httpError(res, classify) {
  const body = await readErrorBody(res);
  const detail = body?.error?.message;
  const e = new Error(detail ? `Request failed: ${detail}` : `Request failed (HTTP ${res.status})`);
  e.status = res.status;
  e.retryable = classify(res.status, body);
  return e;
}

async function callAnthropic({ model, apiKey, systemPrompt, messages, maxTokens, timeoutMs, onUsage }) {
  let res;
  try {
    res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        ...anthropicThinkingParams(model, maxTokens),
        system: systemPrompt,
        messages,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw await httpError(res, classifyAnthropicError);
  const data = await res.json();
  reportUsage(onUsage, {
    provider: 'anthropic', model,
    inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens,
  });
  if (data.stop_reason === 'refusal') {
    throw new Error('The model declined this request — try again or pick another model');
  }
  const out = data.content?.find((b) => b.type === 'text')?.text?.trim();
  if (!out) throw new Error('Empty response');
  return out;
}

async function callOpenAICompatible({
  provider, model, apiKey, systemPrompt, messages, temperature, jsonMode, timeoutMs, onUsage,
}) {
  const url = provider === 'openrouter' ? OPENROUTER_URL : OPENAI_URL;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = ATTRIBUTION_REFERER;
    headers['X-Title'] = ATTRIBUTION_TITLE;
  }

  const body = {
    model,
    messages: [{ role: 'system', content: systemPrompt }, ...messages],
  };
  if (temperature !== undefined) body.temperature = temperature;
  if (jsonMode) body.response_format = { type: 'json_object' };

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw networkError(err);
  }
  // OpenRouter uses OpenAI's error shape; its out-of-credit status (402) is terminal.
  if (!res.ok) throw await httpError(res, classifyOpenAIError);
  const data = await res.json();
  reportUsage(onUsage, {
    provider, model,
    inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens,
    reportedCost: data.usage?.cost,
  });
  const out = data.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error('Empty response');
  return out;
}

export async function callChatModel({
  provider, model, apiKey, systemPrompt, messages,
  temperature, maxTokens, jsonMode = false, timeoutMs = 60000, onUsage,
}) {
  if (provider === 'anthropic') {
    return callAnthropic({ model, apiKey, systemPrompt, messages, maxTokens, timeoutMs, onUsage });
  }
  if (provider === 'openai' || provider === 'openrouter') {
    return callOpenAICompatible({ provider, model, apiKey, systemPrompt, messages, temperature, jsonMode, timeoutMs, onUsage });
  }
  throw new Error(`Unknown provider: ${provider}`);
}
