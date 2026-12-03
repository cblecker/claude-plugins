// The types are written once, in types/index.d.ts: the engine requires that
// contract to be self-contained (it declares PluginState, so it cannot import
// from here). This file re-exports them so the hooks import from './types'.
export type { Severity, Location, Finding, QuoteCheck, CandidateCheck, Candidate, Reply, Thread, ReviewState, Review, Delta, ReviewSummary, FollowUpContext, VerdictStatus, Verdict, FollowUpItem, SlotRole, SlotStatus, Usage, Slot, RefuteVerdict, CounterQuote, Refutation, ChallengeState, GroupOverlap, Group, Draft, ReviewEvent, PlannedReply, PlannedLineComment, MovedDraft, PostingPlan, Stage, ChangeSummary, ReviewOverlap, ItemVerdict, BoardItem, BoardSection, FollowUpBoard, LensSelection, ReviewMeta, Board, PrMeta, Scope, PriorFinding, RunState, ResumePointer } from '../../types/index'

// The stages in which the review is still being made.
export const WORKING_STAGES = ['preparing', 'selecting', 'finding', 'grouping', 'challenging'] as const
export const isWorking = (run: { stage: string } | null | undefined): boolean => !!run && (WORKING_STAGES as readonly string[]).includes(run.stage)
