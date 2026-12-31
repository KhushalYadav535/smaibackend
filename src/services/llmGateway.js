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

function buildUserMessageContent(userPrompt, imageParts = []) {
  if (!Array.isArray(imageParts) || imageParts.length === 0) {
    return userPrompt;
  }
  const content = [{ type: 'text', text: String(userPrompt || '') }];
  for (const img of imageParts.slice(0, 3)) {
    if (img?.mimeType && img?.base64) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
      });
    }
  }
  return content;
}

function getCandidateModels(capability, hasImages = false) {
  const primaryModel = selectModel(capability);
  if (hasImages) {
    return Array.from(
      new Set([primaryModel, 'openai/gpt-4o-mini', 'google/gemini-2.0-flash-001'].filter(Boolean))
    );
  }
  const modelsToTry = [primaryModel];
  if (env.openrouter.fallbackModel && env.openrouter.fallbackModel !== primaryModel) {
    modelsToTry.push(env.openrouter.fallbackModel);
  }
  return modelsToTry;
}

/**
 * Provider-independent LLM Gateway backed by OpenRouter with automatic model fallback
 * and optional Zod schema validation.
 */
export async function generateStructured({
  capability = 'default',
  systemPrompt,
  userPrompt,
  imageParts = [],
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
  const modelsToTry = getCandidateModels(capability, Array.isArray(imageParts) && imageParts.length > 0);

  const messages = [
    {
      role: 'system',
      content: `${systemPrompt}\n\nIMPORTANT: Return valid JSON only. Do not include markdown prose outside the JSON object.`,
    },
    { role: 'user', content: buildUserMessageContent(userPrompt, imageParts) },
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
    let readableError = 'Provider unavailable';
    if (Array.isArray(lastError?.issues) && lastError.issues.length > 0) {
      readableError = `AI output format mismatch (${lastError.issues
        .slice(0, 3)
        .map((i) => `${(i.path || []).join('.') || 'field'}: ${i.message}`)
        .join('; ')})`;
    } else if (lastError?.message) {
      const msg = String(lastError.message).trim();
      readableError = msg.startsWith('[') ? 'AI response failed output schema validation' : msg.slice(0, 140);
    }
    return {
      data,
      meta: {
        provider: 'degraded-fallback',
        modelUsed: 'offline-heuristic',
        latencyMs: 0,
        usedFallback: true,
        providerErrorSummary: readableError,
      },
    };
  }

  throw new Error('AI completion failed across configured models.');
}

export async function generateText({
  capability = 'default',
  systemPrompt,
  userPrompt,
  imageParts = [],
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
  const modelsToTry = getCandidateModels(capability, Array.isArray(imageParts) && imageParts.length > 0);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildUserMessageContent(userPrompt, imageParts) },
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
  brandContext = '',
  allowedDomains = [],
  specifiedWebsitesOnly = false,
  maxResults = 4,
  timeoutMs = null,
}) {
  if (process.env.LLM_OFFLINE_MODE === 'true' || !env.openrouter.apiKey) {
    return [];
  }

  const cleanQuery = String(query || '').trim().slice(0, 220);
  if (!cleanQuery) return [];

  const cleanContext = String(brandContext || '').trim().slice(0, 200);
  const domainHint =
    specifiedWebsitesOnly && allowedDomains.length > 0
      ? ` Restrict results to domains: ${allowedDomains.join(', ')}.`
      : '';
  const groundingHint = cleanContext
    ? ` Focus strictly on this business/product domain: ${cleanContext}. Ignore unrelated companies that happen to share generic words or test identifiers.`
    : '';

  const now = new Date();
  const todayReadable = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const todayIso = now.toISOString().slice(0, 10);

  const controller = new AbortController();
  const effectiveTimeout = timeoutMs ? Number(timeoutMs) : Math.max(env.openrouter.timeoutMs || 30000, 35000);
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    let response = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(`${env.openrouter.baseUrl}/chat/completions`, {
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
              content: `Current date: ${todayReadable} (${todayIso}). Search current authoritative public web sources for: ${cleanQuery}.${domainHint}${groundingHint}
Always search the live web plugin even for broad news, headline, date, or market trend requests, and cite 2 to ${maxResults} real accessible source URLs inline alongside key factual points. Never cite obsolete 2020–2024 knowledge cutoffs.`,
            },
          ],
          max_tokens: 900,
        }),
        signal: controller.signal,
      });
      if (response.ok) break;
      console.warn(`[web-search] HTTP ${response.status} on attempt ${attempt + 1} for query="${cleanQuery.slice(0, 80)}"`);
      if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
        await new Promise((r) => setTimeout(r, response.status === 429 ? 900 : 450));
        continue;
      }
      break;
    }

    if (!response || !response.ok) return [];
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
          title: String(title || host).replace(/\s+/g, ' ').replace(/(?:\.\.\.|…)+$/g, '').trim(),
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
      const mdMatches = [...rawContent.matchAll(/\[([^\]]{3,200})\]\((https?:\/\/[^\s)]+)\)/g)];
      for (const m of mdMatches) {
        pushValidUrl(m[2], m[1], rawContent);
      }
      const bareMatches = rawContent.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/g) || [];
      for (const u of bareMatches) {
        pushValidUrl(u, null, rawContent);
      }
    }

    return sources.slice(0, maxResults);
  } catch (err) {
    console.warn(`[web-search] Error for query="${cleanQuery.slice(0, 80)}": ${err?.name || 'Error'} ${err?.message || ''}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
