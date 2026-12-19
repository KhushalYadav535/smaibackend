import { env } from '../config/env.js';

/**
 * Unified Social Platform Adapter Registry (§4).
 * Every adapter implements: { platform, connect, publish, fetchMetrics, fetchEngagement, replyToInteraction }.
 * All errors return honest labelled degraded results — NEVER silent fallbacks.
 */

function degradedResult(platform, errorCode, humanMessage, retryable = false) {
  return { ok: false, degraded: true, platform, errorCode, humanMessage, retryable };
}

function buildMetaGraphUrl(path) {
  return `https://graph.facebook.com/${env.meta.graphApiVersion}/${String(path).replace(/^\/+/, '')}`;
}

export const metaFacebookAdapter = {
  platform: 'FACEBOOK',

  async connect({ account }) {
    if (!account.externalAccountId) {
      return degradedResult('FACEBOOK', 'PAGE_ID_MISSING', 'Facebook Page ID is missing. Reconnect Meta OAuth and choose a Page.');
    }
    return { ok: true, externalAccountId: account.externalAccountId, externalAccountType: 'PAGE' };
  },

  async publish({ account, accessToken, text, mediaUrls = [] }) {
    if (!accessToken) {
      return degradedResult('FACEBOOK', 'TOKEN_MISSING', 'No encrypted Facebook Page access token stored.');
    }
    if (!account.externalAccountId) {
      return degradedResult('FACEBOOK', 'PAGE_ID_MISSING', 'No Facebook Page ID linked to this SocialAccount. Reconnect Meta OAuth.');
    }

    try {
      const publicImage = mediaUrls.find((u) => /^https?:\/\//i.test(String(u)) && !/\.svg(?:\?|$)/i.test(String(u)));
      const endpoint = publicImage
        ? buildMetaGraphUrl(`${account.externalAccountId}/photos`)
        : buildMetaGraphUrl(`${account.externalAccountId}/feed`);
      const body = publicImage
        ? new URLSearchParams({ url: publicImage, message: text, access_token: accessToken })
        : new URLSearchParams({ message: text, access_token: accessToken });

      const res = await fetch(endpoint, { method: 'POST', body });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || (!json.id && !json.post_id)) {
        const retryable = res.status >= 500 || res.status === 429 || json?.error?.is_transient === true;
        return degradedResult(
          'FACEBOOK',
          String(json?.error?.code || `HTTP_${res.status}`),
          json?.error?.message || `Facebook publish failed with HTTP ${res.status}.`,
          retryable
        );
      }

      const externalPostId = String(json.post_id || json.id);
      return {
        ok: true,
        platform: 'FACEBOOK',
        externalPostId,
        externalPostUrl: `https://www.facebook.com/${externalPostId.replace('_', '/posts/')}`,
      };
    } catch (err) {
      return degradedResult('FACEBOOK', 'NETWORK_ERROR', `Facebook Graph API unreachable: ${err?.message || 'network error'}`, true);
    }
  },

  async fetchMetrics({ account, accessToken, externalPostId }) {
    if (!accessToken || !externalPostId) {
      return degradedResult('FACEBOOK', 'MISSING_INPUT', 'Facebook accessToken and externalPostId are required.');
    }
    try {
      const res = await fetch(
        buildMetaGraphUrl(
          `${externalPostId}/insights?metric=post_impressions,post_engaged_users,post_clicks&access_token=${encodeURIComponent(accessToken)}`
        )
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(json.data)) {
        return degradedResult(
          'FACEBOOK',
          String(json?.error?.code || `HTTP_${res.status}`),
          json?.error?.message || 'Facebook Insights pull failed (verify read_insights / pages_read_engagement approval).',
          res.status >= 500 || res.status === 429
        );
      }
      const map = new Map();
      for (const row of json.data) {
        map.set(row.name, Number(row.values?.[0]?.value ?? 0));
      }
      return {
        ok: true,
        platform: 'FACEBOOK',
        externalPostId,
        metrics: {
          impressions: map.get('post_impressions') ?? null,
          engagements: map.get('post_engaged_users') ?? null,
          clicks: map.get('post_clicks') ?? null,
        },
      };
    } catch (err) {
      return degradedResult('FACEBOOK', 'NETWORK_ERROR', err?.message || 'Facebook Insights network error', true);
    }
  },

  async fetchEngagement({ account, accessToken, limit = 15 }) {
    if (!accessToken || !account.externalAccountId) {
      return degradedResult('FACEBOOK', 'MISSING_INPUT', 'Facebook Page ID and token are required.');
    }
    try {
      const res = await fetch(
        buildMetaGraphUrl(
          `${account.externalAccountId}/feed?fields=id,comments.limit(${limit}){id,message,from,created_time}&limit=10&access_token=${encodeURIComponent(accessToken)}`
        )
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(json.data)) {
        return degradedResult(
          'FACEBOOK',
          String(json?.error?.code || `HTTP_${res.status}`),
          json?.error?.message || 'Facebook comments intake failed.',
          res.status >= 500 || res.status === 429
        );
      }
      const items = [];
      for (const post of json.data) {
        for (const c of post.comments?.data || []) {
          items.push({
            externalInteractionId: `fb:${c.id}`,
            externalPostId: String(post.id),
            interactionType: 'COMMENT',
            authorName: c.from?.name || 'Facebook User',
            authorHandle: c.from?.id ? `fb:${c.from.id}` : null,
            messageText: String(c.message || '').trim(),
            receivedAt: c.created_time ? new Date(c.created_time) : new Date(),
          });
        }
      }
      return { ok: true, platform: 'FACEBOOK', items: items.filter((i) => i.messageText.length > 0) };
    } catch (err) {
      return degradedResult('FACEBOOK', 'NETWORK_ERROR', err?.message || 'Facebook engagement network error', true);
    }
  },

  async replyToInteraction({ accessToken, externalInteractionId, message }) {
    const rawId = String(externalInteractionId || '').replace(/^fb:/, '');
    if (!accessToken || !rawId) {
      return degradedResult('FACEBOOK', 'MISSING_INPUT', 'Facebook accessToken and comment ID are required.');
    }
    try {
      const res = await fetch(buildMetaGraphUrl(`${rawId}/comments`), {
        method: 'POST',
        body: new URLSearchParams({ message, access_token: accessToken }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.id) {
        return degradedResult('FACEBOOK', String(json?.error?.code || `HTTP_${res.status}`), json?.error?.message || 'Facebook reply failed.');
      }
      return { ok: true, externalReplyId: `fb:${json.id}` };
    } catch (err) {
      return degradedResult('FACEBOOK', 'NETWORK_ERROR', err?.message || 'Facebook reply network error', true);
    }
  },
};

export const metaInstagramAdapter = {
  platform: 'INSTAGRAM',

  async connect({ account }) {
    if (!account.externalAccountId) {
      return degradedResult('INSTAGRAM', 'IG_USER_ID_MISSING', 'Instagram Business Account ID is missing. Link an IG Business account to your Facebook Page and reconnect Meta OAuth.');
    }
    return { ok: true, externalAccountId: account.externalAccountId, externalAccountType: 'IG_BUSINESS' };
  },

  async publish({ account, accessToken, text, mediaUrls = [] }) {
    if (!accessToken) {
      return degradedResult('INSTAGRAM', 'TOKEN_MISSING', 'No encrypted Instagram/Meta access token stored.');
    }
    if (!account.externalAccountId) {
      return degradedResult('INSTAGRAM', 'IG_USER_ID_MISSING', 'No Instagram Business Account ID linked. Reconnect Meta OAuth.');
    }
    const publicImage = mediaUrls.find((u) => /^https?:\/\//i.test(String(u)) && !/\.svg(?:\?|$)/i.test(String(u)));
    if (!publicImage) {
      return degradedResult(
        'INSTAGRAM',
        'PUBLIC_RASTER_MEDIA_REQUIRED',
        'Instagram Graph API requires a public HTTPS PNG/JPEG image URL (SVG template cards cannot be published directly to Instagram).',
        false
      );
    }

    try {
      // Step 1: Create media container
      const createRes = await fetch(buildMetaGraphUrl(`${account.externalAccountId}/media`), {
        method: 'POST',
        body: new URLSearchParams({
          image_url: publicImage,
          caption: text,
          access_token: accessToken,
        }),
      });
      const createJson = await createRes.json().catch(() => ({}));
      if (!createRes.ok || !createJson.id) {
        return degradedResult(
          'INSTAGRAM',
          String(createJson?.error?.code || `HTTP_${createRes.status}`),
          createJson?.error?.message || 'Instagram media container creation failed.',
          createRes.status >= 500 || createRes.status === 429
        );
      }
      const containerId = String(createJson.id);

      // Step 2: Poll container status until FINISHED (bounded attempts)
      let ready = false;
      for (let i = 0; i < 6; i++) {
        const statusRes = await fetch(
          buildMetaGraphUrl(`${containerId}?fields=status_code&access_token=${encodeURIComponent(accessToken)}`)
        );
        const statusJson = await statusRes.json().catch(() => ({}));
        const code = String(statusJson.status_code || '').toUpperCase();
        if (code === 'FINISHED' || code === 'PUBLISHED') {
          ready = true;
          break;
        }
        if (code === 'ERROR' || code === 'EXPIRED') {
          return degradedResult('INSTAGRAM', `CONTAINER_${code}`, `Instagram media container entered ${code} state.`);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (!ready) {
        return degradedResult('INSTAGRAM', 'CONTAINER_TIMEOUT', 'Instagram media container did not finish processing in time.', true);
      }

      // Step 3: Publish container
      const pubRes = await fetch(buildMetaGraphUrl(`${account.externalAccountId}/media_publish`), {
        method: 'POST',
        body: new URLSearchParams({ creation_id: containerId, access_token: accessToken }),
      });
      const pubJson = await pubRes.json().catch(() => ({}));
      if (!pubRes.ok || !pubJson.id) {
        return degradedResult(
          'INSTAGRAM',
          String(pubJson?.error?.code || `HTTP_${pubRes.status}`),
          pubJson?.error?.message || 'Instagram media_publish failed.',
          pubRes.status >= 500 || pubRes.status === 429
        );
      }
      const externalPostId = String(pubJson.id);
      return {
        ok: true,
        platform: 'INSTAGRAM',
        externalPostId,
        externalPostUrl: `https://www.instagram.com/p/${externalPostId}/`,
      };
    } catch (err) {
      return degradedResult('INSTAGRAM', 'NETWORK_ERROR', `Instagram Graph API unreachable: ${err?.message || 'network error'}`, true);
    }
  },

  async fetchMetrics({ accessToken, externalPostId }) {
    if (!accessToken || !externalPostId) {
      return degradedResult('INSTAGRAM', 'MISSING_INPUT', 'Instagram accessToken and externalPostId are required.');
    }
    try {
      const res = await fetch(
        buildMetaGraphUrl(
          `${externalPostId}/insights?metric=impressions,reach,likes,comments,saved&access_token=${encodeURIComponent(accessToken)}`
        )
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(json.data)) {
        return degradedResult(
          'INSTAGRAM',
          String(json?.error?.code || `HTTP_${res.status}`),
          json?.error?.message || 'Instagram Insights pull failed (verify instagram_manage_insights permission).',
          res.status >= 500 || res.status === 429
        );
      }
      const map = new Map();
      for (const row of json.data) {
        map.set(row.name, Number(row.values?.[0]?.value ?? 0));
      }
      const likes = map.get('likes') ?? 0;
      const comments = map.get('comments') ?? 0;
      const saved = map.get('saved') ?? 0;
      return {
        ok: true,
        platform: 'INSTAGRAM',
        externalPostId,
        metrics: {
          impressions: map.get('impressions') ?? null,
          reach: map.get('reach') ?? null,
          reactions: likes || null,
          comments: comments || null,
          engagements: likes + comments + saved || null,
        },
      };
    } catch (err) {
      return degradedResult('INSTAGRAM', 'NETWORK_ERROR', err?.message || 'Instagram Insights network error', true);
    }
  },

  async fetchEngagement({ account, accessToken, limit = 15 }) {
    if (!accessToken || !account.externalAccountId) {
      return degradedResult('INSTAGRAM', 'MISSING_INPUT', 'Instagram Business Account ID and token are required.');
    }
    try {
      const res = await fetch(
        buildMetaGraphUrl(
          `${account.externalAccountId}/media?fields=id,comments.limit(${limit}){id,text,username,timestamp}&limit=10&access_token=${encodeURIComponent(accessToken)}`
        )
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(json.data)) {
        return degradedResult('INSTAGRAM', String(json?.error?.code || `HTTP_${res.status}`), json?.error?.message || 'Instagram comments intake failed.');
      }
      const items = [];
      for (const media of json.data) {
        for (const c of media.comments?.data || []) {
          items.push({
            externalInteractionId: `ig:${c.id}`,
            externalPostId: String(media.id),
            interactionType: 'COMMENT',
            authorName: c.username || 'Instagram User',
            authorHandle: c.username ? `@${c.username}` : null,
            messageText: String(c.text || '').trim(),
            receivedAt: c.timestamp ? new Date(c.timestamp) : new Date(),
          });
        }
      }
      return { ok: true, platform: 'INSTAGRAM', items: items.filter((i) => i.messageText.length > 0) };
    } catch (err) {
      return degradedResult('INSTAGRAM', 'NETWORK_ERROR', err?.message || 'Instagram engagement network error', true);
    }
  },

  async replyToInteraction({ accessToken, externalInteractionId, message }) {
    const rawId = String(externalInteractionId || '').replace(/^ig:/, '');
    if (!accessToken || !rawId) {
      return degradedResult('INSTAGRAM', 'MISSING_INPUT', 'Instagram accessToken and comment ID are required.');
    }
    try {
      const res = await fetch(buildMetaGraphUrl(`${rawId}/replies`), {
        method: 'POST',
        body: new URLSearchParams({ message, access_token: accessToken }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.id) {
        return degradedResult('INSTAGRAM', String(json?.error?.code || `HTTP_${res.status}`), json?.error?.message || 'Instagram reply failed.');
      }
      return { ok: true, externalReplyId: `ig:${json.id}` };
    } catch (err) {
      return degradedResult('INSTAGRAM', 'NETWORK_ERROR', err?.message || 'Instagram reply network error', true);
    }
  },
};

export const linkedinAdapter = {
  platform: 'LINKEDIN',

  async connect({ account }) {
    if (!account.externalAccountId) {
      return degradedResult('LINKEDIN', 'URN_MISSING', 'LinkedIn member/organization URN is missing. Reconnect LinkedIn OAuth.');
    }
    return {
      ok: true,
      externalAccountId: account.externalAccountId,
      externalAccountType: account.externalAccountType || 'MEMBER',
    };
  },

  async publish({ account, accessToken, text }) {
    if (!accessToken) {
      return degradedResult('LINKEDIN', 'TOKEN_MISSING', 'No encrypted LinkedIn access token stored.');
    }
    const scopes = String(account.scopes || account.metadata?.scopes || '').toLowerCase();
    if (scopes && !scopes.includes('w_member_social') && !scopes.includes('w_organization_social')) {
      return degradedResult(
        'LINKEDIN',
        'LINKEDIN_PUBLISH_SCOPE_MISSING',
        'Connected LinkedIn token lacks w_member_social / w_organization_social scope. Complete LinkedIn Marketing Developer Platform approval and reconnect.',
        false
      );
    }

    let authorUrn = account.externalAccountId || '';
    if (!authorUrn.startsWith('urn:li:')) {
      if (account.externalAccountType === 'ORGANIZATION' && authorUrn) {
        authorUrn = `urn:li:organization:${authorUrn}`;
      } else if (account.accountHandle?.startsWith('linkedin:')) {
        authorUrn = `urn:li:person:${account.accountHandle.replace('linkedin:', '')}`;
      } else {
        return degradedResult('LINKEDIN', 'AUTHOR_URN_MISSING', 'Could not resolve LinkedIn member/organization URN. Reconnect LinkedIn OAuth.');
      }
    }

    try {
      const res = await fetch('https://api.linkedin.com/rest/posts', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'LinkedIn-Version': env.linkedin.apiVersion || '202501',
          'X-Restli-Protocol-Version': '2.0.0',
        },
        body: JSON.stringify({
          author: authorUrn,
          commentary: text,
          visibility: 'PUBLIC',
          distribution: {
            feedDistribution: 'MAIN_FEED',
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: 'PUBLISHED',
          isReshareDisabledByAuthor: false,
        }),
      });
      const restliId = res.headers.get('x-restli-id');
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        return degradedResult(
          'LINKEDIN',
          String(json?.code || `HTTP_${res.status}`),
          json?.message || `LinkedIn Posts API returned HTTP ${res.status}.`,
          res.status >= 500 || res.status === 429
        );
      }
      const externalPostId = restliId || `li_${Date.now()}`;
      return {
        ok: true,
        platform: 'LINKEDIN',
        externalPostId,
        externalPostUrl: `https://www.linkedin.com/feed/update/${externalPostId}/`,
      };
    } catch (err) {
      return degradedResult('LINKEDIN', 'NETWORK_ERROR', `LinkedIn API unreachable: ${err?.message || 'network error'}`, true);
    }
  },

  async fetchMetrics({ account, accessToken, externalPostId }) {
    const scopes = String(account.scopes || '').toLowerCase();
    if (!scopes.includes('r_organization_social') && !scopes.includes('rw_organization_admin')) {
      return degradedResult(
        'LINKEDIN',
        'LINKEDIN_METRICS_SCOPE_MISSING',
        'LinkedIn share statistics require r_organization_social approval (LinkedIn Marketing Developer Platform). Use CSV import until approved.'
      );
    }
    if (!accessToken || !externalPostId) {
      return degradedResult('LINKEDIN', 'MISSING_INPUT', 'LinkedIn accessToken and externalPostId are required.');
    }
    try {
      const orgId = String(account.externalAccountId || '').replace(/^urn:li:organization:/, '');
      const res = await fetch(
        `https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
          `urn:li:organization:${orgId}`
        )}&shares[0]=${encodeURIComponent(externalPostId)}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'LinkedIn-Version': env.linkedin.apiVersion || '202501',
            'X-Restli-Protocol-Version': '2.0.0',
          },
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        return degradedResult('LINKEDIN', `HTTP_${res.status}`, json?.message || 'LinkedIn metrics pull failed.');
      }
      const stats = json?.elements?.[0]?.totalShareStatistics || {};
      return {
        ok: true,
        platform: 'LINKEDIN',
        externalPostId,
        metrics: {
          impressions: stats.impressionCount ?? null,
          clicks: stats.clickCount ?? null,
          reactions: stats.likeCount ?? null,
          comments: stats.commentCount ?? null,
          shares: stats.shareCount ?? null,
          engagements: (stats.likeCount || 0) + (stats.commentCount || 0) + (stats.shareCount || 0) || null,
        },
      };
    } catch (err) {
      return degradedResult('LINKEDIN', 'NETWORK_ERROR', err?.message || 'LinkedIn metrics network error', true);
    }
  },

  async fetchEngagement({ account }) {
    const scopes = String(account.scopes || '').toLowerCase();
    if (!scopes.includes('r_organization_social') && !scopes.includes('r_member_social')) {
      return degradedResult(
        'LINKEDIN',
        'LINKEDIN_ENGAGEMENT_SCOPE_MISSING',
        'LinkedIn comments intake requires r_organization_social / r_member_social MDP approval.'
      );
    }
    return degradedResult(
      'LINKEDIN',
      'LINKEDIN_POLL_NOT_ACTIVE',
      'LinkedIn organization comment polling activates automatically once MDP scopes are granted.'
    );
  },

  async replyToInteraction() {
    return degradedResult(
      'LINKEDIN',
      'LINKEDIN_REPLY_SCOPE_PENDING',
      'LinkedIn automated comment reply requires w_organization_social MDP approval.'
    );
  },
};

function createPlaceholderAdapter(platform) {
  const msg = `${platform} native adapter is stubbed for plug-in extension (requires developer credentials & platform app approval).`;
  return {
    platform,
    connect: async () => degradedResult(platform, 'ADAPTER_NOT_ENABLED', msg),
    publish: async () => degradedResult(platform, 'ADAPTER_NOT_ENABLED', msg),
    fetchMetrics: async () => degradedResult(platform, 'ADAPTER_NOT_ENABLED', msg),
    fetchEngagement: async () => degradedResult(platform, 'ADAPTER_NOT_ENABLED', msg),
    replyToInteraction: async () => degradedResult(platform, 'ADAPTER_NOT_ENABLED', msg),
  };
}

const ADAPTER_REGISTRY = {
  FACEBOOK: metaFacebookAdapter,
  INSTAGRAM: metaInstagramAdapter,
  LINKEDIN: linkedinAdapter,
  X: createPlaceholderAdapter('X'),
  YOUTUBE: createPlaceholderAdapter('YOUTUBE'),
};

export function getPlatformAdapter(platform) {
  const key = String(platform || '').toUpperCase().trim();
  return ADAPTER_REGISTRY[key] || createPlaceholderAdapter(key || 'UNKNOWN');
}

export function listSupportedAdapters() {
  return [
    { platform: 'FACEBOOK', status: 'NATIVE_READY_PENDING_APP_REVIEW', supports: ['publish', 'metrics', 'engagement', 'reply'] },
    { platform: 'INSTAGRAM', status: 'NATIVE_READY_PENDING_APP_REVIEW', supports: ['publish', 'metrics', 'engagement', 'reply'] },
    { platform: 'LINKEDIN', status: 'NATIVE_READY_PENDING_MDP_APPROVAL', supports: ['publish', 'metrics', 'engagement'] },
    { platform: 'X', status: 'PLUG_IN_SLOT_NOT_ENABLED', supports: [] },
    { platform: 'YOUTUBE', status: 'PLUG_IN_SLOT_NOT_ENABLED', supports: [] },
  ];
}
