import { prisma } from '../config/db.js';
import { reconcileApprovedObjectSuccessors } from './marketingDeliveryService.js';
import { runProactiveTokenRefreshJob } from './tokenVaultService.js';
import { processPublishQueue } from './publisherService.js';
import { pollConnectedEngagement, syncConnectedMetrics } from './engagementAutomationService.js';
import { runProactiveSensingAllBrands } from './proactiveService.js';
import { evaluateBrandAutonomyLadder, generateDailyDigest } from './autonomyService.js';

let schedulerHandle = null;
let schedulerRunning = false;

/**
 * Checks whether the current local/tenant hour falls inside configured quiet hours (FR-SC-8).
 * Returns true if proactive non-urgent messages should be suppressed right now.
 */
export function isWithinQuietHours({
  quietHoursStart = null,
  quietHoursEnd = null,
  timezone = 'UTC',
  now = new Date(),
}) {
  if (quietHoursStart === null || quietHoursStart === undefined) return false;
  if (quietHoursEnd === null || quietHoursEnd === undefined) return false;
  const start = Number(quietHoursStart);
  const end = Number(quietHoursEnd);
  if (Number.isNaN(start) || Number.isNaN(end) || start === end) return false;

  let currentHour;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timezone || 'UTC',
    });
    currentHour = Number(formatter.format(now)) % 24;
  } catch {
    currentHour = now.getUTCHours();
  }

  if (start < end) {
    return currentHour >= start && currentHour < end;
  }
  // Wraps across midnight (e.g., 22 -> 8)
  return currentHour >= start || currentHour < end;
}

function cadenceMinIntervalHours(cadence = 'BALANCED') {
  if (cadence === 'CONSERVATIVE' || cadence === 'LOW') return 72;
  if (cadence === 'PROACTIVE' || cadence === 'HIGH') return 12;
  return 24;
}

/**
 * Logs every proactive scheduler check run cleanly (FR-SC-7) and attaches explicit whySent text.
 */
async function recordJobRunAndNotify({
  tenantId,
  brandId = null,
  businessId = null,
  jobCode,
  triggerSource,
  checkedCount,
  whyRan,
  notificationsToCreate = [],
  detail = {},
  quietHoursSkipped = false,
}) {
  const run = await prisma.scheduledJobRun.create({
    data: {
      tenantId,
      brandId,
      jobCode,
      status: quietHoursSkipped ? 'SKIPPED_QUIET_HOURS' : 'COMPLETED',
      triggerSource,
      checkedCount,
      actionedCount: quietHoursSkipped ? 0 : notificationsToCreate.length,
      whyRan,
      detail: { ...detail, quietHoursSkipped },
      completedAt: new Date(),
    },
  });

  if (!quietHoursSkipped && notificationsToCreate.length > 0) {
    for (const n of notificationsToCreate) {
      const cleanTitle =
        String(n.title || '')
          .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
          .replace(/\bundefined\b/gi, '')
          .replace(/\s{2,}/g, ' ')
          .trim() || 'Agency Notification';
      const cleanMessage = String(n.message || '')
        .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, 'Campaign: ')
        .replace(/\bundefined\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      const existingUnread = await prisma.notification.findFirst({
        where: {
          tenantId,
          brandId: n.brandId ?? brandId,
          type: n.type,
          title: cleanTitle,
          isRead: false,
        },
        select: { id: true },
      });
      if (existingUnread) continue;
      await prisma.notification.create({
        data: {
          tenantId,
          businessId: n.businessId ?? businessId,
          brandId: n.brandId ?? brandId,
          type: n.type,
          title: cleanTitle,
          message: cleanMessage,
          reasonWhySent: n.reasonWhySent,
          linkPath: n.linkPath || '/activities',
          metadata: {
            ...(n.metadata || {}),
            jobCode,
            scheduledJobRunId: run.id,
            whySent: n.reasonWhySent,
          },
        },
      });
    }
  }

  return run;
}

/**
 * FR-SC-1: Check stale PENDING approvals older than threshold and remind client once per interval.
 */
export async function checkStalePendingApprovals({
  tenantId,
  triggerSource = 'TIMER',
  now = new Date(),
  overrideReminderHours = null,
  respectQuietHours = true,
}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) return null;

  const quiet =
    respectQuietHours &&
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    });

  const hours = overrideReminderHours ?? tenant.approvalReminderHours ?? 24;
  const cutoff = new Date(now.getTime() - Math.max(0, hours) * 3600 * 1000);
  const pending = await prisma.approval.findMany({
    where: {
      tenantId,
      status: 'PENDING',
      createdAt: { lte: cutoff },
    },
    include: { brand: { select: { name: true } } },
    take: 50,
  });

  const dedupeSince = new Date(now.getTime() - cadenceMinIntervalHours(tenant.communicationCadence) * 3600 * 1000);
  const recentNotifs = await prisma.notification.findMany({
    where: { tenantId, type: 'PROACTIVE_REMINDER', createdAt: { gte: dedupeSince } },
    select: { metadata: true },
  });
  const recentlyRemindedIds = new Set(recentNotifs.map((n) => n.metadata?.approvalId).filter(Boolean));

  const notifications = [];
  for (const app of pending) {
    if (recentlyRemindedIds.has(app.id)) continue;
    const ageHours = Math.max(1, Math.round((now.getTime() - app.createdAt.getTime()) / 3600000));
    const cleanAppTitle =
      String(app.title || '')
        .replace(/\bCampaign:\s*undefined\s*(?:[-—:]\s*)?/gi, `Campaign: ${app.brand?.name || 'Brand'} `)
        .replace(/\bundefined\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim() || `${app.brand?.name || 'Brand'} Approval`;
    notifications.push({
      businessId: app.businessId,
      brandId: app.brandId,
      type: 'PROACTIVE_REMINDER',
      title: `Approval reminder (${app.brand?.name || 'Brand'}): ${cleanAppTitle}`,
      message: `${cleanAppTitle} has been waiting for your approval decision for ${ageHours} hour(s). Approve or request changes so your agency workflow can proceed.`,
      reasonWhySent: `Sent by scheduled approval reminder check because approval ${app.id} remained PENDING past your ${hours}h threshold.`,
      linkPath: '/activities',
      metadata: { approvalId: app.id, ageHours },
    });
  }

  return recordJobRunAndNotify({
    tenantId,
    jobCode: 'PENDING_APPROVAL_REMINDER',
    triggerSource,
    checkedCount: pending.length,
    whyRan: `Checked pending approvals older than ${hours}h threshold.`,
    notificationsToCreate: notifications,
    quietHoursSkipped: quiet,
  });
}

/**
 * FR-SC-4: Daily content calendar gap check for upcoming 14 days per active brand.
 */
export async function checkContentCalendarGaps({
  tenantId,
  triggerSource = 'TIMER',
  now = new Date(),
  respectQuietHours = true,
}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) return null;

  const quiet =
    respectQuietHours &&
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    });

  const brands = await prisma.brand.findMany({
    where: { tenantId },
    select: { id: true, businessId: true, name: true },
  });

  const nextTwoWeeksEnd = new Date(now.getTime() + 14 * 24 * 3600 * 1000);
  const dedupeSince = new Date(now.getTime() - 24 * 3600 * 1000);
  const recentAlerts = await prisma.notification.findMany({
    where: { tenantId, type: 'PROACTIVE_REMINDER', createdAt: { gte: dedupeSince } },
    select: { metadata: true },
  });
  const recentlyFlaggedBrands = new Set(recentAlerts.map((n) => n.metadata?.gapBrandId).filter(Boolean));

  const notifications = [];
  for (const b of brands) {
    if (recentlyFlaggedBrands.has(b.id)) continue;
    const [activePlans, scheduledContentCount] = await Promise.all([
      prisma.contentPlan.count({
        where: { tenantId, brandId: b.id, status: { in: ['APPROVED', 'IN_REVIEW', 'DRAFT'] } },
      }),
      prisma.contentItem.count({
        where: {
          tenantId,
          brandId: b.id,
          status: { in: ['APPROVED', 'READY', 'IN_REVIEW'] },
          OR: [
            { scheduledFor: null },
            { scheduledFor: { gte: now, lte: nextTwoWeeksEnd } },
          ],
        },
      }),
    ]);

    if (activePlans === 0 || scheduledContentCount === 0) {
      notifications.push({
        businessId: b.businessId,
        brandId: b.id,
        type: 'PROACTIVE_REMINDER',
        title: `Upcoming 2-week calendar gap for ${b.name}`,
        message: `${b.name} has ${scheduledContentCount} upcoming ready/scheduled post(s) and ${activePlans} content plan(s) for the next 14 days. Generate or approve a 2-week calendar to stay consistent.`,
        reasonWhySent: `Daily calendar gap check found ${scheduledContentCount} upcoming posts and ${activePlans} plans for ${b.name} in the next 14 days.`,
        linkPath: '/content',
        metadata: { gapBrandId: b.id, activePlans, scheduledContentCount },
      });
    }
  }

  return recordJobRunAndNotify({
    tenantId,
    jobCode: 'DAILY_CALENDAR_GAP_CHECK',
    triggerSource,
    checkedCount: brands.length,
    whyRan: 'Daily check verifying upcoming 14-day content calendar coverage across tenant brands.',
    notificationsToCreate: notifications,
    quietHoursSkipped: quiet,
  });
}

/**
 * FR-SC-2: Weekly agency status summary computed strictly from real persisted DB counts.
 */
export async function generateWeeklyStatusSummary({
  tenantId,
  triggerSource = 'TIMER',
  now = new Date(),
  respectQuietHours = true,
}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant || !tenant.weeklySummaryEnabled) return null;

  const quiet =
    respectQuietHours &&
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    });

  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  const [completedWf, waitingWf, pendingApprovals, postedCount, metricsCount] = await Promise.all([
    prisma.workflow.count({ where: { tenantId, status: 'COMPLETED', completedAt: { gte: weekAgo } } }),
    prisma.workflow.count({ where: { tenantId, status: 'WAITING_FOR_USER' } }),
    prisma.approval.count({ where: { tenantId, status: 'PENDING' } }),
    prisma.contentPostRecord.count({ where: { tenantId, postedAt: { gte: weekAgo } } }),
    prisma.performanceMetric.count({ where: { tenantId, createdAt: { gte: weekAgo } } }),
  ]);

  const notifications = [
    {
      type: 'SCHEDULED_SUMMARY',
      title: `Weekly Marketing Status Summary`,
      message: `This week: ${completedWf} completed workflow(s), ${pendingApprovals} awaiting approval, ${waitingWf} waiting for input, ${postedCount} manually recorded post(s), and ${metricsCount} imported metric row(s).`,
      reasonWhySent: 'Weekly status digest computed from verified database workflow, approval, post, and metric counts.',
      linkPath: '/activities',
      metadata: { completedWf, waitingWf, pendingApprovals, postedCount, metricsCount },
    },
  ];

  return recordJobRunAndNotify({
    tenantId,
    jobCode: 'WEEKLY_STATUS_SUMMARY',
    triggerSource,
    checkedCount: 1,
    whyRan: 'Generated weekly status summary directly from observed workflow, approval, post, and metric records.',
    notificationsToCreate: notifications,
    quietHoursSkipped: quiet,
  });
}

/**
 * FR-SC-3: Monthly next-calendar planning check + prompt when monthlyPlanEnabled is true.
 */
export async function checkMonthlyCalendarProposal({
  tenantId,
  triggerSource = 'TIMER',
  now = new Date(),
  respectQuietHours = true,
}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant || !tenant.monthlyPlanEnabled) return null;

  const quiet =
    respectQuietHours &&
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    });

  const brands = await prisma.brand.findMany({
    where: { tenantId },
    include: { strategies: { where: { status: { in: ['ACTIVE', 'APPROVED'] } }, take: 1 } },
  });

  const thirtyDaysAgo = new Date(now.getTime() - 25 * 24 * 3600 * 1000);
  const notifications = [];
  for (const b of brands) {
    if (b.strategies.length === 0) continue;
    const recentPlans = await prisma.contentPlan.count({
      where: { tenantId, brandId: b.id, createdAt: { gte: thirtyDaysAgo } },
    });
    if (recentPlans === 0) {
      notifications.push({
        businessId: b.businessId,
        brandId: b.id,
        type: 'SCHEDULED_SUMMARY',
        title: `Ready to plan next month's content calendar for ${b.name}`,
        message: `${b.name} has an approved strategy and no new content calendar created in the last 25 days. Generate and review next month's content plan when ready.`,
        reasonWhySent: `Monthly calendar cadence check found no recent ContentPlan for ${b.name} despite an approved strategy.`,
        linkPath: '/content',
        metadata: { proposalBrandId: b.id },
      });
    }
  }

  return recordJobRunAndNotify({
    tenantId,
    jobCode: 'MONTHLY_CALENDAR_PROPOSAL',
    triggerSource,
    checkedCount: brands.length,
    whyRan: 'Monthly cadence check looking for brands with approved strategies needing next-period content calendars.',
    notificationsToCreate: notifications,
    quietHoursSkipped: quiet,
  });
}

/**
 * FR-SC-6 & FR-SC-10: Check for ready/posted content lacking imported performance metrics and prompt user.
 */
export async function checkUnimportedMetricsReminder({
  tenantId,
  triggerSource = 'TIMER',
  now = new Date(),
  overrideDays = null,
  respectQuietHours = true,
}) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) return null;

  const quiet =
    respectQuietHours &&
    isWithinQuietHours({
      quietHoursStart: tenant.quietHoursStart,
      quietHoursEnd: tenant.quietHoursEnd,
      timezone: tenant.schedulerTimezone,
      now,
    });

  const days = overrideDays ?? tenant.metricsReminderDays ?? 14;
  const cutoff = new Date(now.getTime() - Math.max(0, days) * 24 * 3600 * 1000);
  const brands = await prisma.brand.findMany({
    where: { tenantId },
    select: { id: true, businessId: true, name: true },
  });

  const notifications = [];
  for (const b of brands) {
    const [postedCount, readyOldCount, recentMetrics] = await Promise.all([
      prisma.contentPostRecord.count({ where: { tenantId, brandId: b.id } }),
      prisma.contentItem.count({
        where: { tenantId, brandId: b.id, status: 'READY', updatedAt: { lte: cutoff } },
      }),
      prisma.metricImport.count({
        where: { tenantId, brandId: b.id, createdAt: { gte: cutoff } },
      }),
    ]);

    if ((postedCount > 0 || readyOldCount > 0) && recentMetrics === 0) {
      notifications.push({
        businessId: b.businessId,
        brandId: b.id,
        type: 'METRICS_REMINDER',
        title: `Upload results for ${b.name} (${postedCount} posted / ${readyOldCount} ready)`,
        message: `You have ${postedCount} recorded live post(s) and ${readyOldCount} ready post(s) without imported performance metrics in the last ${days} day(s). Import your CSV or manual metrics so insights stay grounded in real numbers.`,
        reasonWhySent: `Scheduled metrics check saw ${postedCount} posted record(s) / ${readyOldCount} ready post(s) and 0 metric imports in the past ${days} day(s).`,
        linkPath: '/performance',
        metadata: { metricsBrandId: b.id, postedCount, readyOldCount, windowDays: days },
      });
    }
  }

  return recordJobRunAndNotify({
    tenantId,
    jobCode: 'METRICS_IMPORT_REMINDER',
    triggerSource,
    checkedCount: brands.length,
    whyRan: `Checked brands with posted or ready content exceeding ${days} day(s) without fresh metric imports.`,
    notificationsToCreate: notifications,
    quietHoursSkipped: quiet,
  });
}

/**
 * Runs all proactive scheduler checks and workflow reconciliation across a single tenant or all active tenants.
 */
export async function runAllScheduledChecks({
  tenantId = null,
  triggerSource = 'TIMER',
  now = new Date(),
  respectQuietHours = true,
  overrideApprovalHours = null,
  overrideMetricsDays = null,
  runWorkflowFn = null,
} = {}) {
  const reconciliation = await reconcileApprovedObjectSuccessors({
    tenantId,
    triggerSource,
    runWorkflowFn,
  });

  const tenants = tenantId
    ? await prisma.tenant.findMany({ where: { id: tenantId }, select: { id: true } })
    : await prisma.tenant.findMany({ select: { id: true } });

  const perTenantRuns = [];
  for (const t of tenants) {
    const [approvalRun, gapRun, metricsRun] = await Promise.all([
      checkStalePendingApprovals({
        tenantId: t.id,
        triggerSource,
        now,
        overrideReminderHours: overrideApprovalHours,
        respectQuietHours,
      }),
      checkContentCalendarGaps({
        tenantId: t.id,
        triggerSource,
        now,
        respectQuietHours,
      }),
      checkUnimportedMetricsReminder({
        tenantId: t.id,
        triggerSource,
        now,
        overrideDays: overrideMetricsDays,
        respectQuietHours,
      }),
    ]);

    const weeklyRun = await generateWeeklyStatusSummary({
      tenantId: t.id,
      triggerSource,
      now,
      respectQuietHours,
    });
    const monthlyRun = await checkMonthlyCalendarProposal({
      tenantId: t.id,
      triggerSource,
      now,
      respectQuietHours,
    });

    perTenantRuns.push({
      tenantId: t.id,
      runs: [approvalRun, gapRun, metricsRun, weeklyRun, monthlyRun].filter(Boolean),
    });

    // Post-MVP automated loops (idempotent & audited; skipped during quiet-hours check tests unless explicitly requested)
    if (triggerSource === 'CRON' && respectQuietHours) {
      const tenantRec = await prisma.tenant.findUnique({ where: { id: t.id } });
      if (
        tenantRec &&
        isWithinQuietHours({
          quietHoursStart: tenantRec.quietHoursStart,
          quietHoursEnd: tenantRec.quietHoursEnd,
          timezone: tenantRec.schedulerTimezone,
          now,
        })
      ) {
        continue;
      }
    }
    if (triggerSource !== 'TEST_ONLY') {
      await Promise.allSettled([
        runProactiveTokenRefreshJob({ tenantId: t.id, now }),
        processPublishQueue({ tenantId: t.id, now }),
        pollConnectedEngagement({ tenantId: t.id }),
        syncConnectedMetrics({ tenantId: t.id, now }),
        runProactiveSensingAllBrands({ tenantId: t.id, now }),
      ]);
      const tBrands = await prisma.brand.findMany({ where: { tenantId: t.id }, select: { id: true, autonomyLevel: true } });
      for (const tb of tBrands) {
        // Z129 / Z135: Background scheduler checks may auto-demote on quality breaches but must never silently auto-promote Human Review brands.
        await evaluateBrandAutonomyLadder({ tenantId: t.id, brandId: tb.id, applyChange: true, allowPromote: false }).catch(() => {});
        if (['L3_AUTO_PUBLISH', 'L4_FULL_LOOP'].includes(tb.autonomyLevel)) {
          await generateDailyDigest({ tenantId: t.id, brandId: tb.id, now }).catch(() => {});
        }
      }
    }
  }

  return {
    reconciliation,
    perTenantRuns,
  };
}

/**
 * Starts in-process background proactive scheduler worker (FR-SC-9).
 * For sleeping serverless web services, pair with an external cron calling POST /api/v1/internal/scheduler/tick.
 */
export function startSchedulerWorker({ intervalMs = 60 * 60 * 1000, runWorkflowFn = null } = {}) {
  if (schedulerHandle) return schedulerHandle;

  schedulerHandle = setInterval(async () => {
    if (schedulerRunning) return;
    schedulerRunning = true;
    try {
      await runAllScheduledChecks({
        triggerSource: 'TIMER',
        respectQuietHours: true,
        runWorkflowFn,
      });
    } catch {
      // Keep periodic loop alive on transient DB hiccups
    } finally {
      schedulerRunning = false;
    }
  }, intervalMs);

  schedulerHandle.unref?.();
  return schedulerHandle;
}

export function stopSchedulerWorker() {
  if (schedulerHandle) {
    clearInterval(schedulerHandle);
    schedulerHandle = null;
  }
}
