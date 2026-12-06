import { env } from '../config/env.js';

function selectModel(capability = 'default') {
  switch (capability) {
    case 'classification':
      return env.openrouter.classificationModel;
    case 'content':
      return env.openrouter.contentModel;
    case 'reply':
      return env.openrouter.replyModel;
    default:
      return env.openrouter.defaultModel;
  }
}

function extractJsonText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fencedMatch) return fencedMatch[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

async function callOpenRouter({ model, messages, temperature = 0.3, expectJson = false, maxTokens = 2200 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.openrouter.timeoutMs);

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (expectJson) {
    body.response_format = { type: 'json_object' };
  }

  const startedAt = Date.now();
  try {
    const response = await fetch(`${env.openrouter.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.openrouter.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': env.frontendUrl,
        'X-Title': 'SM Management AI Agency',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Provider HTTP ${response.status}: ${errText.slice(0, 160)}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty completion content from LLM provider.');
    }

    return {
      content,
      modelUsed: data.model || model,
      usage: data.usage || null,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Provider-independent LLM Gateway backed by OpenRouter with automatic model fallback
 * and optional Zod schema validation.
 */
export async function generateStructured({
  capability = 'default',
  systemPrompt,
  userPrompt,
  schema = null,
  temperature = 0.3,
  maxTokens = 2400,
  offlineFallback = null,
}) {
  if (process.env.LLM_OFFLINE_MODE === 'true' || !env.openrouter.apiKey) {
    if (offlineFallback) {
      const data = await offlineFallback();
      return {
        data,
        meta: {
          provider: 'deterministic-fallback',
          modelUsed: 'offline-heuristic',
          latencyMs: 1,
          usedFallback: true,
        },
      };
    }
    throw new Error('LLM provider API key is not configured.');
  }

  const primaryModel = selectModel(capability);
  const modelsToTry = [primaryModel];
  if (env.openrouter.fallbackModel && env.openrouter.fallbackModel !== primaryModel) {
    modelsToTry.push(env.openrouter.fallbackModel);
  }

  const messages = [
    {
      role: 'system',
      content: `${systemPrompt}\n\nIMPORTANT: Return valid JSON only. Do not include markdown prose outside the JSON object.`,
    },
    { role: 'user', content: userPrompt },
  ];

  let lastError = null;
  for (const model of modelsToTry) {
    try {
      const result = await callOpenRouter({
        model,
        messages,
        temperature,
        expectJson: true,
        maxTokens,
      });

      const parsed = JSON.parse(extractJsonText(result.content));
      const validated = schema ? schema.parse(parsed) : parsed;

      return {
        data: validated,
        meta: {
          provider: 'openrouter',
          modelUsed: result.modelUsed,
          latencyMs: result.latencyMs,
          usage: result.usage,
          usedFallback: model !== primaryModel,
        },
      };
    } catch (err) {
      lastError = err;
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'warn',
          event: 'llm_model_attempt_failed',
          model,
          capability,
          reason: err?.message?.slice(0, 180) || 'Unknown error',
        })
      );
    }
  }

  if (offlineFallback) {
    const data = await offlineFallback();
    return {
      data,
      meta: {
        provider: 'degraded-fallback',
        modelUsed: 'offline-heuristic',
        latencyMs: 0,
        usedFallback: true,
        providerErrorSummary: lastError?.message?.slice(0, 120) || 'Provider unavailable',
      },
    };
  }

  throw new Error('AI completion failed across configured models.');
}

export async function generateText({
  capability = 'default',
  systemPrompt,
  userPrompt,
  temperature = 0.4,
  maxTokens = 1400,
  offlineFallback = null,
}) {
  if (process.env.LLM_OFFLINE_MODE === 'true' || !env.openrouter.apiKey) {
    if (offlineFallback) {
      return {
        text: await offlineFallback(),
        meta: { provider: 'deterministic-fallback', modelUsed: 'offline-heuristic', usedFallback: true },
      };
    }
    throw new Error('LLM provider API key is not configured.');
  }

  const primaryModel = selectModel(capability);
  const modelsToTry = [primaryModel, env.openrouter.fallbackModel].filter(Boolean);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  for (const model of modelsToTry) {
    try {
      const result = await callOpenRouter({
        model,
        messages,
        temperature,
        expectJson: false,
        maxTokens,
      });
      return {
        text: result.content.trim(),
        meta: {
          provider: 'openrouter',
          modelUsed: result.modelUsed,
          latencyMs: result.latencyMs,
          usage: result.usage,
          usedFallback: model !== primaryModel,
        },
      };
    } catch (err) {
      console.warn(`Text completion attempt failed on ${model}: ${err?.message?.slice(0, 140)}`);
    }
  }

  if (offlineFallback) {
    return {
      text: await offlineFallback(),
      meta: { provider: 'degraded-fallback', modelUsed: 'offline-heuristic', usedFallback: true },
    };
  }

  throw new Error('AI text generation failed across configured models.');
}

/**
 * Uses OpenRouter's native web search plugin (`plugins: [{ id: 'web' }]`) to retrieve live cited
 * public URLs and excerpts without brittle HTML scraping or anti-bot challenges.
 */
export async function searchWebWithOpenRouter({
  query,
  allowedDomains = [],
  specifiedWebsitesOnly = false,
  maxResults = 4,
}) {
  if (process.env.LLM_OFFLINE_MODE === 'true' || !env.openrouter.apiKey) {
    return [];
  }

  const cleanQuery = String(query || '').trim().slice(0, 220);
  if (!cleanQuery) return [];

  const domainHint =
    specifiedWebsitesOnly && allowedDomains.length > 0
      ? ` Restrict results to domains: ${allowedDomains.join(', ')}.`
      : '';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(env.openrouter.timeoutMs || 30000, 35000));

  try {
    const response = await fetch(`${env.openrouter.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.openrouter.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': env.frontendUrl,
        'X-Title': 'SM Management Research Gateway',
      },
      body: JSON.stringify({
        model: env.openrouter.defaultModel || 'openai/gpt-4o-mini',
        plugins: [{ id: 'web', max_results: maxResults }],
        messages: [
          {
            role: 'user',
            content: `Search current authoritative public web sources for: ${cleanQuery}.${domainHint}
Always search the live web plugin even for broad news, headline, date, or market trend requests, and cite 2 to ${maxResults} real accessible source URLs inline alongside key factual points.`,
          },
        ],
        max_tokens: 900,
      }),
      signal: controller.signal,
    });

    if (!response.ok) return [];
    const data = await response.json().catch(() => ({}));
    const rawContent = String(data?.choices?.[0]?.message?.content || '');
    const annotations = data?.choices?.[0]?.message?.annotations || [];
    const seen = new Set();
    const sources = [];

    const pushValidUrl = (rawUrl, title, excerptText) => {
      if (!rawUrl || seen.has(rawUrl)) return;
      try {
        const cleanedUrl = String(rawUrl).replace(/[),.;]+$/, '');
        const parsed = new URL(cleanedUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) return;
        const host = parsed.hostname.toLowerCase();
        if (specifiedWebsitesOnly && allowedDomains.length > 0) {
          const permitted = allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
          if (!permitted) return;
        }
        seen.add(cleanedUrl);
        sources.push({
          url: cleanedUrl,
          hostname: host,
          title: String(title || host).slice(0, 140),
          excerpt: String(excerptText || rawContent || '').slice(0, 2200),
        });
      } catch {
        // Ignore malformed URL
      }
    };

    for (const ann of annotations) {
      if (ann?.type !== 'url_citation' || !ann?.url_citation?.url) continue;
      pushValidUrl(ann.url_citation.url, ann.url_citation.title, ann.url_citation.content || rawContent);
    }

    // Fallback: parse markdown links or direct URLs emitted in content if annotations list omitted any
    if (sources.length < maxResults && rawContent) {
      const mdMatches = [...rawContent.matchAll(/\[([^\]]{3,120})\]\((https?:\/\/[^\s)]+)\)/g)];
      for (const m of mdMatches) {
        pushValidUrl(m[2], m[1], rawContent);
      }
      const bareMatches = rawContent.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/g) || [];
      for (const u of bareMatches) {
        pushValidUrl(u, null, rawContent);
      }
    }

    return sources.slice(0, maxResults);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
