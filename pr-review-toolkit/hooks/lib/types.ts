// The types are written once, in types/index.d.ts: the engine requires that
// contract to be self-contained (it declares PluginState, so it cannot import
// from here). This file re-exports them so the hooks import from './types'.
export type {
  Severity,
  Location,
  Finding,
  QuoteCheck,
  CandidateCheck,
  Candidate,
  Reply,
  Thread,
  ReviewState,
  Review,
  Delta,
  ReviewSummary,
  FollowUpContext,
  VerdictStatus,
  Verdict,
  FollowUpItem,
  SlotRole,
  SlotStatus,
  Usage,
  Slot,
  RefuteVerdict,
  CounterQuote,
  Refutation,
  ChallengeState,
  GroupOverlap,
  Group,
  Draft,
  ReviewEvent,
  PlannedReply,
  PlannedLineComment,
  MovedDraft,
  PostingPlan,
  Stage,
  ChangeSummary,
  ReviewOverlap,
  ItemVerdict,
  BoardItem,
  BoardSection,
  FollowUpBoard,
  LensSelection,
  ReviewMeta,
  Board,
  PrMeta,
  Scope,
  HeadMoved,
  PriorFinding,
  RunState,
  ResumePointer,
} from '../../types/index'
import type { Group, RunState, Slot } from '../../types/index'

// The stages in which the review is still being made.
export const WORKING_STAGES = ['preparing', 'selecting', 'finding', 'grouping', 'challenging'] as const
export const isWorking = (run: { stage: string } | null | undefined): boolean => !!run && (WORKING_STAGES as readonly string[]).includes(run.stage)
// The stages in which the board exists, where an on-demand challenge can run.
export const ON_BOARD_STAGES = ['board', 'drafting', 'preview'] as const
export const isOnBoard = (run: { stage: string } | null | undefined): boolean => !!run && (ON_BOARD_STAGES as readonly string[]).includes(run.stage)

// A challenge queued or under way.
export const inFlight = (g: Group | undefined): boolean => !!g && (g.challenge === 'queued' || g.challenge === 'running')
// In-flight challenges whose refuters are gone settle; an item keeps the verdict it had.
export const settleChallenges = (groups: Group[]): Group[] =>
  groups.map((g) => (inFlight(g) ? { ...g, challenge: g.refutation ? ('done' as const) : ('failed' as const) } : g))

// The slot an agent fills, by its id.
export function slotOf(run: RunState | null, agentId: string | undefined): [string, Slot] | null {
  if (!run || !agentId) return null
  return Object.entries(run.slots).find(([, s]) => s.agentId === agentId) ?? null
}
