import type { PlanLedgerReadiness, PlanLedgerStatus, TaskGraphVerificationDisplayNode, TaskGraphVerificationSummary } from '@jobcopilot/agent-protocol'
import type { Lang } from './i18n'
import { repairSummaryProvesChecks, type PlanLedgerWithRepairTargetGoals } from './task-graph-repair-display'

export const TASK_GRAPH_PLAN_LABELS = {
  en: {
    'agent.taskGraph.currentPlan': 'Current plan',
    'agent.taskGraph.selectedPlan': 'Plan for selected turn',
    'agent.taskGraph.returnToCurrentPlan': 'Return to current plan',
    'agent.taskGraph.loadingSelectedPlan': 'Loading selected plan…',
    'agent.taskGraph.planUnavailable': 'This selected plan is unavailable.',
    'agent.taskGraph.evidenceSummary': 'Evidence summary',
    'agent.taskGraph.dependencies': 'Dependencies',
    'agent.taskGraph.noDependencies': 'No dependencies',
    'agent.taskGraph.statusUnavailable': 'Unavailable',
    'agent.taskGraph.readiness': 'Readiness',
    'agent.taskGraph.readiness.ready': 'Ready to start',
    'agent.taskGraph.readiness.waitingForDependencies': 'Waiting for dependencies',
    'agent.taskGraph.readiness.blockedDependency': 'Blocked by a dependency',
    'agent.taskGraph.readiness.waitingForRepair': 'Waiting for repair',
    'agent.taskGraph.readiness.repairEvidenceUnavailable': 'Repair verification evidence unavailable',
    'agent.taskGraph.readiness.active': 'In progress',
    'agent.taskGraph.readiness.terminal': 'Finished',
    'agent.taskGraph.readiness.unavailable': 'Unavailable',
    'agent.taskGraph.status.queued': 'Queued',
    'agent.taskGraph.status.running': 'Running',
    'agent.taskGraph.status.retrying': 'Retrying',
    'agent.taskGraph.status.waiting': 'Waiting',
    'agent.taskGraph.status.waitingForUser': 'Waiting for you',
    'agent.taskGraph.status.completed': 'Completed',
    'agent.taskGraph.status.failed': 'Failed',
    'agent.taskGraph.status.interrupted': 'Interrupted',
    'agent.taskGraph.status.cancelled': 'Cancelled',
    'agent.taskGraph.status.closed': 'Closed',
    'agent.taskGraph.repairAttemptFor': 'Repair attempt for',
    'agent.taskGraph.repairChecksNeedingAttention': 'Related checks needing attention',
    'agent.taskGraph.failedBranchReplacement.reason': 'The previous branch did not pass verification. The marked tasks replaced it.',
    'agent.taskGraph.failedBranchReplacement.successor': 'Current replacement',
    'agent.taskGraph.verification.title': 'Verification',
    'agent.taskGraph.verification.passed': 'Passed',
    'agent.taskGraph.verification.failed': 'Failed',
    'agent.taskGraph.verification.unverified': 'Not verified',
    'agent.taskGraph.verification.unavailable': 'Verification unavailable; no valid report was recorded.',
    'agent.taskGraph.verification.total': 'Checks',
    'agent.taskGraph.verification.passedCount': 'passed',
    'agent.taskGraph.verification.failedCount': 'failed',
    'agent.taskGraph.verification.unverifiedCount': 'unverified',
    'agent.taskGraph.verification.candidate_count_gte': 'At least this many candidates',
    'agent.taskGraph.verification.candidate_location_in': 'Candidates match the requested locations',
    'agent.taskGraph.verification.finding_count_gte': 'At least this many findings',
    'agent.taskGraph.verification.evidence_count_gte': 'At least this many evidence items',
    'agent.taskGraph.verification.all_candidates_have_evidence': 'All candidates have evidence',
    'agent.taskGraph.verification.all_findings_have_evidence': 'All findings have evidence',
    'agent.taskGraph.verification.reported_score_gte': 'Reported score threshold',
    'agent.taskGraph.verification.findings_from_scout_dependency': 'Analysis uses discovered jobs',
    'agent.taskGraph.verification.findings_cover_scout_candidates_gte': 'Findings cover at least this percentage of the declared Scout cohort',
    'agent.taskGraph.verification.minimumFindings': 'minimum findings',
    'agent.taskGraph.verification.minimumItems': 'minimum items',
    'agent.taskGraph.verification.aggregation.any': 'any',
    'agent.taskGraph.verification.aggregation.all': 'all',
    'agent.taskGraph.sources.title': 'Related task records',
    'agent.taskGraph.sources.disclaimer': 'These tasks are related to this answer. They are not sentence-level citations or independent verification.',
    'agent.taskGraph.sources.loading': 'Loading task details…',
    'agent.taskGraph.sources.unavailable': 'Task details are unavailable.',
    'agent.taskGraph.sources.goal': 'Task goal',
    'agent.taskGraph.sources.result': 'Result',
    'agent.taskGraph.sources.role.scout': 'Scout',
    'agent.taskGraph.sources.role.analyst': 'Analyst',
    'agent.taskGraph.sources.role.writer': 'Writer',
    'agent.taskGraph.sources.role.reviewer': 'Reviewer',
    'agent.taskGraph.sources.role.prepare': 'Prepare',
    'agent.taskGraph.sources.role.unsupported': 'Other task',
    'agent.taskGraph.sources.resultState.valid': 'Valid result',
    'agent.taskGraph.sources.resultState.missing': 'Result missing',
    'agent.taskGraph.sources.resultState.invalid': 'Result invalid',
    'agent.taskGraph.sources.resultState.unsupported_role': 'Unsupported result type',
    'agent.taskGraph.sources.resultState.not_terminal': 'Still in progress',
    'agent.taskGraph.sources.resultStatus.completed': 'Completed result',
    'agent.taskGraph.sources.resultStatus.partial': 'Partial result',
  },
  zh: {
    'agent.taskGraph.currentPlan': '当前计划',
    'agent.taskGraph.selectedPlan': '所选轮次的计划',
    'agent.taskGraph.returnToCurrentPlan': '返回当前计划',
    'agent.taskGraph.loadingSelectedPlan': '正在加载所选计划…',
    'agent.taskGraph.planUnavailable': '所选计划不可用。',
    'agent.taskGraph.evidenceSummary': '证据摘要',
    'agent.taskGraph.dependencies': '依赖项',
    'agent.taskGraph.noDependencies': '无依赖项',
    'agent.taskGraph.statusUnavailable': '不可用',
    'agent.taskGraph.readiness': '就绪状态',
    'agent.taskGraph.readiness.ready': '已就绪，可开始',
    'agent.taskGraph.readiness.waitingForDependencies': '等待依赖项完成',
    'agent.taskGraph.readiness.blockedDependency': '被依赖项阻止',
    'agent.taskGraph.readiness.waitingForRepair': '等待修复',
    'agent.taskGraph.readiness.repairEvidenceUnavailable': '修复核验证据不可用',
    'agent.taskGraph.readiness.active': '进行中',
    'agent.taskGraph.readiness.terminal': '已结束',
    'agent.taskGraph.readiness.unavailable': '不可用',
    'agent.taskGraph.status.queued': '排队中',
    'agent.taskGraph.status.running': '运行中',
    'agent.taskGraph.status.retrying': '重试中',
    'agent.taskGraph.status.waiting': '等待中',
    'agent.taskGraph.status.waitingForUser': '等待你处理',
    'agent.taskGraph.status.completed': '已完成',
    'agent.taskGraph.status.failed': '失败',
    'agent.taskGraph.status.interrupted': '已中断',
    'agent.taskGraph.status.cancelled': '已取消',
    'agent.taskGraph.status.closed': '已关闭',
    'agent.taskGraph.repairAttemptFor': '修复尝试：',
    'agent.taskGraph.repairChecksNeedingAttention': '相关待处理检查',
    'agent.taskGraph.failedBranchReplacement.reason': '上一分支未通过验证。标记任务已接手。',
    'agent.taskGraph.failedBranchReplacement.successor': '当前替代项',
    'agent.taskGraph.verification.title': '验证结果',
    'agent.taskGraph.verification.passed': '已通过',
    'agent.taskGraph.verification.failed': '未通过',
    'agent.taskGraph.verification.unverified': '未验证',
    'agent.taskGraph.verification.unavailable': '验证不可用；未记录有效报告。',
    'agent.taskGraph.verification.total': '检查项',
    'agent.taskGraph.verification.passedCount': '通过',
    'agent.taskGraph.verification.failedCount': '未通过',
    'agent.taskGraph.verification.unverifiedCount': '未验证',
    'agent.taskGraph.verification.candidate_count_gte': '候选职位数量至少',
    'agent.taskGraph.verification.candidate_location_in': '候选职位符合指定地点',
    'agent.taskGraph.verification.finding_count_gte': '分析结果数量至少',
    'agent.taskGraph.verification.evidence_count_gte': '证据项数量至少',
    'agent.taskGraph.verification.all_candidates_have_evidence': '候选职位均有证据',
    'agent.taskGraph.verification.all_findings_have_evidence': '分析结果均有证据',
    'agent.taskGraph.verification.reported_score_gte': '报告分数阈值',
    'agent.taskGraph.verification.findings_from_scout_dependency': '分析基于职位发现结果',
    'agent.taskGraph.verification.findings_cover_scout_candidates_gte': '分析结果至少覆盖声明的 Scout 候选集合比例',
    'agent.taskGraph.verification.minimumFindings': '最少分析结果',
    'agent.taskGraph.verification.minimumItems': '最少项目数',
    'agent.taskGraph.verification.aggregation.any': '任一',
    'agent.taskGraph.verification.aggregation.all': '全部',
    'agent.taskGraph.sources.title': '相关任务记录',
    'agent.taskGraph.sources.disclaimer': '这些任务与此回答相关，但不是逐句引用，也不代表独立验证。',
    'agent.taskGraph.sources.loading': '正在加载任务详情…',
    'agent.taskGraph.sources.unavailable': '任务详情不可用。',
    'agent.taskGraph.sources.goal': '任务目标',
    'agent.taskGraph.sources.result': '结果',
    'agent.taskGraph.sources.role.scout': '职位发现',
    'agent.taskGraph.sources.role.analyst': '分析',
    'agent.taskGraph.sources.role.writer': '撰写',
    'agent.taskGraph.sources.role.reviewer': '审核',
    'agent.taskGraph.sources.role.prepare': '准备',
    'agent.taskGraph.sources.role.unsupported': '其他任务',
    'agent.taskGraph.sources.resultState.valid': '结果有效',
    'agent.taskGraph.sources.resultState.missing': '缺少结果',
    'agent.taskGraph.sources.resultState.invalid': '结果无效',
    'agent.taskGraph.sources.resultState.unsupported_role': '不支持的结果类型',
    'agent.taskGraph.sources.resultState.not_terminal': '仍在进行中',
    'agent.taskGraph.sources.resultStatus.completed': '已完成结果',
    'agent.taskGraph.sources.resultStatus.partial': '部分结果',
  },
} as const satisfies Record<'en' | 'zh', Record<string, string>>

export type TaskGraphPlanLabelKey = keyof typeof TASK_GRAPH_PLAN_LABELS.en

export function taskGraphPlanLabel(lang: Lang, key: TaskGraphPlanLabelKey): string {
  return lang === 'zh' ? TASK_GRAPH_PLAN_LABELS.zh[key] : TASK_GRAPH_PLAN_LABELS.en[key]
}

const READINESS_LABELS: Record<PlanLedgerReadiness, TaskGraphPlanLabelKey> = {
  ready: 'agent.taskGraph.readiness.ready',
  waiting_for_dependencies: 'agent.taskGraph.readiness.waitingForDependencies',
  blocked_dependency: 'agent.taskGraph.readiness.blockedDependency',
  active: 'agent.taskGraph.readiness.active',
  terminal: 'agent.taskGraph.readiness.terminal',
  unavailable: 'agent.taskGraph.readiness.unavailable',
}
const BLOCKING_STATUSES = new Set<PlanLedgerStatus>(['failed', 'interrupted', 'cancelled', 'closed'])
type PlanNode = PlanLedgerWithRepairTargetGoals['nodes'][number]

/** Chooses display labels from the identity-matched owner read and its positional verification summary. */
export function projectTaskGraphReadinessLabels(
  plan: PlanLedgerWithRepairTargetGoals,
  verification: TaskGraphVerificationSummary | null,
  repairAttention: readonly TaskGraphVerificationDisplayNode[],
): readonly (readonly TaskGraphPlanLabelKey[])[] {
  const byKey = new Map(plan.nodes.map(node => [node.key, node] as const))
  return plan.nodes.map((node): TaskGraphPlanLabelKey[] => {
    const current = [READINESS_LABELS[node.readiness]]
    if (node.readiness !== 'blocked_dependency' || (node.status !== 'queued' && node.status !== 'waiting')) return current
    const blockers = blockingDependencies(node, byKey)
    if (!blockers) return current

    const candidates = plan.nodes.flatMap((repair, index) => {
      const targetIndex = repair.repairTargetNodeIndex
      const target = targetIndex === undefined ? undefined : plan.nodes[targetIndex]
      return targetIndex !== undefined && target?.status === 'failed' && blockers.has(target)
        && node.dependencies.some(dependency => dependency.key === target.key) && repair.repairTargetCheckIndexes?.length
        ? [{ repair, index, target, targetIndex }] : []
    })
    if (candidates.length !== 1) return current
    const { repair, index, target, targetIndex } = candidates[0]!
    const attention = repairAttention[index]
    const targetReport = verification?.nodes[targetIndex]
    const coversAll = attention && attention.status !== 'unavailable' && targetReport && targetReport.status !== 'unavailable'
      && attention.totalCount === repair.repairTargetCheckIndexes?.length
      && attention.totalCount === targetReport.failedCount + targetReport.unverifiedCount
    const proof = verification?.nodes[index]
    if (repair.status === 'completed') {
      if (!repairSummaryProvesChecks(proof, attention)) return [...current, 'agent.taskGraph.readiness.repairEvidenceUnavailable']
      if (!coversAll || blockers.size !== 1) return current
      const ready = node.status === 'queued' && node.dependencies.every(dependency =>
        dependency.key === target.key || dependency.status === 'completed')
      return [READINESS_LABELS[ready ? 'ready' : 'waiting_for_dependencies']]
    }
    if (repair.status && BLOCKING_STATUSES.has(repair.status) && (!proof || proof.status === 'unavailable')) {
      return [...current, 'agent.taskGraph.readiness.repairEvidenceUnavailable']
    }
    if (coversAll && blockers.size === 1 && (repair.status === 'running' || repair.status === 'queued' && repair.readiness === 'ready')) {
      return ['agent.taskGraph.readiness.waitingForRepair']
    }
    return current
  })
}

function blockingDependencies(node: PlanNode, byKey: ReadonlyMap<string, PlanNode>): ReadonlySet<PlanNode> | null {
  const visited = new Set<string>(), blockers = new Set<PlanNode>()
  const visit = (edge: PlanNode['dependencies'][number]): boolean => {
    const dependency = byKey.get(edge.key)
    if (!dependency?.status || dependency.status !== edge.status) return false
    if (visited.has(edge.key)) return true
    visited.add(edge.key)
    if (BLOCKING_STATUSES.has(dependency.status)) blockers.add(dependency)
    return dependency.dependencies.every(visit)
  }
  return node.dependencies.every(visit) ? blockers : null
}
