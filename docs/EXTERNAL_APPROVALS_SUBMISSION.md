# SM Management — External Platform Approvals & Submission Guide (§9)

Auto-publishing, Insights pulls, and automated engagement replies require **official external platform approvals**. Do **not** attempt to bypass or fake platform review.

---

## 1. Required Public URLs (Shipped in Frontend)
- **Privacy Policy:** `https://smai-seven.vercel.app/privacy`
- **Terms of Service:** `https://smai-seven.vercel.app/terms`
- **Meta OAuth Redirect URI:** `https://smai-seven.vercel.app/accounts/callback`
- **Meta Webhook Callback URL:** `<PUBLIC_BACKEND_URL>/api/v1/webhooks/meta`
  - Configure `META_WEBHOOK_VERIFY_TOKEN` identically in Meta App Dashboard and backend env.
  - Subscribe fields: `feed`, `comments` (Facebook Page) and `comments`, `mentions` (Instagram).
- **LinkedIn OAuth Redirect URI:** `https://smai-seven.vercel.app/accounts/callback`

---

## 2. Meta App Review Permissions to Submit
In **Meta for Developers → App Review → Permissions and Features**, request Advanced Access for:

| Permission | Why SM Management Needs It |
| :--- | :--- |
| `pages_show_list` | List Facebook Pages managed by the authenticated user during OAuth connect. |
| `pages_manage_posts` | Publish approved content natively from the DB-backed `PublishJob` queue to the connected Page. |
| `pages_read_engagement` | Pull Page post comments and engagement counts (`POST /feed`, comments intake). |
| `pages_manage_engagement` | Post approved/routine replies to Page comments (human-escalated for sensitive messages). |
| `read_insights` | Pull post-level Insights (`post_impressions`, `post_engaged_users`, `post_clicks`) stored against `externalPostId`. |
| `instagram_basic` | Discover the Instagram Business Account linked to the selected Facebook Page. |
| `instagram_content_publish` | Run the native container → status poll → `media_publish` flow using public HTTPS raster asset URLs. |
| `instagram_manage_comments` | Intake IG comments and post routine replies grounded in Brand Brain facts. |
| `instagram_manage_insights` | Pull post-level IG Insights (`impressions`, `reach`, `likes`, `comments`, `saved`). |

### Meta Review Checklist
1. Create a **Business Test Page** and linked **Instagram Business Account** inside your Meta Business Portfolio.
2. Add a **Test User** with Editor/Admin access to that Page.
3. Verify the **Domain** (`smai-seven.vercel.app`) and confirm `/privacy` and `/terms` load without login.
4. Record a **screencast** (2–4 min, English narration/captions) showing:
   - Logging into SM Management using the test workspace.
   - Connecting the test Facebook Page & Instagram account via OAuth.
   - Approving a post with a public PNG/JPEG image → enqueueing → publishing to the test Page/IG feed.
   - Viewing the pulled comment + escalated draft/reply inside **Responses**.
   - Viewing pulled post Insights in **Performance**.
5. Provide reviewer test credentials (non-production dedicated tenant with sample Brand Brain facts) and step-by-step instructions.

---

## 3. LinkedIn Marketing Developer Platform (MDP) Submission
In **LinkedIn Developer Portal → Products**:
1. Keep **Sign In with LinkedIn using OpenID Connect** enabled (`openid profile email`).
2. Keep **Share on LinkedIn** enabled (`w_member_social`) for member publishing.
3. Apply for **Community Management API** (Marketing Developer Platform) for:
   - `w_organization_social` — publish posts to connected Company Pages (`urn:li:organization:{id}`).
   - `r_organization_social` — pull share statistics (`organizationalEntityShareStatistics`) and Page comments.
   - `rw_organization_admin` — list managed Company Pages during OAuth connect.

### LinkedIn Review Checklist
- Verified Company Page matching the app's legal entity.
- Use case description: native social media management & human-governed content publishing for verified businesses (no scraping, no third-party reselling, encrypted AES-256-GCM token vault with refresh rotation).
- Architecture screencast demonstrating OAuth connect → draft approval → publish → token refresh/revoke.

---

## 4. Production Environment Variables Required
```env
NODE_ENV=production
JWT_SECRET=<strong-random-secret>
META_TOKEN_ENCRYPTION_KEY=<64-hex-chars-aes256-key>
SCHEDULER_SECRET=<64-hex-chars-cron-secret>
PUBLIC_BACKEND_URL=https://<your-backend-origin>
MEDIA_CDN_BASE_URL=https://<optional-public-cdn-origin>
META_APP_ID=<meta-app-id>
META_APP_SECRET=<meta-app-secret>
META_WEBHOOK_VERIFY_TOKEN=<random-verify-token>
Linkedin_Client_Id=<linkedin-client-id>
Linkedin_Secret_Token=<linkedin-client-secret>
LINKEDIN_SCOPES=openid profile email w_member_social
IMAGE_GEN_PROVIDER=openai
IMAGE_GEN_API_KEY=<provider-api-key>
IMAGE_GEN_MODEL=gpt-image-1
```

> **Note:** Until Meta App Review and LinkedIn MDP approval are granted, adapters honestly report `DEGRADED` / scope-missing status codes — never silent fallbacks or fake published states.
