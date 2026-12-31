import { prisma } from '../config/db.js';
import { executeSpecialistTask } from './agentRuntime.js';
import { createNotification, recordAudit } from './auditService.js';
import { checkStageOnboardingGate } from './onboardingGateService.js';
import { extractBrandEntityLock, formatResearchOutputContract } from './researchIntelligence.js';
import { renderCoverageScopeHeader, runOutputValidatorGate } from './researchDeterministic.js';

const activeWorkflowIds = new Set();
let workerTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientError(err) {
  const msg = (err?.message || '').toLowerCase();
  return msg.includes('timeout') || msg.includes('network') || msg.includes('429') || msg.includes('503') || msg.includes('econnreset');
}

let lastStallSweepAt = 0;

export async function recoverStalledWorkflows({ minStaleMs = 180_000 } = {}) {
  const cutoff = new Date(Date.now() - minStaleMs);
  const candidates = await prisma.workflow.findMany({
    where: {
      status: 'RUNNING',
      ...(minStaleMs > 0 ? { updatedAt: { lt: cutoff } } : {}),
    },
    select: { id: true, tenantId: true, businessId: true, brandId: true, title: true },
  });
  const stalled = candidates.filter((w) => !activeWorkflowIds.has(w.id));
  if (stalled.length === 0) return { recovered: 0 };

  const stalledIds = stalled.map((w) => w.id);
  await prisma.$transaction([
    prisma.workflowTask.updateMany({
      where: { workflowId: { in: stalledIds }, status: { in: ['RUNNING', 'RETRYING'] } },
      data: { status: 'PENDING', errorMessage: 'Recovered after server restart' },
    }),
    prisma.workflowStep.updateMany({
      where: { workflowId: { in: stalledIds }, status: { in: ['RUNNING', 'RETRYING'] } },
      data: { status: 'PENDING' },
    }),
    prisma.workflow.updateMany({
      where: { id: { in: stalledIds } },
      data: { status: 'READY', nextAction: 'Resuming automatically after recovery' },
    }),
  ]);

  return { recovered: stalled.length };
}

export async function processReadyWorkflows() {
  if (Date.now() - lastStallSweepAt > 30_000) {
    lastStallSweepAt = Date.now();
    await recoverStalledWorkflows({ minStaleMs: 180_000 }).catch(() => {});
  }
  const readyList = await prisma.workflow.findMany({
    where: { status: 'READY', isPaused: false },
    orderBy: { createdAt: 'asc' },
    take: 5,
    select: { id: true, correlationId: true },
  });

  for (const item of readyList) {
    if (activeWorkflowIds.has(item.id)) continue;
    runWorkflow(item.id, item.correlationId).catch((err) => {
      console.error('Durable workflow worker error:', err?.message);
    });
  }
}

export function startDurableWorkflowWorker(intervalMs = 4000) {
  if (workerTimer) return workerTimer;
  workerTimer = setInterval(() => {
    processReadyWorkflows().catch((err) => {
      console.error('Workflow polling error:', err?.message);
    });
  }, intervalMs);
  if (typeof workerTimer.unref === 'function') {
    workerTimer.unref();
  }
  return workerTimer;
}

export function stopDurableWorkflowWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

export async function emitActivityEvent({
  tenantId,
  businessId,
  brandId,
  workflowId = null,
  taskId = null,
  conversationId = null,
  eventType,
  title,
  detail = null,
  actorType = 'SYSTEM',
  actorId = null,
  metadata = {},
  correlationId = null,
}) {
  return prisma.activityEvent.create({
    data: {
      tenantId,
      businessId,
      brandId,
      workflowId,
      taskId,
      conversationId,
      eventType,
      title,
      detail,
      actorType,
      actorId,
      metadata,
      correlationId,
    },
  });
}

/**
 * Computes deterministic workflow progress from weighted tasks (v2.0 Section 15).
 */
export function calculateWeightedProgress(tasks) {
  const totalWeight = tasks.reduce((sum, t) => sum + (t.weight || 25), 0);
  if (totalWeight === 0) return 0;
  const completedWeight = tasks.reduce((sum, t) => {
    if (['SUCCEEDED', 'SKIPPED'].includes(t.status)) return sum + (t.weight || 25);
    if (t.status === 'RUNNING') return sum + Math.round((t.weight || 25) * 0.4);
    return sum;
  }, 0);
  return Math.min(100, Math.round((completedWeight / totalWeight) * 100));
}

export async function createAndStartWorkflow({
  tenantId,
  businessId,
  brandId,
  conversationId = null,
  title,
  objective,
  intent,
  taskDefinitions,
  idempotencyKey = null,
  userId = null,
  correlationId = null,
}) {
  if (idempotencyKey) {
    const existing = await prisma.workflow.findUnique({
      where: { idempotencyKey },
      include: { tasks: { orderBy: { stepOrder: 'asc' } }, events: { orderBy: { createdAt: 'desc' } } },
    });
    if (existing) return existing;
  }

  const workflow = await prisma.$transaction(async (tx) => {
    const wf = await tx.workflow.create({
      data: {
        tenantId,
        businessId,
        brandId,
        conversationId,
        title,
        objective,
        intent,
        status: 'READY',
        progressPct: 0,
        currentStep: taskDefinitions[0]?.objective || 'Queued',
        nextAction: 'Starting specialist agent workflow',
        correlationId,
        idempotencyKey,
        createdById: userId,
      },
    });

    const createdTasks = [];
    const createdTasksByCapability = new Map();
    const stepRecords = [];
    for (let i = 0; i < taskDefinitions.length; i++) {
      const def = taskDefinitions[i];
      const createdTask = await tx.workflowTask.create({
        data: {
          tenantId,
          workflowId: wf.id,
          stepOrder: i + 1,
          weight: def.weight || Math.round(100 / taskDefinitions.length),
          assignedCapability: def.assignedCapability,
          skillCode: def.skillCode || null,
          objective: def.objective,
          contextPackage: def.contextPackage || {},
          dependencies: def.dependencies || [],
          expectedOutputSchema: def.expectedOutputSchema || 'OutputEnvelopeV1',
          validationRules: def.validationRules || ['valid_schema', 'brand_isolated'],
          approvalPolicy: def.approvalPolicy || 'ASSIST_MODE',
          status: 'PENDING',
          maxRetries: def.maxRetries ?? 2,
          idempotencyKey: idempotencyKey ? `${idempotencyKey}_step_${i + 1}` : null,
        },
      });
      createdTasks.push(createdTask);
      createdTasksByCapability.set(def.assignedCapability, createdTask.id);
      stepRecords.push({
        tenantId,
        workflowId: wf.id,
        stepNumber: i + 1,
        name: `${def.assignedCapability}: ${String(def.objective || '').slice(0, 100)}`,
        status: 'PENDING',
      });
    }

    if (stepRecords.length > 0) {
      await tx.workflowStep.createMany({ data: stepRecords });
    }

    const depRecords = [];
    for (let i = 0; i < taskDefinitions.length; i++) {
      const def = taskDefinitions[i];
      const createdTask = createdTasks[i];
      for (const depCap of def.dependencies || []) {
        const dependsOnId = createdTasksByCapability.get(depCap);
        if (dependsOnId) {
          depRecords.push({
            tenantId,
            taskId: createdTask.id,
            dependsOnId,
            dependencyType: 'REQUIRED',
          });
        }
      }
    }

    if (depRecords.length > 0) {
      await tx.taskDependency.createMany({ data: depRecords });
    }

    if (conversationId) {
      await tx.conversation.update({
        where: { id: conversationId },
        data: { activeWorkflowId: wf.id },
      });
    }

    return { ...wf, tasks: createdTasks };
  });

  await emitActivityEvent({
    tenantId,
    businessId,
    brandId,
    workflowId: workflow.id,
    conversationId,
    eventType: 'WORKFLOW_CREATED',
    title: `Workflow created: ${title}`,
    detail: `Planned ${taskDefinitions.length} specialist agent step(s).`,
    actorType: 'AGENCY_MANAGER',
    actorId: userId,
    correlationId,
  });

  // Trigger durable DB worker cycle immediately (plus background polling & startup recovery)
  setImmediate(() => {
    processReadyWorkflows().catch((err) => {
      console.error('Background workflow runner error:', err?.message);
    });
  });

  return workflow;
}

export async function runWorkflow(workflowId, correlationId = null) {
  if (activeWorkflowIds.has(workflowId)) {
    return prisma.workflow.findUnique({
      where: { id: workflowId },
      include: { tasks: { orderBy: { stepOrder: 'asc' } }, brand: true },
    });
  }

  activeWorkflowIds.add(workflowId);
  try {
    const wf = await prisma.workflow.findUnique({
      where: { id: workflowId },
      include: { tasks: { orderBy: { stepOrder: 'asc' } }, brand: true },
    });
    if (!wf || ['CANCELLED', 'COMPLETED'].includes(wf.status) || wf.isPaused) return wf;

    // Atomically claim ONLY READY non-paused workflows so concurrent pollers never duplicate a RUNNING workflow
    const claimed = await prisma.workflow.updateMany({
      where: { id: wf.id, status: 'READY', isPaused: false },
      data: { status: 'RUNNING' },
    });
    if (claimed.count === 0) return wf;

    const depLinks = await prisma.taskDependency.findMany({
      where: { tenantId: wf.tenantId, taskId: { in: wf.tasks.map((t) => t.id) } },
    });
    const statusByTaskId = new Map(wf.tasks.map((t) => [t.id, t.status]));
    const statusByCapability = new Map(wf.tasks.map((t) => [t.assignedCapability, t.status]));

    const completedOutputs = [];
    let approvalNeeded = false;
    let blockedReason = null;

    for (const task of wf.tasks) {
      // Re-check workflow cancellation / pause before each step
      const freshWf = await prisma.workflow.findUnique({ where: { id: wf.id } });
      if (!freshWf || freshWf.status === 'CANCELLED' || freshWf.isPaused) return freshWf;

      if (task.status === 'SUCCEEDED') {
        if (task.outputEnvelope) completedOutputs.push(task.outputEnvelope);
        continue;
      }

      // A2 / Z220 Onboarding gate enforcement (FR-ON-1 / FR-ON-2): pause WAITING_FOR_USER instead of failing or guessing.
      // Only gate research_agent when the workflow itself is standalone RESEARCH (STRATEGY workflows gracefully fall back to Brain-only context).
      const gateStage =
        task.assignedCapability === 'marketing_strategist'
          ? 'STRATEGY'
          : task.assignedCapability === 'research_agent' && wf.intent === 'RESEARCH'
            ? 'RESEARCH'
            : task.assignedCapability === 'creative_agent' && task.contextPackage?.enforceCreativeGate
              ? 'CREATIVE'
              : null;
      if (gateStage) {
        const gate = await checkStageOnboardingGate({
          tenantId: wf.tenantId,
          brandId: wf.brandId,
          stage: gateStage,
          explicitObjective: wf.objective || '',
        });
        if (!gate.allowed) {
          await prisma.workflowTask.update({
            where: { id: task.id },
            data: { status: 'NEEDS_INPUT', errorMessage: gate.reason },
          });
          await prisma.workflowStep.updateMany({
            where: { workflowId: wf.id, stepNumber: task.stepOrder },
            data: { status: 'NEEDS_INPUT' },
          });
          const waitingWf = await prisma.workflow.update({
            where: { id: wf.id },
            data: {
              status: 'WAITING_FOR_USER',
              progressPct: 10,
              currentStep: `Waiting for required onboarding information (${gate.gateKey})`,
              nextAction: gate.missing.map((m) => m.label).join(', '),
              waitingDecision: {
                reason: gate.reason,
                gateKey: gate.gateKey,
                missing: gate.missing,
                prompt: gate.prompt,
              },
            },
            include: { tasks: { orderBy: { stepOrder: 'asc' } } },
          });
          await emitActivityEvent({
            tenantId: wf.tenantId,
            businessId: wf.businessId,
            brandId: wf.brandId,
            workflowId: wf.id,
            taskId: task.id,
            conversationId: wf.conversationId,
            eventType: 'WORKFLOW_WAITING_INPUT',
            title: `Paused before ${task.assignedCapability.replace('_', ' ')}: info needed`,
            detail: gate.prompt,
            actorType: 'AGENCY_MANAGER',
            correlationId,
          });
          await createNotification({
            tenantId: wf.tenantId,
            businessId: wf.businessId,
            brandId: wf.brandId,
            type: 'CLARIFICATION_REQUIRED',
            title: `Quick info needed for ${wf.brand?.name || 'your brand'}`,
            message: gate.prompt,
            linkPath: '/brands',
            metadata: { workflowId: wf.id, gateKey: gate.gateKey, missing: gate.missing },
          });
          if (wf.conversationId) {
            await prisma.conversationMessage
              .create({
                data: {
                  tenantId: wf.tenantId,
                  conversationId: wf.conversationId,
                  role: 'AGENCY_MANAGER',
                  content: gate.prompt,
                  intent: wf.intent,
                  riskClass: 'INFORMATIONAL',
                  structuredPayload: {
                    type: 'CLARIFICATION_CARD',
                    workflowId: wf.id,
                    clarification: {
                      question: gate.prompt,
                      missingFields: gate.missing.map((m) => m.label),
                      originalIntent: wf.intent,
                    },
                    links: [{ label: 'Complete Brand Profile', path: '/brands', id: wf.brandId }],
                  },
                  correlationId,
                },
              })
              .catch(() => {});
          }
          return waitingWf;
        }
      }

      // Z15 / A1: Pause WAITING_FOR_USER with channel picker whenever campaign_planner has no target channels selected
      if (task.assignedCapability === 'campaign_planner') {
        const taskCtx = task.contextPackage || {};
        const explicitEmpty = Boolean(taskCtx.channelsExplicitlyEmpty);
        const hasCtxChannels =
          (Array.isArray(taskCtx.channels) && taskCtx.channels.length > 0) ||
          (Array.isArray(taskCtx.platforms) && taskCtx.platforms.length > 0);
        const hasBrandChannels =
          Array.isArray(wf.brand?.preferredChannels) && wf.brand.preferredChannels.length > 0;
        if (explicitEmpty || (!hasCtxChannels && !hasBrandChannels)) {
          const prompt = `Which social channels should ${wf.brand?.name || 'your brand'} target for this campaign (e.g., LinkedIn, Instagram, Facebook, X)?`;
          await prisma.workflowTask.update({
            where: { id: task.id },
            data: { status: 'NEEDS_INPUT', errorMessage: 'MISSING_CHANNELS' },
          });
          await prisma.workflowStep.updateMany({
            where: { workflowId: wf.id, stepNumber: task.stepOrder },
            data: { status: 'NEEDS_INPUT' },
          });
          const waitingChWf = await prisma.workflow.update({
            where: { id: wf.id },
            data: {
              status: 'WAITING_FOR_USER',
              progressPct: 10,
              currentStep: 'Waiting for client channel selection',
              nextAction: 'Select target channels and click Confirm Channels & Resume.',
              waitingDecision: {
                reason: 'MISSING_CHANNELS',
                missingFields: ['channels'],
                nextStage: 'campaign',
                prompt,
              },
            },
            include: { tasks: { orderBy: { stepOrder: 'asc' } } },
          });
          await emitActivityEvent({
            tenantId: wf.tenantId,
            businessId: wf.businessId,
            brandId: wf.brandId,
            workflowId: wf.id,
            taskId: task.id,
            conversationId: wf.conversationId,
            eventType: 'WORKFLOW_WAITING_INPUT',
            title: 'Paused before campaign planner: channels needed',
            detail: prompt,
            actorType: 'AGENCY_MANAGER',
            correlationId,
          });
          return waitingChWf;
        }
      }

      // Check DAG dependencies (via TaskDependency rows and capability array fallback)
      const taskDeps = depLinks.filter((d) => d.taskId === task.id);
      const blockedByIdDep = taskDeps.some((d) => ['FAILED', 'CANCELLED', 'SKIPPED'].includes(statusByTaskId.get(d.dependsOnId)));
      const blockedByCapDep = Array.isArray(task.dependencies)
        ? task.dependencies.some((cap) => ['FAILED', 'CANCELLED', 'SKIPPED'].includes(statusByCapability.get(cap)))
        : false;

      if (blockedByIdDep || blockedByCapDep) {
        await prisma.workflowTask.update({
          where: { id: task.id },
          data: { status: 'SKIPPED', errorMessage: 'Upstream required dependency did not succeed.', completedAt: new Date() },
        });
        await prisma.workflowStep.updateMany({
          where: { workflowId: wf.id, stepNumber: task.stepOrder },
          data: { status: 'SKIPPED', finishedAt: new Date() },
        });
        statusByTaskId.set(task.id, 'SKIPPED');
        statusByCapability.set(task.assignedCapability, 'SKIPPED');
        await emitActivityEvent({
          tenantId: wf.tenantId,
          businessId: wf.businessId,
          brandId: wf.brandId,
          workflowId: wf.id,
          taskId: task.id,
          conversationId: wf.conversationId,
          eventType: 'TASK_SKIPPED',
          title: `Skipped ${task.assignedCapability.replace('_', ' ')}`,
          detail: 'Skipped because an upstream required dependency did not succeed.',
          actorType: 'SYSTEM',
          correlationId,
        });
        continue;
      }

      const taskClaimed = await prisma.workflowTask.updateMany({
        where: { id: task.id, status: { in: ['PENDING', 'QUEUED', 'RETRYING'] } },
        data: { status: 'RUNNING', startedAt: new Date() },
      });
      if (taskClaimed.count === 0) {
        const freshTask = await prisma.workflowTask.findUnique({ where: { id: task.id } });
        if (freshTask?.status === 'SUCCEEDED' && freshTask.outputEnvelope) {
          completedOutputs.push(freshTask.outputEnvelope);
          continue;
        }
        return prisma.workflow.findUnique({
          where: { id: wf.id },
          include: { tasks: { orderBy: { stepOrder: 'asc' } } },
        });
      }
      await prisma.workflowStep.updateMany({
        where: { workflowId: wf.id, stepNumber: task.stepOrder },
        data: { status: 'RUNNING', startedAt: new Date() },
      });

      await prisma.workflow.update({
        where: { id: wf.id },
        data: {
          currentStep: `${task.assignedCapability.replace('_', ' ')}: ${task.objective}`,
          progressPct: calculateWeightedProgress(
            wf.tasks.map((t) => (t.id === task.id ? { ...t, status: 'RUNNING' } : t))
          ),
        },
      });

      await emitActivityEvent({
        tenantId: wf.tenantId,
        businessId: wf.businessId,
        brandId: wf.brandId,
        workflowId: wf.id,
        taskId: task.id,
        conversationId: wf.conversationId,
        eventType: 'TASK_STARTED',
        title: `Started ${task.assignedCapability.replace('_', ' ')}`,
        detail: task.objective,
        actorType: 'AGENT',
        actorId: task.assignedCapability,
        correlationId,
      });

      let attempt = task.retryCount;
      let succeeded = false;
      let envelope = null;
      let lastErr = null;

      while (attempt <= task.maxRetries && !succeeded) {
        const startedMs = Date.now();
        const attemptRow = await prisma.taskAttempt.create({
          data: {
            tenantId: wf.tenantId,
            taskId: task.id,
            attemptNo: attempt + 1,
            status: 'RUNNING',
          },
        });
        try {
          envelope = await executeSpecialistTask({
            task,
            workflow: wf,
            upstreamOutputs: completedOutputs,
            correlationId,
          });
          await prisma.taskAttempt.update({
            where: { id: attemptRow.id },
            data: { status: 'SUCCEEDED', latencyMs: Date.now() - startedMs, finishedAt: new Date() },
          });
          succeeded = true;
        } catch (err) {
          lastErr = err;
          await prisma.taskAttempt.update({
            where: { id: attemptRow.id },
            data: { status: 'FAILED', errorMsg: err.message, latencyMs: Date.now() - startedMs, finishedAt: new Date() },
          });
          if (!isTransientError(err) || attempt >= task.maxRetries) {
            break;
          }
          attempt += 1;
          await prisma.workflowTask.update({
            where: { id: task.id },
            data: { status: 'RETRYING', retryCount: attempt, errorMessage: err.message },
          });
          await emitActivityEvent({
            tenantId: wf.tenantId,
            businessId: wf.businessId,
            brandId: wf.brandId,
            workflowId: wf.id,
            taskId: task.id,
            eventType: 'TASK_RETRYING',
            title: `Retrying ${task.assignedCapability} (attempt ${attempt})`,
            detail: err.message,
            actorType: 'SYSTEM',
            correlationId,
          });
          await sleep(Math.min(2000, 400 * 2 ** attempt));
        }
      }

      if (!succeeded) {
        await prisma.workflowTask.update({
          where: { id: task.id },
          data: { status: 'FAILED', errorMessage: lastErr?.message || 'Task failed', completedAt: new Date() },
        });
        await prisma.workflowStep.updateMany({
          where: { workflowId: wf.id, stepNumber: task.stepOrder },
          data: { status: 'FAILED', finishedAt: new Date() },
        });
        await prisma.workflow.update({
          where: { id: wf.id },
          data: {
            status: 'FAILED',
            nextAction: `Review failed step (${task.assignedCapability}) and retry.`,
          },
        });
        await emitActivityEvent({
          tenantId: wf.tenantId,
          businessId: wf.businessId,
          brandId: wf.brandId,
          workflowId: wf.id,
          taskId: task.id,
          conversationId: wf.conversationId,
          eventType: 'TASK_FAILED',
          title: `${task.assignedCapability} failed`,
          detail: lastErr?.message || 'Unexpected error',
          actorType: 'SYSTEM',
          correlationId,
        });
        await createNotification({
          tenantId: wf.tenantId,
          businessId: wf.businessId,
          brandId: wf.brandId,
          type: 'FAILURE',
          title: `Workflow paused: ${wf.title}`,
          message: `One step encountered a temporary interruption and needs your retry.`,
          linkPath: '/activities',
        });
        if (wf.conversationId) {
          await prisma.conversationMessage
            .create({
              data: {
                tenantId: wf.tenantId,
                conversationId: wf.conversationId,
                role: 'AGENCY_MANAGER',
                content: `Preparing **${wf.title}** paused due to a temporary interruption. Click **Retry** on this message or open Agency Activities to resume where it left off.`,
                intent: wf.intent,
                riskClass: 'INFORMATIONAL',
                structuredPayload: {
                  type: 'WORKFLOW_FAILED',
                  workflowId: wf.id,
                  links: [{ label: 'Open Agency Activities', path: '/activities', id: wf.id }],
                },
                correlationId,
              },
            })
            .catch(() => {});
        }
        return prisma.workflow.findUnique({ where: { id: wf.id }, include: { tasks: true } });
      }

      // Research job contract: 0-source job MUST fail the workflow explicitly with reason & searched-no-evidence cells
      if (envelope.status === 'FAILED' && envelope.deliverable_type === 'RESEARCH_FAILED') {
        const failReason = envelope.deliverable?.failureReason || '0 verified external sources returned.';
        await prisma.workflowTask.update({
          where: { id: task.id },
          data: { status: 'FAILED', outputEnvelope: envelope, errorMessage: failReason, completedAt: new Date() },
        });
        await prisma.workflowStep.updateMany({
          where: { workflowId: wf.id, stepNumber: task.stepOrder },
          data: { status: 'FAILED', finishedAt: new Date() },
        });
        await prisma.workflow.update({
          where: { id: wf.id },
          data: {
            status: 'FAILED',
            currentStep: `Failed: ${failReason.slice(0, 120)}`,
            nextAction: 'Retry research when web search is available, or review searched-no-evidence cells.',
            completedAt: new Date(),
          },
        });
        if (wf.conversationId) {
          const allBrandJobs = await prisma.researchJob.findMany({
            where: { tenantId: wf.tenantId, brandId: wf.brandId, status: 'COMPLETED' },
            include: { findings: true },
            orderBy: { createdAt: 'desc' },
            take: 25,
          });
          const entityLockFail = envelope.deliverable?.entityLock || extractBrandEntityLock({ brand: wf.brand, business: wf.business || {}, confirmedFacts: [] });
          const cumFail = formatResearchOutputContract({
            brandName: wf.brand.name,
            question: wf.objective,
            findings: allBrandJobs.flatMap((j) => j.findings || []),
            entityLock: entityLockFail,
            canonicalMappings: envelope.deliverable?.canonicalMappings || null,
          });
          const header = renderCoverageScopeHeader({
            jobCoveredCells: 0,
            totalCells: cumFail.coverage.totalCells,
            cumCoveredCells: cumFail.coverage.coveredCells.length,
            completedJobCount: allBrandJobs.length,
            newSourcesCount: envelope.deliverable?.newSourcesCount ?? 0,
            duplicateSourcesCount: envelope.deliverable?.duplicateSourcesCount ?? 0,
            failedReason: failReason,
          });
          const gapLines = (envelope.deliverable?.gaps || []).map((g) => `- ${g}`).join('\n');
          await prisma.conversationMessage.create({
            data: {
              tenantId: wf.tenantId,
              conversationId: wf.conversationId,
              role: 'AGENCY_MANAGER',
              content: `${header}\n\n**Research Job Failed (NOT marked COMPLETED):** ${failReason}${gapLines ? `\n\n**Cell Search Log & Gaps:**\n${gapLines}` : ''}\n\n**Next Step:** Retry this research turn or ask for a cumulative summary of prior completed jobs.`,
              intent: wf.intent,
              riskClass: 'INFORMATIONAL',
              structuredPayload: {
                type: 'WORKFLOW_FAILED',
                workflowId: wf.id,
                researchJobId: envelope.deliverable?.researchJobId,
                links: [{ label: 'Open Agency Activities', path: '/activities', id: wf.id }],
              },
              correlationId,
            },
          }).catch(() => {});
        }
        return prisma.workflow.findUnique({ where: { id: wf.id }, include: { tasks: true } });
      }

      // Persist validated output envelope
      task.status = 'SUCCEEDED';
      task.outputEnvelope = envelope;
      statusByTaskId.set(task.id, 'SUCCEEDED');
      statusByCapability.set(task.assignedCapability, 'SUCCEEDED');
      completedOutputs.push(envelope);

      await prisma.workflowTask.update({
        where: { id: task.id },
        data: {
          status: 'SUCCEEDED',
          outputEnvelope: envelope,
          completedAt: new Date(),
        },
      });
      await prisma.workflowStep.updateMany({
        where: { workflowId: wf.id, stepNumber: task.stepOrder },
        data: { status: 'SUCCEEDED', finishedAt: new Date() },
      });

      if (
        ['MARKETING_STRATEGY', 'CAMPAIGN_BRIEF', 'CONTENT_ITEM'].includes(envelope.deliverable_type) ||
        (envelope.deliverable_type === 'CONTENT_PLAN' && envelope.deliverable?.status === 'IN_REVIEW')
      ) {
        approvalNeeded = true;
      }
      if (envelope.deliverable_type === 'RESEARCH_BLOCKED') {
        blockedReason = envelope.deliverable?.blockedReason;
      }

      // A1.3: Capture advisory downstream_handoff from specialist output without overriding deterministic marketing_delivery rules
      const handoffHint = Array.isArray(envelope.downstream_handoff) ? envelope.downstream_handoff : [];

      await emitActivityEvent({
        tenantId: wf.tenantId,
        businessId: wf.businessId,
        brandId: wf.brandId,
        workflowId: wf.id,
        taskId: task.id,
        conversationId: wf.conversationId,
        eventType: 'TASK_COMPLETED',
        title: `Completed ${task.assignedCapability.replace('_', ' ')}`,
        detail: envelope.rationale,
        actorType: 'AGENT',
        actorId: task.assignedCapability,
        metadata: {
          deliverableType: envelope.deliverable_type,
          deliverable: envelope.deliverable,
          downstreamHandoffHint: handoffHint,
        },
        correlationId,
      });
    }

    const finalStatus = approvalNeeded ? 'WAITING_FOR_USER' : 'COMPLETED';
    const nextAction = approvalNeeded
      ? 'Review and approve the generated deliverable in Approvals or its dedicated workspace.'
      : 'Review outputs in the corresponding workspace.';

    // Post structured recommendation summary back into originating conversation BEFORE marking the
    // workflow terminal, so polling clients never observe COMPLETED without the deliverable links (v2.0 Section 4.2 / Z2).
    if (wf.conversationId) {
      const deliverableLinks = [];
      const seenLinks = new Set();
      const pushDeliverableLink = (label, path, id) => {
        const key = `${path}::${id || ''}`;
        if (seenLinks.has(key)) return;
        seenLinks.add(key);
        deliverableLinks.push({ label, path, id });
      };
      for (const out of completedOutputs) {
        if (out.deliverable_type === 'MARKETING_STRATEGY') {
          pushDeliverableLink('Open Marketing Strategy', '/strategy', out.deliverable?.strategyId);
        } else if (out.deliverable_type === 'CAMPAIGN_BRIEF') {
          pushDeliverableLink('Open Campaigns', '/campaigns', out.deliverable?.campaignId);
        } else if (out.deliverable_type === 'CONTENT_PLAN') {
          pushDeliverableLink('Open Content Plans', '/content?tab=plans', out.deliverable?.contentPlanId);
        } else if (out.deliverable_type === 'CONTENT_ITEM') {
          pushDeliverableLink('Open Content Studio', '/content', out.deliverable?.contentItemId);
        } else if (out.deliverable_type === 'AD_SIMULATION') {
          pushDeliverableLink('Open Ad Simulation', '/performance?tab=simulation', out.deliverable?.simulationId);
        } else if (out.deliverable_type === 'PERFORMANCE_INSIGHT') {
          pushDeliverableLink('Open Performance Insights', '/performance', out.deliverable?.id);
        } else if (out.deliverable_type === 'ENGAGEMENT_DRAFTS') {
          pushDeliverableLink('Open Response Management', '/responses', wf.id);
        } else if (out.deliverable_type === 'PUBLISHING_READINESS_REPORT') {
          pushDeliverableLink('Open Publishing Readiness', '/content?tab=library&readiness=1', wf.id);
        }
      }
      if (wf.intent === 'AD_SIMULATION' && !deliverableLinks.some((l) => l.label === 'Open Ad Simulation')) {
        pushDeliverableLink('Open Ad Simulation', '/performance?tab=simulation', wf.id);
      }

      const publishReport = completedOutputs.find(
        (o) => o.deliverable_type === 'PUBLISHING_READINESS_REPORT'
      );
      const isEmptyPublishCheck =
        publishReport && Number(publishReport.deliverable?.approvedCount || 0) === 0;
      const effectiveNextAction = isEmptyPublishCheck
        ? 'No APPROVED or READY content versions are currently active. Open Content Studio to approve your draft (or select an approved version) before clicking Export Ready Package.'
        : nextAction;

      const researchReport = completedOutputs.find(
        (o) => o.deliverable_type === 'RESEARCH_REPORT'
      );
      const evidenceList = Array.from(
        new Set(completedOutputs.flatMap((o) => o.evidence_refs || []).filter(Boolean))
      ).slice(0, 8);
      const assumptionsList = completedOutputs.flatMap((o) => o.assumptions || []).slice(0, 4);

      let summaryText = `I've finished preparing **${wf.title}** for **${wf.brand.name}**.${
        approvalNeeded ? '\n\nPlease review the prepared deliverable and let me know if you approve or want adjustments.' : ''
      }${
        isEmptyPublishCheck && publishReport?.rationale ? `\n\n${publishReport.rationale}` : ''
      }${blockedReason ? `\n\nNote: ${blockedReason}` : ''}`;
      let effectiveEvidence = evidenceList.length ? evidenceList : ['Grounded in confirmed Brand Brain profile & guidelines'];
      let structuredFindings = [];

      // Output contract: never drop stored Research findings into a count-only summary message
      if (researchReport && wf.intent === 'RESEARCH') {
        const entityLock =
          researchReport.deliverable?.entityLock ||
          extractBrandEntityLock({
            brand: wf.brand,
            business: wf.business || {},
            confirmedFacts: [],
          });
        const contract = formatResearchOutputContract({
          brandName: wf.brand.name,
          question: wf.objective,
          findings: researchReport.deliverable?.findings || [],
          gaps: researchReport.deliverable?.gaps || [],
          recommendations: researchReport.deliverable?.recommendations || [],
          entityLock,
          mode: 'REPORT',
          noEvidenceCells: researchReport.deliverable?.noEvidenceCells || [],
          canonicalMappings: researchReport.deliverable?.canonicalMappings || null,
          displayLimit: 15,
          nextStep:
            researchReport.deliverable?.noEvidenceCells?.length > 0
              ? null
              : nextAction,
        });
        // Explicitly distinguish this-job coverage vs cumulative coverage across all completed jobs for this brand
        const allBrandJobs = await prisma.researchJob.findMany({
          where: { tenantId: wf.tenantId, brandId: wf.brandId, status: 'COMPLETED' },
          include: { findings: true },
          orderBy: { createdAt: 'desc' },
          take: 25,
        });
        const cumContract = formatResearchOutputContract({
          brandName: wf.brand.name,
          question: wf.objective,
          findings: allBrandJobs.flatMap((j) => j.findings || []),
          entityLock,
          noEvidenceCells: researchReport.deliverable?.noEvidenceCells || [],
          canonicalMappings: researchReport.deliverable?.canonicalMappings || null,
        });
        const scopeHeader = renderCoverageScopeHeader({
          jobCoveredCells: contract.coverage.coveredCells.length,
          totalCells: contract.coverage.totalCells,
          cumCoveredCells: cumContract.coverage.coveredCells.length,
          completedJobCount: allBrandJobs.length,
          newSourcesCount: researchReport.deliverable?.newSourcesCount ?? contract.validFindings.length,
          duplicateSourcesCount: researchReport.deliverable?.duplicateSourcesCount ?? 0,
        });
        const candidateText = `${scopeHeader ? `${scopeHeader}\n\n` : ''}${contract.text}${blockedReason ? `\n\nNote: ${blockedReason}` : ''}`;
        const gated = await runOutputValidatorGate({
          initialText: candidateText,
          validateParams: {
            entityLock,
            reconciliation: contract.reconciliation,
            coverage: contract.coverage,
            findings: contract.validFindings,
          },
          onViolation: async ({ attempt, violations }) => {
            await recordAudit({
              tenantId: wf.tenantId,
              businessId: wf.businessId,
              brandId: wf.brandId,
              actorType: 'AGENT',
              action: 'OUTPUT_VALIDATOR_FAILED',
              objectType: 'CONVERSATION_MESSAGE',
              objectId: wf.id,
              outcome: 'FAILED',
              details: { attempt, intent: 'RESEARCH', violations },
              correlationId,
            }).catch(() => {});
          },
          fallbackFn: () => `${scopeHeader ? `${scopeHeader}\n\n` : ''}**Direct Answer:** Verified **${contract.validFindings.length}** unique finding(s) for **${wf.brand.name}**${entityLock.officialDomain ? ` (\`${entityLock.officialDomain}\`)` : ''}. Output validator fell back to deterministic summary; open Brand Brain Research for full source records.`,
        });
        summaryText = gated.text;
        if (contract.evidenceLines.length > 0) effectiveEvidence = contract.evidenceLines;
        structuredFindings = contract.validFindings;
        pushDeliverableLink('Open Brand Brain Research', '/brands?tab=research', researchReport.deliverable?.researchJobId || wf.id);
      }

      await prisma.conversationMessage.create({
        data: {
          tenantId: wf.tenantId,
          conversationId: wf.conversationId,
          role: 'AGENCY_MANAGER',
          content: summaryText,
          intent: wf.intent,
          riskClass: approvalNeeded ? 'MATERIAL_RECORD_CHANGE' : 'RECOMMENDATION',
          structuredPayload: {
            type: 'RECOMMENDATION_CARD',
            workflowId: wf.id,
            ...(structuredFindings.length > 0
              ? {
                  researchFindings: structuredFindings.slice(0, 15).map((f) => ({
                    claim: f.claim,
                    summary: f.summary,
                    sourceTitle: f.sourceTitle,
                    sourceUrl: f.sourceUrl,
                    publisher: f.publisher,
                    confidence: f.confidence,
                    isVerified: Boolean(f.isVerified),
                  })),
                }
              : {}),
            recommendation: {
              recommendation: `Prepared deliverables for "${wf.title}"`,
              objectiveRationale: completedOutputs.map((o) => o.rationale).filter(Boolean).join(' ') || wf.objective,
              evidence: effectiveEvidence,
              assumptions: assumptionsList.length ? assumptionsList : ['Operates in MVP Assist Mode; no external publishing or spend executed.'],
              expectedOutcome: 'Structured, versioned deliverables ready for human review (not guaranteed metrics).',
              decisionRequired: approvalNeeded ? 'Review, edit if needed, and Approve or Request Changes.' : 'No mandatory approval required.',
              nextStep: effectiveNextAction,
            },
            links: [{ label: 'View Activity & Tasks', path: '/activities', id: wf.id }, ...deliverableLinks],
          },
          correlationId,
        },
      });
    }

    const updatedWorkflow = await prisma.workflow.update({
      where: { id: wf.id },
      data: {
        status: finalStatus,
        progressPct: approvalNeeded ? 90 : 100,
        currentStep: approvalNeeded ? 'Awaiting your review & approval' : 'Completed',
        nextAction,
        completedAt: finalStatus === 'COMPLETED' ? new Date() : null,
      },
      include: { tasks: { orderBy: { stepOrder: 'asc' } } },
    });

    await emitActivityEvent({
      tenantId: wf.tenantId,
      businessId: wf.businessId,
      brandId: wf.brandId,
      workflowId: wf.id,
      conversationId: wf.conversationId,
      eventType: finalStatus === 'COMPLETED' ? 'WORKFLOW_COMPLETED' : 'WORKFLOW_WAITING_APPROVAL',
      title: finalStatus === 'COMPLETED' ? `Completed: ${wf.title}` : `Ready for your review: ${wf.title}`,
      detail: nextAction,
      actorType: 'AGENCY_MANAGER',
      correlationId,
    });

    // createApprovalRequest already creates the unread APPROVAL_REQUIRED bell item when approvalNeeded is true;
    // only notify on completed non-gated workflows to prevent duplicate notifications per deliverable.
    if (!approvalNeeded) {
      await createNotification({
        tenantId: wf.tenantId,
        businessId: wf.businessId,
        brandId: wf.brandId,
        type: 'WORKFLOW_COMPLETED',
        title: `Completed: ${wf.title}${wf.brand?.name ? ` — ${wf.brand.name}` : ''}`,
        message: nextAction,
        linkPath: '/activities',
        metadata: { workflowId: wf.id },
      });
    }

    await recordAudit({
      tenantId: wf.tenantId,
      businessId: wf.businessId,
      brandId: wf.brandId,
      actorType: 'AGENCY_MANAGER',
      action: 'WORKFLOW_EXECUTED',
      objectType: 'WORKFLOW',
      objectId: wf.id,
      outcome: finalStatus,
      correlationId,
    });

    return updatedWorkflow;
  } finally {
    activeWorkflowIds.delete(workflowId);
  }
}
