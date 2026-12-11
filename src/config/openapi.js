export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'SM Management API',
    version: '1.0.0',
    description:
      'REST API for the SM Management AI Digital Marketing Agency Platform (multi-tenant isolation, Business & Brand Brain, Agency Manager orchestration, Strategy, Campaigns, Content Studio, Response Management, Performance & Ad Simulation, Learning Governance).',
  },
  servers: [{ url: '/api/v1' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
              correlation_id: { type: 'string', format: 'uuid' },
            },
          },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/auth/register': { post: { summary: 'Register tenant, owner user, business, and initial brand', security: [] } },
    '/auth/login': { post: { summary: 'Authenticate and receive JWT token', security: [] } },
    '/me': { get: { summary: 'Get authenticated user, tenant, businesses, brands, and pending counts' } },
    '/tenant/preferences': { patch: { summary: 'Update tenant communication cadence' } },
    '/tenant/retention': {
      get: { summary: 'Get retention policy settings' },
      patch: { summary: 'Update retention policy settings' },
    },
    '/team/members': {
      get: { summary: 'List workspace team members and roles' },
      post: { summary: 'Invite/add team member to tenant' },
    },
    '/team/members/{membershipId}': {
      patch: { summary: 'Update team member role' },
      delete: { summary: 'Remove team member from tenant' },
    },
    '/businesses': {
      get: { summary: 'List businesses in active tenant' },
      post: { summary: 'Create business' },
    },
    '/businesses/{businessId}': {
      get: { summary: 'Get business details' },
      patch: { summary: 'Update business profile' },
    },
    '/businesses/{businessId}/brands': {
      get: { summary: 'List brands for business' },
      post: { summary: 'Create brand with isolated research permissions' },
    },
    '/brands/{brandId}': {
      get: { summary: 'Get brand details' },
      patch: { summary: 'Update brand profile & isolation settings' },
    },
    '/brands/{brandId}/members': {
      get: { summary: 'List brand-level membership restrictions' },
      post: { summary: 'Assign user access to a specific brand' },
    },
    '/brands/{brandId}/social-accounts': {
      get: { summary: 'List connected social accounts and platform OAuth status' },
      post: { summary: 'Connect social account with encrypted token' },
    },
    '/brands/{brandId}/oauth-url': { get: { summary: 'Generate Meta or LinkedIn OAuth authorization URL' } },
    '/brands/{brandId}/brain': { get: { summary: 'Retrieve isolated Brand Brain facts, documents, and research history' } },
    '/brain/facts': { post: { summary: 'Create or upsert Brain fact with conflict detection' } },
    '/brain/facts/{factId}': { patch: { summary: 'Update Brain fact and record version history' } },
    '/brain/facts/{factId}/resolve-conflict': { post: { summary: 'Resolve conflicting fact (KEEP_EXISTING, ACCEPT_NEW, EDIT)' } },
    '/knowledge/documents': { post: { summary: 'Upload document (PDF/TXT/MD/CSV/JSON) or ingest reference URL' } },
    '/knowledge/documents/{documentId}': { get: { summary: 'Get knowledge document extraction details' } },
    '/knowledge/documents/{documentId}/confirm-extraction': { post: { summary: 'Confirm extracted facts into Brand Brain' } },
    '/brands/{brandId}/research-permissions': {
      get: { summary: 'Get brand research permissions' },
      patch: { summary: 'Update brand research permissions' },
    },
    '/brands/{brandId}/research-jobs': { post: { summary: 'Execute permitted research job' } },
    '/brands/{brandId}/agency-briefing': { get: { summary: 'Get proactive Agency Manager greeting and three workspace-grounded briefing cards' } },
    '/conversations': {
      get: { summary: 'List conversations for brand' },
      post: { summary: 'Create new conversation thread' },
    },
    '/conversations/{conversationId}': {
      patch: { summary: 'Rename or archive conversation' },
      delete: { summary: 'Delete conversation respecting retention rules' },
    },
    '/conversations/{conversationId}/messages': {
      get: { summary: 'Get conversation messages and workflow state' },
      post: { summary: 'Send message to Agency Manager orchestrator' },
    },
    '/conversations/{conversationId}/attachments': { post: { summary: 'Attach image or knowledge file to conversation' } },
    '/activities': { get: { summary: 'List workflows and activities' } },
    '/activities/{activityId}': { get: { summary: 'Get detailed workflow tasks, output envelopes, and events' } },
    '/activities/{activityId}/cancel': { post: { summary: 'Cancel active workflow' } },
    '/activities/{activityId}/retry': { post: { summary: 'Retry failed, blocked, or stalled workflow' } },
    '/approvals': { get: { summary: 'List pending and historical approvals' } },
    '/approvals/{approvalId}/decision': { post: { summary: 'Record human approval decision bound to exact object version' } },
    '/brands/{brandId}/strategies': {
      get: { summary: 'List marketing strategies and versions' },
      post: { summary: 'Generate AI strategy workflow or create manual draft' },
    },
    '/strategies/{strategyId}': { patch: { summary: 'Edit strategy (creates new draft if approved/active)' } },
    '/strategies/{strategyId}/submit': { post: { summary: 'Submit strategy for approval' } },
    '/strategies/{strategyId}/activate': { post: { summary: 'Activate an approved strategy version' } },
    '/brands/{brandId}/campaigns': {
      get: { summary: 'List campaigns and versions' },
      post: { summary: 'Generate AI campaign plan or create manual brief' },
    },
    '/campaigns/{campaignId}': { patch: { summary: 'Update campaign status or edit brief version' } },
    '/campaigns/{campaignId}/submit': { post: { summary: 'Submit campaign brief for approval' } },
    '/brands/{brandId}/content-plans': {
      get: { summary: 'List content plans and editorial calendars' },
      post: { summary: 'Generate or create a content plan' },
    },
    '/brands/{brandId}/content': {
      get: { summary: 'List content items, versions, and assets' },
      post: { summary: 'Create or AI-generate multi-platform social post' },
    },
    '/content/{contentId}': {
      get: { summary: 'Get content item details' },
      patch: { summary: 'Edit content (invalidates approval and creates new draft version)' },
    },
    '/content/{contentId}/generate-variants': { post: { summary: 'Regenerate platform-specific copy variants' } },
    '/content/{contentId}/submit': { post: { summary: 'Submit content version for approval' } },
    '/content/{contentId}/export': { get: { summary: 'Export approved/ready content package' } },
    '/assets/upload': { post: { summary: 'Multipart external image upload (PNG/JPG/WebP)' } },
    '/assets/upload-url': { post: { summary: 'Request signed upload session token for two-step asset upload' } },
    '/assets/complete-upload': { post: { summary: 'Finalize two-step uploaded asset and run optional AI analysis' } },
    '/assets/{assetId}/file': { get: { summary: 'Serve private asset via HMAC-signed expiring URL', security: [] } },
    '/brands/{brandId}/interactions': {
      get: { summary: 'List social interactions for brand' },
      post: { summary: 'Import social interaction and draft reply' },
    },
    '/performance/imports': { post: { summary: 'Import manual or CSV performance metrics' } },
    '/brands/{brandId}/performance': { get: { summary: 'List metrics, imports, and analyst insights' } },
    '/brands/{brandId}/performance/insights': { post: { summary: 'Generate Performance Analyst insights' } },
    '/ad-simulations': {
      get: { summary: 'List ad simulations' },
      post: { summary: 'Run pre-spend advertising simulation' },
    },
    '/ad-simulations/{simulationId}': { get: { summary: 'Get ad simulation breakdown' } },
    '/feedback': { post: { summary: 'Record deliverable/agent/skill feedback' } },
    '/learning/proposals': {
      get: { summary: 'List skill improvement proposals' },
      post: { summary: 'Generate scoped skill improvement proposal' },
    },
    '/learning/proposals/{proposalId}': { get: { summary: 'Get proposal details and evaluation runs' } },
    '/learning/proposals/{proposalId}/evaluate': { post: { summary: 'Evaluate candidate skill against test fixtures and baseline' } },
    '/learning/proposals/{proposalId}/approve': { post: { summary: 'Approve and activate evaluated candidate skill version' } },
    '/learning/skills/{skillId}/rollback': { post: { summary: 'Rollback skill to prior version' } },
  },
};
