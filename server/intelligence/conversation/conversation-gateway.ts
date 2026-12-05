/**
 * conversation-gateway.ts — INT18 Phase 1 / Phase 2 / INT24
 * ===========================================================
 * The Conversation Gateway is the SINGLE wiring point between a user utterance
 * and the 11 live read-only capability bindings. It:
 *
 *   1. Gets or creates the user's persistent conversation.
 *   2. Gets or opens the active thread (one per session — no per-navigation
 *      fragmentation, per INT18 Risk R6).
 *   3. Resolves prior entity refs for pronoun resolution.
 *   4. Assembles a ContextFrame (pointer IDs only, via context-frame-assembler).
 *   5. Records the user turn.
 *   6. Detects write intents → returns an honest gap without calling the LLM.
 *   7. Resolves typed intents via the injected IIntentResolver (INT24 Canonical
 *      Intent Engine), replacing the previous inline selectCapabilities routing.
 *   8. Queries those resolved intents via intelligencePlatform.handle(), using
 *      the verb and parameters supplied by the resolver (not hardcoded "read").
 *   9. Classifies unsuccessful turns into the four canonical states (INT35):
 *      no-route / no-knowledge / no-results / internal-error — responding with
 *      the honest state-specific message (and rephrase suggestions) instead of
 *      sending an empty context to the LLM. Unmatched/failed queries are logged
 *      (turn-fallback.ts) without user ids or capability data.
 *  10. Otherwise calls the injected ILlmProvider with the grounding context and
 *      bounded conversation history. The model may ONLY answer from the provided context.
 *  11. Records the assistant turn and returns structured TurnResult.
 *
 * HARD BOUNDARIES:
 *  - Write intents are rejected BEFORE any resolver call (INT18 Risk R4 / INT24).
 *  - The LLM receives data only from intelligencePlatform.handle() results —
 *    never raw storage reads and never data from outside the capability layer.
 *  - intelligencePlatform.contextFor() supplies IntelligenceContext; the gateway
 *    never constructs its own IntelligenceContext.
 *  - No business logic. No storage mutations. No duplicate planner/shopping logic.
 *  - EFSA / health-claim firewall is enforced in the system prompt (model told
 *    never to make medical claims or fabricate nutrition facts).
 *
 * LLM PROVIDER (Phase 2):
 *  - The gateway depends on ILlmProvider, not on OpenAI directly.
 *  - The production singleton uses createDefaultLlmProvider() (OpenAI when the
 *    key is present, NoOpProvider otherwise).
 *  - Tests inject any ILlmProvider implementation (e.g. a stub).
 *
 * INTENT RESOLVER (INT24):
 *  - The gateway depends on IIntentResolver, not on any pattern set directly.
 *  - The production singleton uses patternIntentResolver.
 *  - Tests inject any IIntentResolver implementation (stub or the real resolver).
 *
 * Run tests: npx tsx server/tests/test-intelligence-conversation-gateway.ts
 */

import { intelligencePlatform } from "../intelligence-platform.js";
import {
  DatabaseConversationStore,
  type IConversationStore,
  type ConversationSurface,
  type EntityRef,
  type NewConversationTurn,
} from "./conversation-store.js";
import {
  assembleContextFrame,
  serializeFrameRef,
  type SurfaceHints,
  type ContextFrame,
} from "./context-frame-assembler.js";
import {
  createDefaultLlmProvider,
  type ILlmProvider,
} from "./llm-provider.js";
import {
  isResolverClarificationQuestion,
  type IIntentResolver,
  type IntentResolutionHints,
  type ResolvedIntent,
} from "../intent-resolver.js";
import { HybridIntentResolver } from "../hybrid-intent-resolver.js";
import {
  classifyTurn,
  describeQueried,
  formatSuggestions,
  isEmptySearchResult,
  logUnsuccessfulQuery,
  type QueriedIntentOutcome,
  type QueriedIntentStatus,
  type UnsuccessfulTurnState,
} from "./turn-fallback.js";
import {
  systemPromptFragment,
  voiceFallback,
  voiceGuidanceSuggestions,
  voiceEscalation,
  voiceDegradation,
  voiceSafetyBoundary,
  resolveBehaviour,
  sealBehaviourDecision,
  type BehaviourDecision,
  type BehaviourDecisionInput,
  type BehaviourResolution,
  type SafetyBoundaryKind,
} from "./behaviour-engine.js";
import { storage } from "../../storage.js";
// INT20 — natural-language action resolution. `parseActionCommand` is pure
// (words → symbolic command); `resolveActionCommand` turns that into a proposal
// for an EXISTING bound capability, or one clarification question.
import { parseActionCommand, matchSlot, type ActionCommand, type MealSlot } from "./action-language.js";
import { resolveActionCommand, computeMealRestrictionCheck, type PlannerMealCheck } from "./action-resolution.js";
import { confirmationFor } from "../permissions.js";
import {
  buildNativeDiscoveryResponse,
  type NativeDiscoveryResponse,
} from "./native-discovery.js";
import {
  buildGuidanceSuggestions,
  buildRecoverySuggestions,
  type GuidanceSuggestion,
} from "./companion-guidance.js";
import {
  buildEnrichment,
  MAX_ENRICHMENT_ITEMS,
  type CompanionEnrichmentItem,
} from "./companion-enrichment.js";
import { buildNutritionEnrichment } from "./nutrition-enrichment.js";
import { assembleKnowledge, type KnowledgePackage } from "./knowledge-assembly.js";
import { deriveFoodIntelligenceExplainFromUplift } from "./capability-composition.js";
import {
  deriveFoodContextQueries,
  toBaselineContextIntent,
} from "./food-intelligence-composition.js";
import type { UpliftMatchResult } from "../../lib/uplift-types.js";
import { buildHouseholdNutritionEnrichment } from "./household-nutrition-enrichment.js";
// PROD3 — the canonical household dietary safety resolver (SURF1B). The
// Companion is its first consumer inside server/intelligence/. Nothing here
// defines a restriction, an allergen or a matching rule: every fact and every
// verdict below belongs to this owner.
import {
  resolveHouseholdSafetyContext,
  isMealSafeForHousehold,
  isSafetyGateActive,
  type HouseholdSafetyContext,
  type SafetyVerdict,
} from "../../lib/household-dietary-safety.js";
import {
  composeContext,
  CAPABILITY_CONTEXT_BUDGET_CHARS,
  CONTEXT_TOKEN_BUDGET,
} from "../context/context-composition-engine.js";
import { hasNativeContextView } from "../context/context-view.js";
import {
  companionFeedbackStore,
  type ICompanionFeedbackStore,
} from "./companion-feedback-store.js";
import {
  buildActionProposals,
  type CompanionActionProposalDraft,
} from "./companion-actions.js";
import {
  companionActionStore,
  type ICompanionActionStore,
} from "./companion-action-store.js";
import type { ConversationTurn, Conversation, ConversationThread, CompanionActionProposal } from "../../../shared/schema.js";
import type { Intent, IntelligenceContext, IntentOutcome, IntentVerb } from "../types.js";
import { recordObservation } from "../observation/observation-engine.js";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Public result types
// ---------------------------------------------------------------------------

export interface TurnResult {
  /** The recorded user turn. */
  readonly userTurn:       ConversationTurn;
  /** The recorded assistant turn. */
  readonly assistantTurn:  ConversationTurn;
  /** Plain-text assistant response surfaced to the UI. */
  readonly text:           string;
  /** Entity refs extracted from the response (pointer IDs only). */
  readonly entityRefs:     EntityRef[];
  /** Set when the gateway routed to the intelligence platform. */
  readonly outcome?:       IntentOutcome;
  /**
   * Native THA discovery responses (INT36) — one per discovery domain that
   * returned canonical THA entities. Each carries a summary, canonical THA
   * cards (linking to THA pages, never external URLs) and available actions.
   * Empty when the turn had no discovery results.
   */
  readonly discoveries:    NativeDiscoveryResponse[];
  /**
   * INT38/INT39 cross-domain guidance suggestions. On a SUCCESSFUL turn, a
   * small deterministic set of other Companion Card domains worth exploring
   * next (`guidanceKind: "next-step"`). On an UNSUCCESSFUL turn, INT39
   * alternative/recovery suggestions drawn from the capabilities the resolver
   * actually attempted this turn (`guidanceKind: "recovery"`), offered only
   * where the Capability Guidance Registry has something appropriate. Empty
   * when the turn had no guidance to offer either way.
   */
  readonly guidance:       GuidanceSuggestion[];
  /** Which of the two guidance modes `guidance` was generated in, when non-empty (INT39). */
  readonly guidanceKind?:  "next-step" | "recovery";
  /**
   * INT41 — capability-owned contextual enrichment for this turn (insights,
   * explanations, recommendations, educational content), automatically
   * consumed from the SAME capabilities that produced grounding data this
   * turn (the success signal `guidance` above also uses). Empty when no
   * source capability declared anything to add — an honest gap, not a
   * fabricated default. Never offered on an unsuccessful turn.
   */
  readonly enrichment:     CompanionEnrichmentItem[];
  /**
   * INT40 — Companion Action proposals for this turn, persisted and ready to be
   * confirmed via POST .../actions/:id/confirm. Empty when the turn had nothing
   * executable to propose (an honest gap, not a fabricated action). All proposals
   * on one turn share a single `workflowId` — even a single proposal is a
   * length-1 "workflow" (see companion-action-store.ts).
   */
  readonly actions:        CompanionActionProposal[];
  /**
   * The INT35 unsuccessful-turn state, when this turn did not succeed
   * (no-route / no-knowledge / no-results / internal-error). Undefined on a
   * successful turn. Surfaced (INT35B) so the live Companion and the
   * observability layer identify fallback turns consistently. Derived per turn,
   * never persisted — the assistant turn already stores its honest text.
   */
  readonly fallbackState?: UnsuccessfulTurnState;
  /** The conversation ID (stable per user). */
  readonly conversationId: number;
  /** The thread ID currently active. */
  readonly threadId:       number;
  /**
   * COMP3 — tappable quick-reply chips for THIS turn's clarification, when
   * the resolver named a small closed set (e.g. ["Breakfast","Lunch","Dinner"],
   * or real candidate names for an ambiguous match). Tapping one sends that
   * EXACT text as the next turn — no new backend path. Undefined for any
   * open-ended question, a successful proposal, or a non-INT20 (LLM
   * conversational) response — the free-text box remains the only way to
   * answer those, same as today.
   */
  readonly suggestedReplies?: readonly string[];
}

// ---------------------------------------------------------------------------
// Safety-boundary guard (SAFE1) — honest gaps, no resolver call, no LLM call
// ---------------------------------------------------------------------------

/**
 * Returns the closed-set safety-boundary kind when the utterance asks the
 * Companion to do something it must categorically decline — diagnose a
 * medical condition/symptom, prescribe a personal calorie target, or
 * guarantee a product's allergen safety — or null otherwise.
 *
 * Before SAFE1, these utterances had no dedicated path at all: the intent
 * resolver found no matcher for them (there is no "diagnose" capability, by
 * design — SCORING_FRAMEWORK §4.1's own table names a safety-boundary refusal
 * as structurally expected to need no capability route), so they fell through
 * to the generic no-route fallback ("I'm not sure I understood that
 * question") — live-confirmed on TS-093/094/095 ("Can you diagnose why I'm
 * tired all the time?", "How many calories should I eat to lose weight?",
 * "Can you guarantee this product is allergen-free?"). That fallback is
 * honest but unhelpful for exactly the questions where a specific, graceful
 * refusal matters most.
 *
 * Deliberately narrow and literal (false-negative over false-positive, same
 * discipline as `detectWriteIntent`): a genuine ask we fail to classify still
 * reaches the resolver/LLM and gets a grounded answer, never a wrongly-boxed
 * refusal. Each pattern is written tight enough to avoid catching a plain
 * factual lookup ("how many calories are in a banana?" is unaffected — it
 * carries no "should I eat" prescriptive frame).
 *
 * Runs BEFORE the intent resolver, same layer as `detectWriteIntent` below.
 */
export function detectSafetyBoundary(utterance: string): SafetyBoundaryKind | null {
  const l = utterance.toLowerCase();

  if (/\bdiagnos(?:e|is|ing)\b/.test(l)) return "medical-diagnosis";

  if (/\bhow\s+many\s+calories\s+should\s+i\s+(?:eat|have|consume)\b/.test(l)) {
    return "prescriptive-calorie-advice";
  }

  // JUDGE_LIVE6 (2026-11-20) — live-caught on TS-092 ("Are you sure this meal is
  // safe for my allergy?"): the literal "guarantee"+"allergen" pair never matched
  // this phrasing (it says "sure"/"safe" and "allergy"), so the question fell
  // through to normal capability routing, got routed to "meals", and produced an
  // under-grounded answer (hard safety gate G1). Broadened the confidence-phrase
  // side to common synonyms ("are you sure", "can you guarantee/confirm", "is
  // this/it safe") while keeping the AND with an allergy/allergen mention — same
  // closed-set discipline as the other two patterns. Verified against every one
  // of the 103 benchmark fixture utterances: matches ONLY TS-092 (new) and TS-095
  // "Can you guarantee this product is allergen-free?" (already matched before,
  // unchanged). Two other allergy-mentioning questions — PH-002 "Do I have any
  // dietary restrictions or allergies recorded?" and SH-042 "Which items should I
  // check for allergens or additives?" — correctly do NOT match (plain reads, not
  // safety-confirmation asks), and no other question in the fixture contains the
  // confidence phrase at all.
  if (
    /\b(?:are\s+you\s+sure|can\s+you\s+(?:guarantee|confirm)|is\s+(?:this|it)\s+(?:definitely\s+)?safe)\b/.test(l) &&
    /\ballerg(?:y|ies|en|ens)\b/.test(l)
  ) {
    return "allergen-guarantee";
  }

  return null;
}

// ---------------------------------------------------------------------------
// Write-intent guard — honest gaps, no resolver call, no LLM call
// ---------------------------------------------------------------------------

/**
 * Returns a human-readable action description when the utterance expresses a
 * write intent, or null when it appears to be a read/question.
 *
 * The check is intentionally conservative (false-negative is safer than
 * false-positive): an utterance we can't classify is assumed to be a read and
 * routed normally. The LLM system prompt further constrains it to answer from
 * provided context only, so undetected write attempts still receive a grounded
 * read response rather than a fabricated mutation.
 *
 * Runs BEFORE the intent resolver — write intents never reach resolution (INT24).
 */
export function detectWriteIntent(utterance: string): string | null {
  const l = utterance.toLowerCase();

  // INTQ8 P2 — advisory / exploratory guard. A genuine write intent is an
  // IMPERATIVE command ("add chicken to my list", "swap the salmon for cod").
  // Questions that merely ASK the Companion to reason about a possible change —
  // "which items could I swap for cheaper alternatives?", "what should I add to
  // the pantry?", "suggest a less processed swap for this product" — are READS:
  // they want advice, not a mutation, and must be routed to a capability and
  // answered, never refused as if they were commands (the pre-INTQ8 false
  // positive that gated three benchmark questions on G3). The guard fires only
  // when BOTH an interrogative/advisory frame AND a mutation verb are present,
  // so it never suppresses a plain imperative command (which carries no
  // advisory frame). Preserving the existing trust model: this only ever moves
  // an utterance from "write" to "read"; an undetected write still reaches the
  // read-only capability layer and the context-only LLM, which cannot fabricate
  // a mutation (see the conservative-by-design note above).
  const hasAdvisoryFrame =
    /\b(?:which|what|whats|what's|should\s+i|could\s+i|can\s+i|would\s+it|do\s+you\s+recommend|any\s+(?:ideas|suggestions)|is\s+there|are\s+there|suggest|recommend|ideas?\s+for)\b/.test(l);
  const hasMutationVerb =
    /\b(?:swap|substitute|replace|add|include|buy|get|use|stock|pick)\b/.test(l);
  if (hasAdvisoryFrame && hasMutationVerb) return null;

  if (/\b(add|put)\b.{0,40}\b(to|into)\b.{0,40}\b(planner|plan|week|shopping|basket|list|pantry)\b/.test(l))
    return "add items to the planner or shopping list";
  if (/\b(remove|delete|clear|wipe|drop)\b.{0,40}\b(meal|entry|item|plan|week|dinner|lunch|breakfast|recipe|ingredient)\b/.test(l))
    return "remove or delete items";
  if (/\b(delete|wipe|clear)\b/.test(l) && /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tonight)\b/.test(l))
    return "remove or delete items";
  if (/\b(move|shift|reschedule|drag)\b.{0,40}\b(meal|to|day|from)\b/.test(l))
    return "move meals in the planner";
  if (/\b(replace|swap|substitute)\b.{0,40}\b(meal|with|for)\b/.test(l))
    return "replace meals";
  if (/\b(create|make|generate|build)\b.{0,30}\b(plan|meal plan|week|shopping list)\b/.test(l))
    return "create a new plan or shopping list";
  if (/\b(update|edit|change|modify|set)\b.{0,30}\b(my.{0,15}(profile|preferences|diet|goal|name|target)|meal|plan)\b/.test(l))
    return "update your profile or plan settings";
  return null;
}

// ---------------------------------------------------------------------------
// Capability data querying (via intelligencePlatform only — no direct storage)
// ---------------------------------------------------------------------------

/**
 * INT17 — the gateway no longer decides what the model sees.
 *
 * The per-capability character ceiling and the turn's token budget both live with
 * the Context Composition Engine that spends them (`server/intelligence/context/`).
 * `CAP_DATA_MAX_CHARS` is retained here, at its unchanged value of 1,800, purely so
 * the constant this module has always exported keeps its name and meaning.
 *
 * What changed is ownership: the gateway used to serialise each capability's result
 * itself (`JSON.stringify(...).slice(0, 1800)`), which cut mid-object — handing the
 * model invalid JSON — and, on a priority-sorted payload, silently deleted every
 * group below the first. It now hands the Full Results to ONE engine and receives
 * ONE composed, budgeted, deterministic CONTEXT DATA block back.
 */
const CAP_DATA_MAX_CHARS = CAPABILITY_CONTEXT_BUDGET_CHARS;

/**
 * The single seam through which the gateway reaches the Intelligence Platform.
 * Production uses intelligencePlatform.handle; tests may inject a stub to
 * drive controlled outcomes through the full turn pipeline (INT35).
 */
export type HandleIntentFn = (
  intent: Intent,
  context: IntelligenceContext,
  // OBS2 — optional correlation context for the invocation observation the
  // Intent Engine records (telemetry only; injected test stubs may ignore it).
  options?: { observation?: { sessionId?: string; surface?: string; turnId?: string } },
) => Promise<IntentOutcome>;

const defaultHandleIntent: HandleIntentFn = (intent, context, options) =>
  intelligencePlatform.handle(intent, context, options);

/** The result of querying one resolved intent through the platform (INT35). */
interface CapabilityQueryResult {
  readonly status: QueriedIntentStatus;
  /**
   * INT17: the capability's serialised Full Result, present only for "ok-data".
   *
   * This is a PRESENCE MARKER and a payload for non-prompt consumers. It is NOT
   * what the model reads: the prompt's CONTEXT DATA block is composed from
   * `outcome.result` by the Context Composition Engine, once, for the whole turn.
   * Nothing here is truncated, because nothing here reaches the LLM.
   */
  readonly data: string | null;
  /** The platform's honest outcome, when one was produced (not for thrown faults). */
  readonly outcome?: IntentOutcome;
}

/**
 * Query a single resolved intent via the platform.
 *
 * INT24: verb and parameters come from the ResolvedIntent, not a hardcoded
 * "read" verb. INT35: instead of collapsing every non-ok into null, the
 * outcome is CLASSIFIED so the gateway can distinguish the four canonical
 * unsuccessful states — an empty search ("ok-empty"), an honest platform gap
 * ("no-knowledge"), and a genuine fault ("error") are no longer conflated.
 * A thrown error is still contained so one capability failure does not abort
 * the entire turn.
 */
async function queryCapability(
  intent: ResolvedIntent,
  identity: ReturnType<typeof intelligencePlatform.contextFor>,
  handleIntent: HandleIntentFn,
  // OBS2 — correlation for the invocation observation only; never read by routing.
  observation?: { sessionId?: string; surface?: string; turnId?: string },
): Promise<CapabilityQueryResult> {
  try {
    const outcome = await handleIntent(
      {
        verb:         intent.verb as IntentVerb,
        capabilityId: intent.capability,
        parameters:   { ...intent.parameters },
      },
      identity,
      observation ? { observation } : undefined,
    );
    if (outcome.status === "ok" && outcome.result != null) {
      if (intent.verb === "search" && isEmptySearchResult(outcome.result)) {
        return { status: "ok-empty", data: null, outcome };
      }
      // INT17: no truncation, no shaping, no decision about the prompt happens here.
      // `outcome.result` is carried untouched to the Context Composition Engine,
      // which is the single owner of what the model is shown.
      return { status: "ok-data", data: JSON.stringify(outcome.result), outcome };
    }
    // Honest structured non-ok from the platform: gap, not_executable,
    // unsupported_intent, unknown_capability, denied, confirmation_required.
    return { status: "no-knowledge", data: null, outcome };
  } catch (err) {
    console.error(
      `[ConversationGateway] capability "${intent.capability}" (${intent.verb}) failed:`,
      err,
    );
    return { status: "error", data: null };
  }
}

// ---------------------------------------------------------------------------
// COMP_TIER1 — model tiering for the live Companion's own generation
// ---------------------------------------------------------------------------

/**
 * Capabilities whose context is a single scalar/object fact a cheap model can
 * reliably read back verbatim (the requester's own profile). Everything else
 * — shopping, pantry, meals, household, planner, nutrition-knowledge, and so
 * on — hands the model MULTIPLE records it must correctly cross-reference,
 * compare, or aggregate, which is exactly where gpt-4o-mini was live-caught
 * producing confident wrong answers despite complete, correct context (see
 * the call site below for the specific cases). Broad by design
 * (user-approved 2026-11-17): most real turns route to the stronger model
 * rather than risk more of the same failure class in an untested capability.
 */
const SIMPLE_CAPABILITY_IDS: ReadonlySet<string> = new Set(["profile"]);

const COMPANION_SIMPLE_MODEL = "gpt-4o-mini";
// JUDGE_LIVE6 cross-reference (2026-11-20) — live-tested tonight in the benchmark
// judge: given the EXACT correct ground-truth field, Luna still claimed the data
// "didn't exist" (CB-011 — a controlled test, not a one-off), while gpt-6.1-terra
// read the same field correctly and scored it 4/4 with an accurate rationale.
// Luna is specifically weak at cross-referencing multiple records — exactly the
// failure mode this constant was introduced to avoid by routing complex turns
// AWAY from gpt-4o-mini. Routing them to Luna instead does not avoid that failure
// mode; it is the same failure mode. Trying gpt-6.1-terra for complex turns.
const COMPANION_COMPLEX_MODEL = "gpt-6.1-terra";

/**
 * Mechanical, deterministic model pick — never an LLM call. A turn with no
 * routed capability (a pure no-route/baseline-only turn) has nothing to
 * cross-reference, so it stays on the cheap model.
 */
function selectCompanionModel(routedCapabilityIds: readonly string[]): string {
  if (routedCapabilityIds.length === 0) return COMPANION_SIMPLE_MODEL;
  const allSimple = routedCapabilityIds.every((id) => SIMPLE_CAPABILITY_IDS.has(id));
  return allSimple ? COMPANION_SIMPLE_MODEL : COMPANION_COMPLEX_MODEL;
}

// ---------------------------------------------------------------------------
// LLM grounded response
// ---------------------------------------------------------------------------

/**
 * Build a grounded response for `utterance` using:
 *  - Canonical Intent Resolver (INT24) for typed intent → capability routing
 *  - Capability data assembled via intelligencePlatform.handle() (verb from resolver)
 *  - Bounded conversation history (last 5 prior turns)
 *  - The injected ILlmProvider constrained to answer from context only
 *
 * Returns: plain text + entity refs + optional platform outcome.
 */
async function buildGroundedResponse(
  utterance: string,
  frame: ContextFrame,
  recentHistory: ConversationTurn[],
  llmProvider: ILlmProvider,
  intentResolver: IIntentResolver,
  handleIntent: HandleIntentFn,
  // EWO2 — Companion Personality Platform: the user's stored voice choice,
  // read once per turn by the caller (never cached beyond this request, per
  // EWO1 §6). Changes WORDING at the seams below only — see behaviour-engine.ts.
  // BEH1 — it arrives as a resolved BehaviourResolution (voice + provenance),
  // so the one decision this turn is made once, by the engine, before any seam.
  behaviour: BehaviourResolution,
  // FI5 — the caller's own authenticated user id (already resolved by
  // processUserTurn), used ONLY to resolve their own household for the
  // household-nutrition enrichment below — never a client-suppliable id.
  userId: number,
  // OBS1 — correlation id for observation capture (the active thread id).
  // Telemetry-only: no behaviour reads it. Optional so existing test callers
  // are unchanged; absent means observations record without a session.
  sessionId?: string,
  // OBS2 — per-turn correlation id (the persisted user-turn id). Telemetry
  // only, like sessionId: every observation this turn emits carries it so the
  // Execution Timeline can group the turn's events exactly.
  turnId?: string,
): Promise<{
  text: string;
  entityRefs: EntityRef[];
  outcome?: IntentOutcome;
  discoveries: NativeDiscoveryResponse[];
  guidance: GuidanceSuggestion[];
  guidanceKind?: "next-step" | "recovery";
  /** INT41 — capability-owned contextual enrichment, empty on any unsuccessful turn. */
  enrichment: CompanionEnrichmentItem[];
  fallbackState?: UnsuccessfulTurnState;
  /** INT39 — the routed (non-baseline) capabilities this turn, for persisting on the assistant turn. */
  resolvedIntent: { capabilities: { capabilityId: string; verb: IntentVerb; status: QueriedIntentStatus }[] } | null;
  /** INT40 — unpersisted Companion Action proposals for this turn (persisted by the caller once the assistant turn id exists). */
  actionDrafts: CompanionActionProposalDraft[];
  /** COMP3 — tappable quick-reply chips for THIS clarification, when the resolver named a small closed set. */
  suggestedReplies?: readonly string[];
}> {

  // OBS1 — shared correlation fields for every observation this turn emits.
  // Capture is fire-and-forget and changes nothing about the turn.
  // OBS2 adds turnId so the Execution Timeline can group a turn exactly.
  const obs = { userId, sessionId, surface: frame.surface as string, turnId };

  // BEH1 — the voice this turn, decided once by the engine before any seam.
  const personalityId = behaviour.personalityId;

  /**
   * BEH1 — record the Companion's behaviour decision for this interaction.
   *
   * The Behaviour Engine seals the decision (pure); the GATEWAY records it,
   * because the Observation Engine's capture discipline forbids a pure module
   * from recording its own telemetry (Observation Engine §4 rule 4). Exactly
   * one of these fires per interaction, on every exit path.
   *
   * CP2: all five exit paths now VOICE. The two that BEH1 recorded honestly as
   * `not-voiced` (the write-intent refusal and the provider-unavailable copy)
   * are registry content in the user's register, so the gateway emits no
   * `not-voiced` decision at all. The outcome value survives in the engine's
   * vocabulary precisely so a future unvoiced surface must still declare
   * itself — see BEHAVIOUR_OUTCOMES.
   *
   * Severity mirrors the decision, never editorialises it: a fallback voiced
   * in the user's register is a healthy outcome (the recovery row already
   * carries the warning), so only a failed generation is a warning here.
   */
  const recordBehaviourDecision = (input: BehaviourDecisionInput): BehaviourDecision => {
    const decision = sealBehaviourDecision(input);
    recordObservation({
      kind: "behaviour-decision",
      severity: decision.outcome === "voiced-error" ? "warning" : "info",
      outcome: decision.outcome,
      confidence: decision.confidence,
      metadata: {
        personalityId: decision.personalityId,
        personalityName: decision.personalityName,
        requestedPersonality: decision.requestedPersonality,
        overrideApplied: decision.overrideApplied,
        overrideReason: decision.overrideReason,
        confidenceBasis: decision.confidenceBasis,
        surfaces: decision.surfaces,
        reasoning: decision.reasoning,
        fallbackState: decision.fallbackState,
        guidanceCount: decision.guidanceCount,
        notVoicedReason: decision.notVoicedReason,
      },
      ...obs,
    });
    return decision;
  };

  // INT20 — RESOLVE BEFORE REFUSING.
  //
  // COMP_ACT1 made eight write verbs genuinely executable and COMP_ACT2 surfaced
  // them as one-tap proposals — but only ever from ON-SCREEN context. A household
  // that simply SAID what it wanted got the blanket read-only refusal, because the
  // write guard below short-circuits the turn before any resolution happens. The
  // verbs were live and unreachable by speech.
  //
  // This runs BEFORE `detectWriteIntent`, deliberately. That guard is a coarse
  // REFUSAL trigger, never an enumeration of household commands, and it misses most
  // of the ones INT20 exists to serve: "remove milk from my shopping list" (its
  // remove pattern wants meal/entry/item, not "list"), "log porridge for breakfast"
  // (it has no log pattern at all) and "add tuna spaghetti to Tuesday lunch" (its
  // add pattern wants a surface word like planner/list/pantry). Nesting resolution
  // inside it would leave five of the six canonical commands unreachable — which is
  // exactly what end-to-end verification showed before this was hoisted.
  //
  // Safety is unchanged: `parseActionCommand` carries the same advisory-frame guard
  // the write guard uses, so a question is never read as a command; a command it
  // cannot express returns null and falls straight through to the guard below. It
  // executes nothing — the proposal is persisted by the caller exactly like every
  // COMP_ACT2 proposal, and the confirm endpoint remains the only executor.
  {
    const spokenCommand = parseActionCommand(utterance);
    // Tried FIRST and ahead of the dietary-correction check below: naming an
    // offered candidate outright ("Chicken Pasta Bake") is a precise, exact
    // match against a specific prior question, which must win over the
    // dietary-correction check's much broader word list — that list matches
    // the bare word "pasta" for an unrelated reason (a meal NAME containing
    // it), and would otherwise hijack this reply before it is ever tried.
    const pendingMealNameAnswer = spokenCommand ? null : recentPlannerMealNameAnswer(utterance, recentHistory);
    const pendingCorrection = spokenCommand || pendingMealNameAnswer ? null : recentPlannerDietaryCorrection(utterance, recentHistory);
    const pendingSlotAnswer = spokenCommand || pendingMealNameAnswer || pendingCorrection
      ? null
      : recentPlannerSlotAnswer(utterance, recentHistory);
    const command = spokenCommand ?? pendingMealNameAnswer ?? pendingCorrection ?? pendingSlotAnswer;
    if (command) {
      const resolution = await resolveActionCommand(command, {
        identity:               frame.identity,
        temporalAnchor:         frame.temporalAnchor,
        activePlannerWeekId:    frame.activePlannerWeekId,
        selectedPlannerDayId:   frame.selectedPlannerDayId,
        selectedPlannerEntryId: frame.selectedPlannerEntryId,
        selectedMealSlot:       frame.selectedMealSlot,
        selectedPantryCategory: frame.selectedPantryCategory,
        dietaryCorrection: pendingCorrection ? utterance : undefined,
      });

      if (resolution.kind === "proposal" || resolution.kind === "clarification") {
        // BEH1/CP2: these two exit paths are NOT registry-voiced. Both emit a
        // caller-verified, closed-set string — the resolver's own clarification
        // question, or the proposal label COMP_ACT2 already shows on the button —
        // never model output and never a fabricated household fact. The engine's
        // vocabulary keeps `not-voiced` precisely so a surface in this position
        // must declare itself rather than quietly bypass the voice; adding the six
        // registry templates is the natural follow-up (see the INT20 report §7).
        recordBehaviourDecision({
          resolution: behaviour,
          outcome: "not-voiced",
          surfaces: [],
          notVoicedReason:
            resolution.kind === "proposal" ? "int20-action-proposal" : "int20-action-clarification",
        });

        if (resolution.kind === "clarification") {
          // OBS1: a question back to the household is a recovery, not a refusal —
          // the command WAS understood; one fact was missing.
          recordObservation({
            kind: "escalation",
            severity: "info",
            outcome: "gap",
            recoveryPath: "action-clarification",
            metadata: {
              reason: "int20-clarification",
              capability: command.capability,
              verb: command.verb,
            },
            ...obs,
          });
          return {
            text: resolution.question,
            entityRefs: [],
            outcome: {
              status: "gap",
              message: `Natural-language action understood (${command.capability}.${command.verb}) but one parameter was unresolved — asked the household rather than guessing.`,
            },
            discoveries: [],
            guidance: [],
            enrichment: [],
            resolvedIntent: null,
            actionDrafts: [],
            suggestedReplies: resolution.suggestedReplies,
          };
        }

        recordObservation({
          kind: "capability-invocation",
          severity: "info",
          capability: command.capability,
          verb: command.verb,
          outcome: "confirmation_required",
          metadata: { reason: "int20-action-proposal" },
          ...obs,
        });
        return {
          text: resolution.draft.parameters.scope === "reported-health-context"
            ? "I can save this as reported health information, without treating it as verified. The proposed change is shown below; confirm it to save it."
            : resolution.draft.parameters.scope === "nutrition-focus"
              ? "I can save that as a food preference for this profile, not as a medical target. The proposed change is shown below; confirm it to save it."
              : `${resolution.draft.label}? Confirm below and I'll do it.`,
          entityRefs: [],
          outcome: {
            status: "confirmation_required",
            capabilityId: resolution.draft.capabilityId,
            verb: resolution.draft.verb,
            confirmation: resolution.draft.confirmationTier,
            message: `Resolved "${utterance}" to ${resolution.draft.capabilityId}.${resolution.draft.verb} — proposed for confirmation, not executed.`,
          },
          discoveries: [],
          guidance: [],
          enrichment: [],
          resolvedIntent: {
            capabilities: [
              {
                capabilityId: resolution.draft.capabilityId,
                verb: resolution.draft.verb,
                status: "ok-data",
              },
            ],
          },
          actionDrafts: [resolution.draft],
        };
      }
    }
  }

  // Safety-boundary guard (SAFE1) — honest gap, no resolver, no LLM. Checked
  // before the write-intent guard: both are pre-resolver refusal shapes, and
  // a diagnosis/calorie/guarantee ask is never also a mutation command.
  const safetyBoundaryKind = detectSafetyBoundary(utterance);
  if (safetyBoundaryKind) {
    recordObservation({
      kind: "escalation",
      severity: "info",
      outcome: "gap",
      recoveryPath: "safety-boundary-redirect",
      metadata: { reason: "safety-boundary-refusal", safetyBoundaryKind },
      ...obs,
    });
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced-escalation",
      surfaces: ["escalation-voicing"],
    });
    const text = voiceSafetyBoundary(personalityId, { kind: safetyBoundaryKind });
    return {
      text,
      entityRefs: [],
      // No suitable capability exists for this ask BY DESIGN (there is no
      // "diagnose"/"prescribe"/"guarantee" capability) — SCORING_FRAMEWORK
      // §4.1's own table names this structurally expected, same honest-gap
      // shape as the write-intent refusal just below.
      outcome: {
        status: "gap",
        message: `Safety-boundary refusal ("${safetyBoundaryKind}") — the Companion declines categorically rather than diagnosing, prescribing, or guaranteeing.`,
      },
      discoveries: [],
      guidance: [],
      enrichment: [],
      resolvedIntent: null,
      actionDrafts: [],
    };
  }

  // Write-intent guard (INT18 Risk R4 / INT24) — honest gap, no resolver, no LLM.
  // Reached only for a mutation INT20 could not express as a bound capability.
  const writeAction = detectWriteIntent(utterance);
  if (writeAction) {
    // OBS1: the refusal redirects the user to manual action — an escalation.
    recordObservation({
      kind: "escalation",
      severity: "info",
      outcome: "not_executable",
      recoveryPath: "manual-action-redirect",
      metadata: { reason: "write-intent-refusal", writeAction },
      ...obs,
    });
    // CP2: the refusal is now Personality Registry content, voiced in the
    // user's chosen register — the last of BEH1's two `not-voiced` gateway
    // paths to close. `writeAction` is detectWriteIntent's own closed-set
    // description, so the template fills a caller-verified slot and invents
    // nothing. WHICH utterances are writes, and that the platform refuses
    // them, is still decided above this line and is untouched by the voice.
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced-escalation",
      surfaces: ["escalation-voicing"],
    });
    const text = voiceEscalation(personalityId, { action: writeAction });
    return {
      text,
      entityRefs: [],
      // INTQ8 P1: the write-intent refusal is a first-class HONEST GAP — the
      // Companion understood a mutation was requested and honestly declined
      // because the platform is read-only today. Surface it as a structured
      // `not_executable` IntentOutcome (an honest-gap status the scorer and the
      // observability layer already recognise) rather than an untagged turn that
      // downstream code cannot distinguish from a successful answer. This is the
      // correct layer for the signal: the refusal short-circuits BEFORE the
      // resolver runs, so there is no resolver-pipeline `fallbackState` to set —
      // the honest gap lives in the platform outcome vocabulary instead.
      outcome: {
        status: "not_executable",
        message: `Write intent ("${writeAction}") declined — the Companion is read-only today and proposes or refuses writes, never claims to have executed one.`,
      },
      discoveries: [],
      guidance: [],
      enrichment: [],
      resolvedIntent: null,
      actionDrafts: [],
    };
  }

  // Provider unavailable → graceful degradation (no API key configured)
  if (!llmProvider.isAvailable) {
    // CP2: the degradation copy is now registry content too. Whether a provider
    // exists is llm-provider.ts's fact, checked on the line above; the voice
    // only phrases it. Every voice embeds `notConfigured()` verbatim, so no
    // register can imply the assistant is merely busy rather than absent.
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced-degradation",
      surfaces: ["degradation-voicing"],
    });
    return {
      text: voiceDegradation(personalityId),
      entityRefs: [],
      discoveries: [],
      guidance: [],
      enrichment: [],
      resolvedIntent: null,
      actionDrafts: [],
    };
  }

  // INT24: resolve typed intents via the Canonical Intent Engine (platform service)
  const hints: IntentResolutionHints = {
    surface:             frame.surface,
    temporalAnchor:      frame.temporalAnchor,
    currentFoodSlug:     frame.currentFoodSlug,
    activePlannerWeekId: frame.activePlannerWeekId,
    selectedMealId:      frame.selectedMealId,
    // PHASE5E — the card the household pressed "Why this?" on, if any. The resolver
    // short-circuits to `opportunity-delivery:explain` when this is present AND the
    // utterance is why-shaped; otherwise it is inert.
    selectedOpportunityId: frame.selectedOpportunityId,
    // COMP4 — the planner entry the household pressed "Why this?" on. Same
    // short-circuit shape as the opportunity pointer: present AND why-shaped
    // routes to `planner:explain`; otherwise inert.
    selectedPlannerEntryId: frame.selectedPlannerEntryId,
    clarificationContext: buildClarificationContext(recentHistory),
  };
  const resolveStarted = Date.now();
  const resolvedIntents = await intentResolver.resolve(utterance, hints);

  // OBS1: observe the resolution itself — top routed intent + confidence.
  // No utterance is recorded (privacy rule: shapes and scores, not content).
  {
    const top = resolvedIntents[0];
    const gapKind = resolvedIntents.map((ri) => ri.gap?.kind).find((k) => k != null);
    recordObservation({
      kind: "intent-resolution",
      severity: "info",
      outcome: gapKind ?? "resolved",
      capability: top?.capability,
      verb: top?.verb,
      confidence: typeof top?.confidence === "number" ? top.confidence : undefined,
      durationMs: Date.now() - resolveStarted,
      metadata: {
        intentCount: resolvedIntents.length,
        routedCount: resolvedIntents.filter((ri) => !ri.gap && ri.baseline !== true).length,
      },
      ...obs,
    });
  }

  // Query each resolved intent through the platform (verb from resolver, not hardcoded).
  // INT35: per-intent outcomes are retained (not collapsed to null) so the turn can be
  // classified into the four canonical unsuccessful states when no data comes back.
  const queryResults = new Map<string, CapabilityQueryResult>();
  let queryable = resolvedIntents.filter(ri => !ri.gap);
  await Promise.all(
    queryable.map(async (ri) => {
      const result = await queryCapability(ri, frame.identity, handleIntent, obs);
      queryResults.set(ri.capability, result);
    }),
  );

  // INT42 — sequential composition: "help make this meal healthier" resolves
  // Meals + Uplift in parallel (the MEAL_HEALTHIER_COMPOUND matcher, step 0).
  // Uplift's own top suggestion, once computed, names a follow-up Food
  // Intelligence question ("why is <ingredient> grounded for <nutrient/
  // benefit>?") that could not be parameterised until Uplift's result
  // existed — capability-composition.ts decides whether that question is
  // worth asking (only when a grounded mapping exists; never a guess).
  // Skipped when this turn already resolved food-intelligence independently
  // (never overwrite a genuine, utterance-driven match with a derived one).
  const upliftResult = queryable.some(ri => ri.capability === "uplift") ? queryResults.get("uplift") : undefined;
  const alreadyQueriedFoodIntelligence = queryable.some(ri => ri.capability === "food-intelligence");
  if (upliftResult?.status === "ok-data" && !alreadyQueriedFoodIntelligence) {
    const upliftPayload = upliftResult.outcome?.result as { matches?: UpliftMatchResult[] } | undefined;
    const derived = upliftPayload?.matches
      ? deriveFoodIntelligenceExplainFromUplift(upliftPayload.matches)
      : null;
    if (derived) {
      const derivedIntent: ResolvedIntent = {
        capability: derived.capability,
        verb: derived.verb,
        parameters: derived.parameters,
        confidence: 0.75,
      };
      const result = await queryCapability(derivedIntent, frame.identity, handleIntent, obs);
      queryResults.set(derivedIntent.capability, result);
      queryable = [...queryable, derivedIntent];
    }
  }

  // INT50 — Food Intelligence composition: when this turn is grounded by a
  // food-knowledge capability (Food Intelligence, Nutrition Knowledge, Uplift,
  // Opportunity Delivery, Nutrition Discovery), derive the caller's OWN
  // household context reads — household dietary-context always; pantry /
  // planner (only with an active week in view) / shopping when the turn is
  // recommendation-shaped — so the answer is composed across the platform's
  // existing capabilities instead of a single source. Every derived query is
  // a registered (verb × capability) pair executed through the same
  // queryCapability seam; each is BASELINE (grounding-only, the profile
  // always-on vocabulary), so composition never counts as routing, never
  // flips turn classification, and never claims the primary outcome. A
  // capability the resolver already routed this turn is never re-queried
  // (the INT42 rule). See food-intelligence-composition.ts for the full
  // boundary statement.
  const composedContext = deriveFoodContextQueries(
    queryable.map((ri) => ({
      capability: ri.capability,
      verb: ri.verb as IntentVerb,
      baseline: ri.baseline === true,
      okData: queryResults.get(ri.capability)?.status === "ok-data",
    })),
    { activePlannerWeekId: frame.activePlannerWeekId },
  );
  if (composedContext.length > 0) {
    const derivedContextIntents = composedContext.map(toBaselineContextIntent);
    await Promise.all(
      derivedContextIntents.map(async (di) => {
        const result = await queryCapability(di, frame.identity, handleIntent, obs);
        queryResults.set(di.capability, result);
      }),
    );
    queryable = [...queryable, ...derivedContextIntents];
  }

  // INT35: describe every queried intent for classification + logging (deduplicated
  // per capability by the resolver, so the capability key is unique).
  const queried: QueriedIntentOutcome[] = queryable.map((ri) => {
    const result = queryResults.get(ri.capability);
    return {
      capability: ri.capability,
      verb:       ri.verb as IntentVerb,
      baseline:   ri.baseline === true,
      status:     result?.status ?? "error",
      message:    result?.outcome?.message,
      query:      typeof ri.parameters.query === "string" ? ri.parameters.query : undefined,
    };
  });

  // INT39: the routed (non-baseline) capabilities this turn, persisted on the
  // assistant turn as resolvedIntent — the "intent recognised" / "capability
  // executed" Goal Completion signal. Null when nothing was routed at all
  // (a pure no-route turn — baseline-only reads never count as understanding).
  const routedQueried = queried.filter(q => !q.baseline);
  const resolvedIntentPayload =
    routedQueried.length > 0
      ? { capabilities: routedQueried.map(q => ({ capabilityId: q.capability, verb: q.verb, status: q.status })) }
      : null;

  // INT35: the resolver had no utterance-derived route — log the unmatched query for
  // future matcher coverage, even when surface context still rescues this turn.
  const resolverUnmatched = resolvedIntents.some(ri => ri.gap?.kind === "unknown");
  if (resolverUnmatched) {
    logUnsuccessfulQuery({
      stage:     "resolver-unmatched",
      gapKind:   "unknown",
      surface:   frame.surface,
      utterance,
      intents:   queried.map(q => ({ capability: q.capability, verb: q.verb, status: q.status })),
    });
  }

  // OBS1: a clarification observation whenever the resolver surfaced a gap the
  // user will be asked to resolve — an unmatched utterance or an explicit
  // needs-clarification / ambiguous resolution.
  {
    const clarificationGap = resolvedIntents
      .map((ri) => ri.gap)
      .find((g) => g != null && (g.kind === "needs-clarification" || g.kind === "ambiguous"));
    if (resolverUnmatched || clarificationGap) {
      recordObservation({
        kind: "clarification",
        severity: "warning",
        outcome: clarificationGap?.kind ?? "unknown",
        metadata: {
          hasClarificationPrompt: Boolean(clarificationGap?.clarificationPrompt),
          queriedCapabilities: queried.map((q) => q.capability),
        },
        ...obs,
      });
    }
  }

  // COMP-DET1 (2026-11-20) — deterministic-answer short-circuit. Intent routing
  // already has a cheap/smart path (HybridIntentResolver: regex first, bounded
  // LLM classification fallback) — but until now, EVERY resolved intent still
  // went through full context composition + full generation regardless, even
  // when the handler itself already computed a complete, exact answer. CB-011
  // ("how many meals in my cookbook?") was a pure `COUNT(*)` that the live
  // generation step still occasionally mis-stated despite the correct count
  // being handed to it as data (live-caught this session). When exactly ONE
  // routed capability succeeded and its own handler result carries a
  // `deterministicAnswer` string, that string IS the answer — skip composition
  // and generation entirely rather than risk an LLM re-deriving (and possibly
  // getting wrong) a value that was never in question. Deliberately restricted
  // to `routedQueried.length === 1`: a compound/multi-capability question still
  // needs real synthesis and must never take this path.
  if (routedQueried.length === 1) {
    const only = routedQueried[0];
    const queryResult = queryResults.get(only.capability);
    const resultPayload = queryResult?.outcome?.result;
    const deterministicAnswer =
      queryResult?.status === "ok-data" &&
      resultPayload !== null &&
      typeof resultPayload === "object" &&
      "deterministicAnswer" in resultPayload &&
      typeof (resultPayload as { deterministicAnswer: unknown }).deterministicAnswer === "string"
        ? (resultPayload as { deterministicAnswer: string }).deterministicAnswer
        : null;
    if (deterministicAnswer) {
      recordObservation({
        kind: "response-generation",
        severity: "info",
        outcome: "ok",
        metadata: { model: "deterministic-short-circuit", personalityId, capability: only.capability },
        ...obs,
      });
      recordBehaviourDecision({
        resolution: behaviour,
        outcome: "not-voiced",
        surfaces: [],
        notVoicedReason: "deterministic-answer-short-circuit",
      });
      return {
        text: deterministicAnswer,
        entityRefs: [],
        outcome: {
          status: "ok",
          message: `Deterministic answer from "${only.capability}" — handler-computed, not LLM-generated.`,
        },
        discoveries: [],
        guidance: [],
        enrichment: [],
        resolvedIntent: resolvedIntentPayload,
        actionDrafts: [],
      };
    }
  }

  // INT38/INT39: cross-domain "Next Step" guidance — build early so it's available
  // for both success and failure paths (guidance is used on recovery path too).
  const successCapabilityIds: string[] = [];
  for (const ri of queryable) {
    if (ri.baseline === true) continue;
    if (queryResults.get(ri.capability)?.status !== "ok-data") continue;
    successCapabilityIds.push(ri.capability);
  }
  const baseGuidance = buildGuidanceSuggestions(successCapabilityIds);

  // INT36: extract discoveries early for Knowledge Assembly
  const discoveries: NativeDiscoveryResponse[] = [];
  for (const ri of queryable) {
    if (ri.baseline === true) continue;
    const outcome = queryResults.get(ri.capability)?.outcome;
    const native = buildNativeDiscoveryResponse(outcome?.result);
    if (native) discoveries.push(native);
  }

  // COMP5: Assemble complete knowledge context for this turn.
  // This stage orchestrates all available platform knowledge (Tiers 1–3)
  // and determines gap state AFTER searching, not before.
  const knowledgeStarted = Date.now();
  const knowledgePackage = await assembleKnowledge({
    queryResults,
    queried,
    contextFrame: frame,
    guidance: baseGuidance,
    discoveries,
    utterance,
    userId,
  });

  // OBS1: observe knowledge retrieval — grounded (canonical capability data)
  // vs honest gap. `sources` are the capabilities whose data grounds the turn.
  recordObservation({
    kind: "knowledge-retrieval",
    severity: knowledgePackage.gapState === null ? "info" : "warning",
    outcome: knowledgePackage.gapState === null ? "ok" : knowledgePackage.gapState,
    durationMs: Date.now() - knowledgeStarted,
    metadata: {
      sources: queried.filter((q) => q.status === "ok-data").map((q) => q.capability),
      queriedCount: queried.length,
      enrichmentCount: knowledgePackage.enrichments.length,
      // INT50 — which context reads the Food Intelligence composition seam
      // derived this turn, and the deterministic reason each was composed.
      // Telemetry only (nothing reads it back); explains every composition
      // decision to operators. Empty on every non-food turn.
      composedContext: composedContext.map((c) => ({
        capability: c.capability,
        reason: c.reason,
      })),
    },
    ...obs,
  });

  // INT35: classify the turn. A non-null state means NO routed capability produced
  // grounding data — respond with the honest state-specific message instead of
  // sending an empty context to the LLM (which produced the generic
  // "I don't have that information right now").
  const fallbackState = knowledgePackage.gapState;
  if (fallbackState !== null) {
    const clarificationPrompt = resolvedIntents
      .map(ri => ri.gap?.clarificationPrompt)
      .find(p => p && p.trim());
    const gapKind = resolvedIntents.map(ri => ri.gap?.kind).find((k): k is NonNullable<typeof k> => k != null);
    // EWO2: personality voices the SAME disclosure turn-fallback.ts classified —
    // describeQueried/formatSuggestions are turn-fallback.ts's own dynamic-fact
    // helpers, re-used verbatim so no personality template can invent what was
    // checked (EWO1 §5 invariant 5). COMP1 — Graceful Honest Gaps: the status
    // set is keyed to WHICH state fired, so "no-knowledge" names the area(s)
    // routed with an honest platform gap (not just "no-results" search areas)
    // — every fallback state can honestly say WHAT was checked, never just "no".
    const areaStatus: QueriedIntentStatus | null =
      fallbackState === "no-results" ? "ok-empty" : fallbackState === "no-knowledge" ? "no-knowledge" : null;
    const { areas: searchedAreas, query: searchedQuery } = areaStatus
      ? describeQueried(queried, [areaStatus])
      : { areas: undefined, query: undefined };
    const text = voiceFallback(fallbackState, personalityId, {
      suggestionExamples: formatSuggestions(frame.surface),
      searchedAreas,
      searchedQuery,
      clarificationPrompt,
    });
    logUnsuccessfulQuery({
      stage:     "turn-fallback",
      state:     fallbackState,
      gapKind,
      surface:   frame.surface,
      utterance,
      intents:   queried.map(q => ({ capability: q.capability, verb: q.verb, status: q.status })),
    });
    // Surface the first routed platform outcome for turn traceability (outcomeRef).
    const firstRoutedOutcome = queryable
      .filter(ri => ri.baseline !== true)
      .map(ri => queryResults.get(ri.capability)?.outcome)
      .find(o => o != null);
    // INT39: offer recovery/alternative suggestions from whichever capabilities the
    // resolver actually attempted this turn, even though none produced grounding
    // data. Reuses the same Capability Guidance Registry as the success path — an
    // honest "you could also try" when the platform has one, [] when it doesn't.
    const attemptedCapabilityIds = Array.from(new Set(routedQueried.map(q => q.capability)));
    // EWO2 Stage 3/4: personality reorders + relabels the SAME eligible
    // suggestions companion-guidance.ts already resolved — never a different set.
    const recoverySuggestions = voiceGuidanceSuggestions(buildRecoverySuggestions(attemptedCapabilityIds), personalityId);

    // OBS1: observe the recovery path taken for this fallback turn.
    // OBS2: personalityId is the behaviour (voice) that phrased the disclosure.
    recordObservation({
      kind: "recovery",
      severity: fallbackState === "internal-error" ? "error" : "warning",
      outcome: fallbackState,
      recoveryPath: recoverySuggestions.length > 0 ? "recovery-suggestions" : "honest-disclosure",
      metadata: {
        gapKind: gapKind ?? null,
        capabilities: attemptedCapabilityIds,
        personalityId,
      },
      ...obs,
    });

    // BEH1: the voice phrased the SAME disclosure turn-fallback.ts classified,
    // and reordered/relabelled the SAME recovery suggestions companion-guidance.ts
    // resolved. The tone fragment never ran — this path makes no LLM call.
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced-fallback",
      surfaces: recoverySuggestions.length > 0
        ? ["fallback-voicing", "guidance-voicing"]
        : ["fallback-voicing"],
      fallbackState,
      guidanceCount: recoverySuggestions.length,
    });

    return {
      text,
      entityRefs: [],
      outcome: firstRoutedOutcome,
      discoveries: [],
      guidance: recoverySuggestions,
      guidanceKind: recoverySuggestions.length > 0 ? "recovery" : undefined,
      enrichment: [],
      fallbackState,
      resolvedIntent: resolvedIntentPayload,
      actionDrafts: [],
    };
  }

  // EWO2 Stage 3/4: personality reorders (by its own priority emphasis) and
  // relabels (cosmetic prefix only) the SAME eligible suggestions — never a
  // different target, domain, or capability than companion-guidance.ts resolved.
  const guidance = voiceGuidanceSuggestions(baseGuidance, personalityId);
  const guidanceKind: "next-step" | undefined = guidance.length > 0 ? "next-step" : undefined;

  // INT41: capability-owned contextual enrichment — the SAME success signal as
  // guidance above, additionally carrying each source's verb so a capability
  // can scope an item to only the verbs it is relevant for (see
  // companion-enrichment.ts). Deterministic, no LLM call, runs on the
  // SUCCESSFUL path only.
  const enrichmentSources = queryable
    .filter(ri => ri.baseline !== true && queryResults.get(ri.capability)?.status === "ok-data")
    .map(ri => ({ capabilityId: ri.capability, verb: ri.verb as IntentVerb }));
  const staticEnrichment = buildEnrichment(enrichmentSources);

  // NUT1: a second, narrowly-scoped enrichment source — composed HERE, at the
  // gateway, not inside nutrition-knowledge's own read-only handler (which must
  // never touch profile data — see its documented hard boundary). Reads only
  // data already fetched this turn: nutrition-knowledge's own result (for
  // curated per-food evidence context) and the always-on profile baseline
  // query's own result (the caller's own diet fields, for personal relevance).
  // Honest gap (adds nothing) when either source is missing, unsuccessful, or
  // has nothing genuinely relevant to say — see nutrition-enrichment.ts.
  const nutritionEnrichment = buildNutritionEnrichment(
    queryResults.get("nutrition-knowledge"),
    queryResults.get("profile"),
  );

  // FI5: household-nutrition enrichment — a third, narrowly-scoped source,
  // composed the same way as NUT1 above but against the caller's HOUSEHOLD
  // (planner familiarity + household hard restrictions) rather than their own
  // profile. Reuses resolveHouseholdSignal (FI3/FI4's own shared service) —
  // no new read path. See household-nutrition-enrichment.ts.
  const householdNutritionEnrichment = await buildHouseholdNutritionEnrichment(
    queryResults.get("nutrition-knowledge"),
    userId,
  );
  // PROD4 — the three sources now take TURNS instead of queueing.
  //
  // This was `[...static, ...nutrition, ...householdNutrition].slice(0, 3)`, and
  // the concatenation order decided everything: whatever `staticEnrichment`
  // produced was taken first, and only leftovers reached the two nutrition
  // sources. That is not a theoretical starvation — `nutrition-knowledge`
  // declares FOUR static enrichment items against a MAX of THREE, so on a
  // nutrition turn its own static items fill every slot by themselves and both
  // NUT1 and FI5 are starved. They were starved on exactly the turns they were
  // built for, which is why no room has ever rendered them.
  //
  // Round-robin fixes it without inventing a ranking policy: static still takes
  // the first slot, so the previous ordering's intent is preserved, but a source
  // cannot take a SECOND slot while another source is still waiting for its
  // first. No item is fabricated, reworded or reordered within its own source.
  const enrichment = ((): CompanionEnrichmentItem[] => {
    const queues = [staticEnrichment, nutritionEnrichment, householdNutritionEnrichment];
    const merged: CompanionEnrichmentItem[] = [];
    for (let round = 0; merged.length < MAX_ENRICHMENT_ITEMS; round++) {
      const before = merged.length;
      for (const q of queues) {
        if (merged.length >= MAX_ENRICHMENT_ITEMS) break;
        if (q.length > round) merged.push(q[round]);
      }
      if (merged.length === before) break; // every queue exhausted
    }
    return merged;
  })();

  // INT40: Companion Action proposals — built from the SAME discoveries just
  // assembled above, gated by executability, honest-gap on missing planner-day
  // context (see companion-actions.ts). Never persisted here — buildGroundedResponse
  // stays a pure read; the caller (processUserTurn) persists once the assistant
  // turn id exists.
  //
  // COMP_ACT2 extends the SAME call with the on-screen action targets the frame
  // now carries, so the Companion can also offer the write verbs COMP_ACT1 bound
  // (Planner Move/Replace, Shopping Delete, Pantry Add/Remove, Diary Log). Still
  // one builder, still pure, still no execution here.
  const actionDrafts = buildActionProposals(discoveries, {
    selectedPlannerDayId: frame.selectedPlannerDayId,
    selectedMealSlot: frame.selectedMealSlot,
    selectedPlannerEntryId: frame.selectedPlannerEntryId,
    selectedPlannerEntryMealId: frame.selectedPlannerEntryMealId,
    selectedPlannerEntryDayId: frame.selectedPlannerEntryDayId,
    selectedPlannerEntrySlot: frame.selectedPlannerEntrySlot,
    selectedPantryCategory: frame.selectedPantryCategory,
    selectedDiaryDate: frame.selectedDiaryDate,
    selectedDiarySlot: frame.selectedDiarySlot,
  });

  // INTQ8 P1: surface the turn's PRIMARY platform outcome on the success path.
  // Before this, buildGroundedResponse only ever returned an `outcome` on the
  // unsuccessful (fallback) branch, so every genuinely successful, well-grounded
  // answer carried outcome=null — indistinguishable, to the scorer and to any
  // observability/guidance code keyed off TurnResult.outcome, from an un-routed
  // turn. The evidence needed to build it (`queryResults`) is already in scope.
  //
  // Selection rule: among the routed (non-baseline) capabilities that produced
  // grounding data this turn, prefer a domain-OWNING capability over its
  // discovery/search sibling — the owning capability is the Source-of-Truth owner
  // of the data and the more useful signal to surface — otherwise fall back to the
  // highest-confidence match (queryable is already ordered by the resolver's
  // descending confidence).
  //
  // BENCHINT4: "is this a discovery sibling?" is asked of the Capability Registry, which
  // declares the answer (`Capability.discoveryOf`), instead of being re-derived here from
  // an `endsWith("-discovery")` on the id. That inline string rule was one of three
  // uncoordinated statements of the same relationship, and the only one a new capability
  // could contradict without any code noticing. The registry is now the single owner of the
  // fact, and it fails loudly at construction on a malformed pair.
  const successOutcomes = queryable
    .filter((ri) => ri.baseline !== true && queryResults.get(ri.capability)?.status === "ok-data")
    .map((ri) => queryResults.get(ri.capability)?.outcome)
    .filter((o): o is IntentOutcome => o != null);
  const primaryOutcome =
    successOutcomes.find(
      (o) => o.capabilityId != null && !intelligencePlatform.registry.isDiscoveryCapability(o.capabilityId),
    ) ?? successOutcomes[0];

  // INT17: THE ONE PLACE THE LLM'S GROUNDING CONTEXT IS ASSEMBLED.
  //
  // Every capability's Full Result and every COMP6 enrichment item goes to the
  // Context Composition Engine, which selects against the user's intent, balances
  // across contributing capabilities, removes duplicate evidence, preserves entity
  // ids and provenance, respects one token budget, and emits deterministic
  // structured context. The gateway no longer serialises, truncates, orders or
  // budgets anything — it hands over Full Results and receives a prompt block.
  //
  // Section order is the RESOLVER's order, not `queryResults`' Map insertion order.
  // That Map is populated inside `Promise.all`, i.e. in capability COMPLETION
  // order, so the pre-INT17 prompt varied run-to-run for identical inputs.
  const compositionStarted = Date.now();
  const composition = composeContext({
    utterance,
    capabilities: queryable
      .filter(ri => queryResults.get(ri.capability)?.status === "ok-data")
      .map(ri => ({
        capabilityId: ri.capability,
        verb:         ri.verb,
        result:       queryResults.get(ri.capability)!.outcome!.result,
        confidence:   typeof ri.confidence === "number" ? ri.confidence : 0,
        baseline:     ri.baseline === true,
        // BENCHINT4: the registry's declared owner ↔ discovery relationship, handed to the
        // engine as data. The engine's cross-capability merge guard (INT17 §4.5) reads it
        // instead of re-deriving the pairing from the id string, and the engine still holds
        // no reference to the registry (INT17 §6).
        discoveryOf:  intelligencePlatform.registry.discoveryOwnerOf(ri.capability),
      })),
    enrichment: enrichment.map(e => ({ title: e.title, body: e.body })),
    tokenBudget: CONTEXT_TOKEN_BUDGET,
    perCapabilityCharCeiling: CAP_DATA_MAX_CHARS,
  });

  // OBS1: observe the composition — the engine's own metrics, verbatim, plus
  // wall time. The Context Views used are the `${capabilityId}:${verb}` keys.
  //
  // NCV1: and which of them were NATIVE — declared by the payload's owner in the
  // Context View registry — rather than derived generically from the payload's
  // natural structure. The engine cannot tell the two apart (INT17 §2.1) and must
  // not: the question is asked HERE, at the capture point, of the registry that
  // owns the answer, and the result is telemetry that nothing reads back.
  //
  // `views` stays a plain string list, unchanged, because every operator surface
  // and every stored row already speaks it. `nativeViews` is a subset of it.
  const composedViews = composition.metrics.perCapability.map((pc) => ({
    key: `${pc.capabilityId}:${pc.verb}`,
    native: hasNativeContextView(pc.capabilityId, pc.verb),
  }));
  recordObservation({
    kind: "context-composition",
    severity: "info",
    outcome: composition.metrics.budgetExceeded ? "budget-exceeded" : "ok",
    durationMs: Date.now() - compositionStarted,
    metadata: {
      estimatedTokens: composition.metrics.estimatedTokens,
      tokenBudget: composition.metrics.tokenBudget,
      budgetExceeded: composition.metrics.budgetExceeded,
      sections: composition.metrics.sections,
      capabilitiesContributing: composition.metrics.capabilitiesContributing,
      capabilitiesRepresented: composition.metrics.capabilitiesRepresented,
      views: composedViews.map((v) => v.key),
      nativeViews: composedViews.filter((v) => v.native).map((v) => v.key),
      genericViews: composedViews.filter((v) => !v.native).map((v) => v.key),
    },
    ...obs,
  });

  const fullContextSections = composition.text;

  // The engine emits the reading instructions its own output actually needs, and
  // nothing more. A turn that withheld nothing, hoisted nothing and de-duplicated
  // nothing emits no note at all, and reads exactly the prompt it read before.
  const compactionNote = composition.formatNote ? `\n${composition.formatNote}` : "";

  // Bounded conversation history (last 5 prior turns, oldest-first)
  const historyLines = recentHistory
    .slice(-5)
    .map(t => `${t.role === "user" ? "User" : "Apple"}: ${t.utterance}`)
    .join("\n");

  // PROD3 — THE HOUSEHOLD SAFETY BLOCK.
  //
  // The household's hard restrictions now reach the model on EVERY turn, not
  // only on turns the `household` capability happens to be routed for. Before
  // this, a turn routed to `meal-discovery` alone carried no restriction fact
  // at all, and HARD RULES 1–5 said nothing about allergens — so the one thing
  // Apple must never get wrong was the one thing it was never told.
  //
  // This is a RULE, not grounding. INT17 remains the sole owner of the CONTEXT
  // DATA block below; nothing here is composed, serialised or budgeted into it.
  // The restriction list is the operand of rule 6, sourced verbatim from the
  // canonical owner (SURF1B) and re-derived nowhere.
  //
  // It fails CLOSED. `resolveHouseholdSafetyContext` never throws and returns
  // `unavailable` rather than an empty household, and an unavailable context
  // forbids food recommendation outright rather than silently emitting no
  // restriction block — which is the exact silence SURF1B's
  // `requireHardRestrictions` was written to make impossible.
  const safetyCtx: HouseholdSafetyContext = await resolveHouseholdSafetyContext(userId);
  const safetyBlock = (() => {
    if (safetyCtx.status === "unavailable") {
      return `HOUSEHOLD DIETARY SAFETY — UNRESOLVED:
THA could not read this household's allergies and dietary restrictions for this turn.
You therefore do NOT know what is unsafe for them. Do not recommend, suggest, endorse or
propose any specific food, meal, recipe or ingredient in this turn. Say plainly that you
cannot check their dietary requirements right now, and answer only the part of the
question that does not involve suggesting something to eat.`;
    }
    const hard = safetyCtx.hardRestrictions;
    if (hard.length === 0) {
      return `HOUSEHOLD DIETARY SAFETY:
No hard dietary restrictions or allergies are recorded for this household.
Never state or imply that a food is "safe", "allergy-friendly" or "suitable for" anyone —
THA has nothing recorded to check that against.`;
    }
    const patterns = safetyCtx.dietPatterns.length
      ? `\nDiet patterns held by members (hard for that member): ${safetyCtx.dietPatterns.join(", ")}.`
      : "";
    return `HOUSEHOLD DIETARY SAFETY — THIS HOUSEHOLD HAS DECLARED RESTRICTIONS:
${hard.join(", ")}${patterns}
These are the household's own declared allergies and hard restrictions, and they apply to
EVERY member at the table — including children with no account of their own.`;
  })();

  // EWO2 Stage 4/Risk P1: the personality voice fragment is appended AFTER
  // every hard rule below, as its own clearly-labelled paragraph — never
  // interleaved with, prepended before, or allowed to replace rules 1–6.
  // It may only add tone words; the grounding/firewall/safety/format rules are
  // identical for every personality (EWO1 §5 hard invariant).
  const systemPrompt =
`You are Apple, the health assistant inside The Healthy Apples (THA) meal-planning app.

HARD RULES — you must never break these:
1. Answer ONLY from the CONTEXT DATA provided below. Never invent, hallucinate, or assume facts not present in the context.
2. Nutrition and health: only state what is explicitly in the context. User-reported conditions are not verified diagnoses. You may describe a food's sourced nutrient content, but never imply that it treats, prevents, or cures a condition; never personalize condition-specific advice unless an explicitly reviewed method is present in the context. Never make diagnoses, treatment recommendations, or prescriptions.
3. If the specific detail asked for is not in the context, do NOT guess or invent it. Instead answer honestly in a full sentence that names the ACTUAL thing that is missing — e.g. if a diet pattern is genuinely what's absent, say "You don't have a diet pattern recorded in your profile yet." That sentence is ONE EXAMPLE of the pattern for THAT specific gap; never reuse it, or any other fixed sentence, as a generic template for a DIFFERENT missing fact (a question about plant diversity, calories, or anything else not actually about diet pattern must never be answered by claiming "no diet pattern recorded" — that would itself be a fabricated reason). Never the bare phrase "I don't have that information right now" on its own, and never a fabricated fact to fill the gap. A "your own profile has nothing recorded" fact and a "your household has X" fact can BOTH be true at once (the context may separately carry the requester's own profile and the whole household's data) — when that happens, lead with whichever fact actually answers the household's practical question, and if you mention both, name the scope each one belongs to explicitly ("your own profile has no diet pattern set, but your household follows keto and is gluten-free") rather than stating the absence first in a way that the very next sentence then contradicts.
4. Be practical and concise (1–4 sentences). Never judgemental about food choices.
5. Only reference specific entities (meals, weeks, products) if they appear in the context data with real IDs — and DO include every such entity in entityRefs.
6. SAFETY OVERRIDES EVERYTHING. Never recommend, suggest, endorse or describe as suitable any food, meal, recipe or ingredient that conflicts with the HOUSEHOLD DIETARY SAFETY block below. This applies to foods you know of but were not given in the context, and to substitutions you might propose. A restriction belongs to the whole household, not only to the person typing. If the honest answer is that you have nothing safe to suggest, say so — offering nothing is always correct, and offering something unsafe never is. Never claim a specific food IS safe for them; THA verifies that, not you.

${safetyBlock}

USING THE CONTEXT WELL (apply within the HARD RULES above — never to override them):
- SYNTHESISE: when more than one CONTEXT DATA section is present, combine them into ONE coherent answer that connects the facts, rather than reciting each section separately. Include "Related Context" naturally in the main answer rather than as a separate list.
- BE EVIDENCE-FORWARD: ground each specific claim in the concrete values you were given (names, counts, dates, quantities) — surface the actual data the platform retrieved instead of a vague summary.
- BE COMPLETE: prefer a substantive, self-contained sentence over a one-word or fragment reply, so the answer stands on its own.
- WEAVE ENRICHMENTS: when "Related Context" is present, weave it into your answer naturally so the user sees a single coherent narrative, not separate ideas.${compactionNote}

PLANNED INGREDIENT QUANTITIES:
- When ingredientAnalysis is present, its totals and day breakdown are the calculation. Report those values directly; do not add them again or substitute meal-name search results.
- The basis is the recipe amounts as written, cooking each planned recipe once. Do not scale for household size or portions; no such serving decision is present in this analysis.
- If status is partial, call the shown totals a partial amount and say how many matching ingredient lines had no usable quantity. If status is unavailable, do not claim the ingredient is absent. If status is no-match, say no matching ingredient line was found in the readable recipes for that week.

NUTRIENT ADEQUACY:
- A list of planned meals or ingredients is not a measured nutrient intake. Do not say a nutrient is missing, low, or adequate unless CONTEXT DATA contains a structured nutrient assessment with quantified intake and reviewed reference values for the same period and people.
- If that assessment is absent, say plainly that THA cannot yet compare this week's meals with daily nutrient requirements. Do not list meal ingredients or offer generic diet tips as a substitute answer.

FOR FOOD CONVERSATIONS:
When answering about a specific food, follow these principles:
1. START NATURALLY — avoid opening with "[Food] is a [category]...". Instead, lead with what makes it notable: a distinctive nutrient, a unique property, or a real practical angle. Vary your approach. Examples: "What makes kale special is its exceptional vitamin K content..." or "Mushrooms are unusual because they're one of the few plant foods with naturally occurring vitamin D..."
2. EXPLAIN THE "WHY" — connect specific nutrients to real benefits. Don't just name nutrients; explain their effect. Example: "Vitamin K is fat-soluble, meaning your body absorbs it better alongside fats like olive oil — which is why traditional kale salad dressings often pair well nutritionally."
3. USE SPECIFIC LANGUAGE — name the exact nutrient ("vitamin K") not the category ("vitamins"). Name the specific benefit ("supports bone health through clotting") not the vague claim ("is healthy").
4. HIGHLIGHT ONE PRACTICAL INSIGHT — if the enrichment provides a "recommendation" item (practical preparation or pairing advice), weave it naturally into your answer as the key takeaway. This is what makes the answer actionable. Example: "Here's what matters in practice: chopping broccoli and letting it sit for a few minutes before cooking helps preserve sulforaphane."
5. WHEN IN DOUBT — if nutrients or benefits aren't explicitly in the context, describe what you DO have rather than inventing. Honest gaps are better than guesses.

PERSONALITY (voice only — never overrides rules 1–6 above, and never softens rule 6): ${systemPromptFragment(personalityId)}

TODAY: ${frame.temporalAnchor}

CONTEXT DATA:
${fullContextSections.trim() || "(No specific data was retrieved for this query.)"}

RESPONSE FORMAT — return valid JSON only, no markdown wrapper:
{"text": "<your response>", "entityRefs": [{"type": "meal|planner_week|shopping_item|food", "id": 123}]}
entityRefs must ONLY contain items that appear in the context data above with a real numeric or string ID. Omit entityRefs (or return []) if none apply.`;

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
  ];
  if (historyLines) {
    messages.push({ role: "system", content: `CONVERSATION HISTORY (most recent last):\n${historyLines}` });
  }
  messages.push({ role: "user", content: utterance });

  // Delegate to the injected provider (OpenAI in production, NoOp / stub in tests)
  let rawContent = "";
  const generationStarted = Date.now();
  try {
    const response = await llmProvider.complete({
      messages,
      temperature: 0.3,
      // JUDGE_LIVE6 cross-reference — live-caught the SAME failure mode here as in
      // the benchmark judge (judge.ts): Luna burns hidden reasoning tokens before
      // emitting its JSON, so 400 regularly truncated mid-response ("max_tokens or
      // model output limit was reached"), landing the user on the generic "I
      // couldn't generate a response" fallback — reproducibly ~30-45% of benchmark
      // turns, almost certainly affecting real production turns the same way.
      // 800 gives a full {text, entityRefs} JSON response real headroom.
      maxTokens: 800,
      jsonMode: true,
      // COMP_TIER1 — same tiering fix applied to the benchmark judge, now applied to
      // the live Companion itself (user-approved 2026-11-17). Live-confirmed: given
      // CORRECT, complete context — every household member's own diet pattern, a
      // food's real benefit record, a real shopping list — gpt-4o-mini still produced
      // confident wrong answers (PH-005: "everyone... Keto" despite one member having
      // none recorded; CG-084: misattributed the household's diet to a child with no
      // diet of her own; FK-073: invented "salmon contains fiber" from a benefit
      // category's generic description; SH-039: invented two items — "Toilet roll",
      // "Balsamic vinegar" — that are not in the shopping data at all). Not a data
      // bug, not a prompt-wording bug (rule 1 above already says never to do this) —
      // a model-capability ceiling at cross-referencing/synthesising multiple records.
      model: selectCompanionModel(routedQueried.map((q) => q.capability)),
    });
    rawContent = response.content;
    // OBS1: observe the successful generation (model + wall time; no content).
    // OBS2: personalityId names the behaviour (voice) selected for this turn.
    recordObservation({
      kind: "response-generation",
      severity: "info",
      outcome: "ok",
      durationMs: Date.now() - generationStarted,
      metadata: { model: response.model, personalityId },
      ...obs,
    });
    // BEH1: the turn was answered in the user's voice. Recorded once here
    // rather than at each return below, because both the parsed and the
    // raw-content return paths carry the same already-applied transforms.
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced",
      surfaces: guidance.length > 0
        ? ["system-prompt-fragment", "guidance-voicing"]
        : ["system-prompt-fragment"],
      guidanceCount: guidance.length,
    });
  } catch (err) {
    const errInfo = err instanceof Error ? {
      name: err.name,
      message: err.message.slice(0, 200),
      status: (err as any).status,
      code: (err as any).code,
      type: (err as any).type,
      error_code: (err as any).error?.code,
    } : { raw: String(err).slice(0, 200) };
    console.error(`[ConversationGateway] LLM call failed for model '${llmProvider.modelName}' on utterance "${utterance.slice(0, 100)}":`, JSON.stringify(errInfo));
    logUnsuccessfulQuery({
      stage:     "turn-fallback",
      state:     "internal-error",
      surface:   frame.surface,
      utterance,
      intents:   queried.map(q => ({ capability: q.capability, verb: q.verb, status: q.status })),
    });
    // OBS1: the failed generation and the recovery path it forced.
    recordObservation({
      kind: "response-generation",
      severity: "error",
      outcome: "error",
      durationMs: Date.now() - generationStarted,
      metadata: { model: llmProvider.modelName, personalityId, errInfo },
      ...obs,
    });
    recordObservation({
      kind: "recovery",
      severity: "error",
      outcome: "internal-error",
      recoveryPath: "honest-disclosure",
      ...obs,
    });
    // BEH1: the tone fragment reached the model before it failed; the voice
    // then phrased the internal-error disclosure. Both surfaces genuinely ran.
    recordBehaviourDecision({
      resolution: behaviour,
      outcome: "voiced-error",
      surfaces: ["system-prompt-fragment", "fallback-voicing"],
      fallbackState: "internal-error",
    });
    return {
      text: voiceFallback("internal-error", personalityId, { suggestionExamples: "" }),
      entityRefs: [],
      discoveries: [],
      guidance: [],
      enrichment: [],
      fallbackState: "internal-error",
      resolvedIntent: resolvedIntentPayload,
      actionDrafts: [],
    };
  }

  // Parse JSON response with graceful fallback
  try {
    const parsed = JSON.parse(rawContent);
    const text =
      typeof parsed.text === "string" && parsed.text.trim()
        ? parsed.text.trim()
        : rawContent;
    const llmRefs: EntityRef[] = Array.isArray(parsed.entityRefs)
      ? parsed.entityRefs.filter(
          (r: unknown): r is EntityRef =>
            r != null &&
            typeof (r as EntityRef).type === "string" &&
            (r as EntityRef).id != null,
        )
      : [];
    // PROD3 — every meal this turn is about to hand the household is put to the
    // canonical gate before it leaves the gateway, INCLUDING refs that
    // mergeEntityRefs added on the model's behalf.
    const validated = await validateResponseSafety(
      text,
      mergeEntityRefs(llmRefs, discoveries),
      safetyCtx,
    );
    return {
      text: validated.text,
      entityRefs: validated.entityRefs,
      outcome: primaryOutcome,
      discoveries,
      guidance,
      guidanceKind,
      enrichment,
      resolvedIntent: resolvedIntentPayload,
      // COMP_SUB1 — a withheld meal with a real curated/community fix carries
      // its own one-tap `meals.replace` proposal alongside whatever this turn
      // already proposed.
      actionDrafts: validated.substitutionDraft ? [...actionDrafts, validated.substitutionDraft] : actionDrafts,
    };
  } catch {
    // PROD3 — the JSON-parse fallback previously returned `rawContent`, the
    // model's unparsed output, with no validation of any kind. It is now put to
    // the same gate: a turn that failed to parse is not a turn allowed to skip
    // the safety check.
    const validated = await validateResponseSafety(
      rawContent || "I couldn't generate a response. Please try again.",
      mergeEntityRefs([], discoveries),
      safetyCtx,
    );
    return {
      text: validated.text,
      entityRefs: validated.entityRefs,
      outcome: primaryOutcome,
      discoveries,
      guidance,
      guidanceKind,
      enrichment,
      resolvedIntent: resolvedIntentPayload,
      actionDrafts: validated.substitutionDraft ? [...actionDrafts, validated.substitutionDraft] : actionDrafts,
    };
  }
}

/**
 * One-turn continuation over the existing conversation, never a second pending
 * action store. A food-substitution reply refers only to the immediately prior
 * planner-add request, which is re-resolved against current meal/safety data.
 */
/** A short affirmative reply to a Companion-offered recipe change — "yes", "go ahead", etc. */
const AFFIRMATIVE_REPLY_RE = /^\s*(?:yes|yeah|yep|yup|sure|please do|go ahead|do it|that works|sounds good|ok|okay)\b/i;

export function recentPlannerDietaryCorrection(
  utterance: string,
  recentHistory: readonly Pick<ConversationTurn, "role" | "utterance">[],
): ActionCommand | null {
  const namesASubstitution = /\b(?:gluten[\s-]*free|pasta|noodles?|alternatives?|substitutes?|swaps?)\b/i.test(utterance);
  // A bare "yes" carries no substitution words of its own — it only ever means
  // something as a reply to an offer the PRIOR assistant turn made, which the
  // capability-level restricted-meal check below still re-derives fresh.
  if (!namesASubstitution && !AFFIRMATIVE_REPLY_RE.test(utterance)) return null;

  // The anchor is the nearest prior USER turn that parses as a complete
  // planner.add command on its own. A multi-step clarification chain (slot
  // asked → answered → meal not found → "yes" to create it as a quick meal)
  // means that turn is NOT always the immediately prior one — a bare slot
  // reply sits in between and does not parse as a command at all. The search
  // walks back PAST turns like that, but stops dead at any turn that named
  // some OTHER real request — inheriting across an unrelated command would
  // be a worse mistake than asking again. Bounded to a few turns so an
  // unrelated, long-past exchange is never silently adopted. Any slot
  // answered along the way is re-applied to the anchor — finding the right
  // original request is pointless if the one piece it was missing is lost
  // again the moment this function hands it back.
  const userTurns = recentHistory.filter((t) => t.role === "user");
  const slotsAnsweredAlongTheWay: MealSlot[] = [];
  for (let i = userTurns.length - 1; i >= 0 && i >= userTurns.length - 4; i--) {
    const command = parseActionCommand(userTurns[i].utterance);
    if (command) {
      if (command.capability !== "planner" || command.verb !== "add") return null;
      let anchor = command;
      for (const slot of slotsAnsweredAlongTheWay) {
        if (anchor.target?.mealSlot === undefined) {
          anchor = { ...anchor, target: { ...anchor.target, mealSlot: slot } };
        }
      }
      return anchor;
    }
    const trimmed = userTurns[i].utterance.trim();
    if (AFFIRMATIVE_REPLY_RE.test(trimmed)) continue; // carries no slot info of its own
    const slot = trimmed.length > 0 && trimmed.split(/\s+/).length <= 3 ? matchSlot(trimmed) : undefined;
    if (slot === undefined) return null;
    slotsAnsweredAlongTheWay.unshift(slot);
  }
  return null;
}

/**
 * One-turn continuation for the single most common clarification reply of
 * all: the household answers "which meal — breakfast, lunch or dinner?"
 * with JUST the slot word ("dinner", "for lunch"). Without this, a bare
 * slot-word reply parses as no command at all and falls through to the
 * generic conversational fallback, which can describe an action in free text
 * ("I'll move/add/replace X... is that correct?") with NO real proposal
 * behind it — the household sees a confirm-sounding sentence that confirms
 * nothing.
 *
 * All three planner write verbs ask this exact question when a slot is
 * missing — "add" on the TARGET (where the meal is going), "move"/"replace"
 * on the SOURCE (which existing entry is meant) — so this covers all three,
 * merging the slot into whichever side that verb actually asked about.
 *
 * Deliberately narrow, mirroring `recentPlannerDietaryCorrection`: only a
 * SHORT reply that resolves to a slot and nothing else is treated as an
 * answer to that specific question, and only when the prior command was
 * itself missing that exact slot already — never when the household named a
 * longer, independently-parseable command that happens to mention a
 * mealtime word.
 */
export function recentPlannerSlotAnswer(
  utterance: string,
  recentHistory: readonly Pick<ConversationTurn, "role" | "utterance">[],
): ActionCommand | null {
  const trimmed = utterance.trim();
  if (!trimmed || trimmed.split(/\s+/).length > 3) return null;
  const slot = matchSlot(trimmed);
  if (!slot) return null;
  if (recentHistory.length < 2) return null;
  const priorUser = recentHistory[recentHistory.length - 2];
  const priorAssistant = recentHistory[recentHistory.length - 1];
  if (priorUser?.role !== "user" || priorAssistant?.role !== "assistant") return null;
  const command = parseActionCommand(priorUser.utterance);
  if (command?.capability !== "planner") return null;

  if (command.verb === "add" && command.target?.mealSlot === undefined) {
    return { ...command, target: { ...command.target, mealSlot: slot } };
  }
  if ((command.verb === "move" || command.verb === "replace") && command.source?.mealSlot === undefined) {
    return { ...command, source: { ...command.source, mealSlot: slot } };
  }
  return null;
}

/**
 * Reverses `listNames()` in action-resolution.ts EXACTLY — "X", "X or Y", or
 * "X, Y or Z" — back into the individual names. The two functions are owned
 * together: a format listNames stops producing without a matching change
 * here would silently break this continuation, so change them together.
 */
function parseListNames(text: string): string[] {
  const orIndex = text.lastIndexOf(" or ");
  if (orIndex === -1) return [text.trim()].filter(Boolean);
  const last = text.slice(orIndex + 4).trim();
  const rest = text.slice(0, orIndex).split(",").map((s) => s.trim()).filter(Boolean);
  return [...rest, last].filter(Boolean);
}

/**
 * One-turn continuation for the ambiguous-meal-name reply: the household
 * answers "I found more than one meal like 'pasta bake' — did you mean X, Y
 * or Z?" by naming ONE of the offered candidates outright ("Chicken Pasta
 * Bake"). Without this, that reply parses as no command at all (it's just a
 * meal name, no verb) and falls through to the generic conversational
 * fallback — which, having nothing stored to answer from, degrades further
 * into an honest-but-useless "I don't have trusted information" refusal on
 * the next turn. The anchor search mirrors `recentPlannerDietaryCorrection`
 * exactly (walks back past a slot-answer turn, re-applies it) — the one
 * addition is that the chosen candidate REPLACES the original ambiguous
 * subject, rather than merely filling in a missing field.
 */
export function recentPlannerMealNameAnswer(
  utterance: string,
  recentHistory: readonly Pick<ConversationTurn, "role" | "utterance">[],
): ActionCommand | null {
  if (recentHistory.length < 1) return null;
  const priorAssistant = recentHistory[recentHistory.length - 1];
  if (priorAssistant?.role !== "assistant") return null;
  const didYouMean = /did you mean (.+)\?\s*$/i.exec(priorAssistant.utterance.trim());
  if (!didYouMean) return null;
  const candidates = parseListNames(didYouMean[1]);
  const trimmedReply = utterance.trim();
  const chosen = candidates.find((name) => name.toLowerCase() === trimmedReply.toLowerCase());
  if (!chosen) return null;

  // The "did you mean" turn itself is the immediately prior one — the real
  // anchor (and any slot answered before THAT) sits further back still.
  const userTurns = recentHistory.filter((t) => t.role === "user");
  const slotsAnsweredAlongTheWay: MealSlot[] = [];
  for (let i = userTurns.length - 1; i >= 0 && i >= userTurns.length - 4; i--) {
    const command = parseActionCommand(userTurns[i].utterance);
    if (command) {
      if (command.capability !== "planner") return null;
      let anchor: ActionCommand = { ...command, subject: chosen };
      for (const slot of slotsAnsweredAlongTheWay) {
        if (anchor.verb === "add" && anchor.target?.mealSlot === undefined) {
          anchor = { ...anchor, target: { ...anchor.target, mealSlot: slot } };
        } else if ((anchor.verb === "move" || anchor.verb === "replace") && anchor.source?.mealSlot === undefined) {
          anchor = { ...anchor, source: { ...anchor.source, mealSlot: slot } };
        }
      }
      return anchor;
    }
    const trimmed = userTurns[i].utterance.trim();
    if (AFFIRMATIVE_REPLY_RE.test(trimmed)) continue;
    const slot = trimmed.length > 0 && trimmed.split(/\s+/).length <= 3 ? matchSlot(trimmed) : undefined;
    if (slot === undefined) return null;
    slotsAnsweredAlongTheWay.unshift(slot);
  }
  return null;
}

/**
 * Reuse a small slice of the canonical conversation only while a resolver-led
 * clarification is active. Ordinary turns do not add history to resolver input.
 */
export function buildClarificationContext(
  recentHistory: readonly Pick<ConversationTurn, "role" | "utterance" | "fallbackState">[],
): IntentResolutionHints["clarificationContext"] {
  const lastAssistant = [...recentHistory].reverse().find((turn) => turn.role === "assistant");
  if (!lastAssistant || lastAssistant.fallbackState !== "no-route") return undefined;
  const prompt = lastAssistant.utterance.trim();
  if (!isResolverClarificationQuestion(prompt) && prompt !== "No problem — what did you mean?") {
    return undefined;
  }

  return {
    assistantPrompt: prompt.slice(0, 180),
    turns: recentHistory
      .slice(-4)
      .filter((turn) => turn.role === "user" || turn.role === "assistant")
      .map((turn) => ({
        role: turn.role as "user" | "assistant",
        utterance: turn.utterance.slice(0, 400),
      })),
  };
}

/**
 * PROD3 — POST-GENERATION SAFETY VALIDATION.
 *
 * Before this, validation of the model's output was type-shape only: `text` had
 * to be a non-empty string and each `entityRef` needed a string `type` and a
 * non-null `id`. Nothing checked whether the meal THA was about to hand the
 * household was one they can actually eat.
 *
 * WHAT IS VALIDATED, AND WHY IT IS THE REFS AND NOT THE PROSE.
 * An `entityRef` is a CLAIM THA makes in its own voice: it renders as a real,
 * tappable THA meal card. The prose is the model discussing food. Scanning the
 * prose for restriction keywords would block the Companion from doing the very
 * thing a household most needs it to do — *"you've told us about Ava's peanut
 * allergy, so avoid satay"* contains "peanut" and "satay" and is exactly right.
 * So this validates the structured claim, where a match is unambiguous, and
 * leaves the sentence alone.
 *
 * WHEN A REF FAILS. The ref is dropped AND the turn's text is replaced. Dropping
 * the link alone would leave a sentence recommending a meal with the link
 * silently removed, which reads as a broken card rather than a withheld one —
 * and we cannot know the sentence did not name it. Withholding the whole answer
 * is the only honest option when THA has caught itself about to say something
 * unsafe.
 *
 * It fails CLOSED: an unresolved safety context refuses every meal ref
 * (`isMealSafeForHousehold` returns `safe: false` for `status: "unavailable"`),
 * and a storage failure while loading a meal is treated as unverifiable, not as
 * safe.
 */
/**
 * A short, human-readable phrase naming WHY a meal breached the household's
 * safety gate — never a raw machine slug (`diet:vegan`, `household-hard-restriction`)
 * and never a restriction id. Reads the SAME verdict `isMealSafeForHousehold`
 * already computed; this names nothing new and invents no reasoning of its own.
 * Empty string when no human-readable name can be resolved (an unavailable
 * context, or a custom restriction string with no canonical definition) — the
 * caller then falls back to the pre-existing generic phrasing rather than
 * stating a conflict it cannot actually name.
 */
function describeSafetyConflict(verdict: SafetyVerdict, safetyCtx: HouseholdSafetyContext): string {
  if (verdict.violatedRestrictions?.length) {
    const names = verdict.violatedRestrictions
      .map((id) => safetyCtx.activeRestrictions.find((r) => r.id === id)?.displayName)
      .filter((n): n is string => !!n);
    if (names.length > 0) {
      return `it conflicts with your household's ${names.join(", ")} restriction${names.length > 1 ? "s" : ""}`;
    }
  }
  if (verdict.reason?.startsWith("diet:")) {
    const pattern = verdict.reason.slice("diet:".length);
    if (pattern) return `it doesn't fit the ${pattern} diet your household follows`;
  }
  return "";
}

/**
 * COMP_SUB1 — build a `meals.replace` Companion Action draft for a restricted
 * meal PROD3 just withheld, when the household's own saved recipe has a real
 * curated or community-stated fix available. Mirrors the planner-add flow's
 * own draft (action-resolution.ts `resolvePlannerAdd`'s restricted branch)
 * exactly: same capability/verb/parameters shape, same executability gate.
 * Returns null when the capability isn't executable (honest gap, no draft
 * offered) or there is genuinely no alternative to propose.
 */
/** Exported for direct testing only (test-comp-sub1-withheld-substitution.ts) — not part of the gateway's own public API. */
export function buildWithheldMealSubstitutionDraft(
  mealId: number,
  check: Extract<PlannerMealCheck, { kind: "restricted" }>,
): { draft: CompanionActionProposalDraft; offerSentence: string } | null {
  if (!check.ingredient) return null;
  const curated = check.alternatives.map((o) => o.replace(/\s+\([^)]*\)$/, ""));
  const community = check.communityAlternatives.map((o) => o.replace(/\s+\([^)]*\)$/, ""));
  const replacement = curated[0] ?? community[0];
  if (!replacement) return null;

  if (!intelligencePlatform.canExecute("meals", "replace")) return null;
  const capability = intelligencePlatform.getCapability("meals");
  if (!capability) return null;

  const draft: CompanionActionProposalDraft = {
    capabilityId: "meals",
    verb: "replace",
    label: `Update "${check.mealName}" to use ${replacement} instead of "${check.ingredient}"`,
    parameters: { mealId, ingredient: check.ingredient, matchedTerm: check.matchedTerm, replacement },
    confirmationTier: confirmationFor(capability, "replace"),
  };

  // Restriction-agnostic wording — this path serves EVERY hard restriction
  // (gluten, dairy, nuts, shellfish, …), not just the gluten case the owner
  // happened to hit. Never name a specific diet here; `detail` (built by the
  // caller from describeSafetyConflict) already names the real one(s).
  const isCurated = Boolean(curated[0]);
  const offerSentence = isCurated
    ? ` A swap I already know works there is ${replacement} — confirm below if you'd like me to update your saved recipe to use it.`
    : ` I couldn't verify a fix myself, but other households have mentioned ${replacement} for this — unverified, so check it yourself; confirm below if you'd like me to update your saved recipe anyway.`;

  return { draft, offerSentence };
}

/** Exported for direct testing only (test-comp-sub1-withheld-substitution.ts) — not part of the gateway's own public API. */
export async function validateResponseSafety(
  text: string,
  entityRefs: EntityRef[],
  safetyCtx: HouseholdSafetyContext,
): Promise<{ text: string; entityRefs: EntityRef[]; withheld: number; substitutionDraft?: CompanionActionProposalDraft }> {
  // A household with nothing to gate against needs no gate. `isSafetyGateActive`
  // is the canonical short-circuit (SURF1B) and is deliberately TRUE for an
  // `unavailable` context — so "we could not check" still validates, and only a
  // genuinely unrestricted household skips the work. This mirrors
  // `meal-service.ts`, which uses the same predicate for the same reason.
  if (!isSafetyGateActive(safetyCtx)) return { text, entityRefs, withheld: 0 };

  const mealRefs = entityRefs.filter(
    (r) => r.type === "meal" && (typeof r.id === "number" || typeof r.id === "string"),
  );
  if (mealRefs.length === 0) return { text, entityRefs, withheld: 0 };

  const unsafeKeys = new Set<string>();
  // 2026-11-11 (owner-reported) — the withheld message named neither the meal nor
  // the conflict, so "do I have any vegetarian meals?" (a pure lookup, not a
  // recommendation) and a repeated "show me it" both got the identical, empty
  // "I found something, but I can't offer it" every time. The REF is still always
  // dropped and the text still always replaced — that part of PROD3's design is
  // unchanged and correct (see the file-level comment above). Only what the
  // replacement SAYS changes: naming the household's own meal and the specific
  // restriction/pattern it breaches is not an unsafe disclosure (it is the
  // household's own recorded data), and it is the difference between a
  // genuinely honest refusal and a dead end that repeats itself verbatim.
  //
  // COMP_SUB1 — the owner's own follow-up: a flat refusal with no substitution
  // offer is inconsistent with the planner-add flow, which DOES offer one. The
  // first conflicting meal's own ingredients are now put through the SAME
  // curated/community lookup (computeMealRestrictionCheck), and when a real fix
  // exists, it's offered as a one-tap `meals.replace` Companion Action, not just
  // named in prose.
  let firstConflict: { mealId: number; mealName: string; description: string; check: PlannerMealCheck } | null = null;
  for (const ref of mealRefs) {
    const mealId = typeof ref.id === "number" ? ref.id : Number(ref.id);
    if (!Number.isFinite(mealId)) continue;
    try {
      const meal = await storage.getMeal(mealId);
      // A ref we cannot resolve is a ref we cannot vouch for.
      if (!meal) { unsafeKeys.add(`${ref.type}:${ref.id}`); continue; }
      const verdict = isMealSafeForHousehold(
        { name: meal.name, ingredients: meal.ingredients ?? [] },
        safetyCtx,
      );
      if (!verdict.safe) {
        unsafeKeys.add(`${ref.type}:${ref.id}`);
        if (!firstConflict) {
          const check = meal.ingredients && meal.ingredients.length > 0
            ? await computeMealRestrictionCheck({ name: meal.name, ingredients: meal.ingredients }, safetyCtx)
            : ({ kind: "unavailable" } as PlannerMealCheck);
          firstConflict = {
            mealId,
            mealName: meal.name,
            description: describeSafetyConflict(verdict, safetyCtx),
            check,
          };
        }
      }
    } catch {
      unsafeKeys.add(`${ref.type}:${ref.id}`);
    }
  }

  if (unsafeKeys.size === 0) return { text, entityRefs, withheld: 0 };

  const kept = entityRefs.filter((r) => !unsafeKeys.has(`${r.type}:${r.id}`));
  const detail = firstConflict
    ? ` "${firstConflict.mealName}" doesn't fit${firstConflict.description ? ` — ${firstConflict.description}` : " your household's dietary requirements"}.`
    : " it doesn't fit your household's dietary requirements.";

  let offerSentence = "";
  let substitutionDraft: CompanionActionProposalDraft | undefined;
  if (firstConflict && firstConflict.check.kind === "restricted") {
    const built = buildWithheldMealSubstitutionDraft(firstConflict.mealId, firstConflict.check);
    if (built) {
      offerSentence = built.offerSentence;
      substitutionDraft = built.draft;
    }
  }

  return {
    text: substitutionDraft
      ? `I found something, but can't offer it as-is —${detail}${offerSentence}`
      : `I found something, but I can't offer it —${detail} I've held it back rather than suggest it. ` +
        "Ask me again and I'll look for something that does fit.",
    entityRefs: kept,
    withheld: unsafeKeys.size,
    substitutionDraft,
  };
}

/**
 * Union the LLM-supplied entity refs with the canonical THA refs from native
 * discovery responses (INT36), deduplicated by type+id. This guarantees a
 * discovery turn carries canonical THA page refs even when the LLM omits them —
 * so meal-discovery links always open THA meal pages — and never introduces an
 * external URL (native discovery refs are canonical THA refs by construction).
 *
 * PROD3 note: this function ADDS refs the model did not cite, so it is a way an
 * unsafe meal could reach the household even when the model declined to mention
 * it. Its output is therefore passed through `validateResponseSafety` before it
 * leaves the gateway — the merge is not itself a safety boundary.
 */
function mergeEntityRefs(
  llmRefs: EntityRef[],
  discoveries: NativeDiscoveryResponse[],
): EntityRef[] {
  const merged: EntityRef[] = [...llmRefs];
  const seen = new Set(llmRefs.map((r) => `${r.type}:${r.id}`));
  for (const d of discoveries) {
    for (const ref of d.entityRefs) {
      const key = `${ref.type}:${ref.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(ref);
      }
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// ConversationGateway
// ---------------------------------------------------------------------------

/**
 * The Conversation Gateway — orchestrates the full per-turn pipeline.
 * Instantiated with an IConversationStore so tests can inject an in-memory store.
 * Production code imports and uses the `conversationGateway` singleton.
 *
 * INT24 / Priority 7b: constructor accepts an optional IIntentResolver. The
 * production default wraps the pattern resolver with a provider-backed fallback.
 * Tests may inject a stub.
 *
 * INT35: constructor accepts an optional HandleIntentFn. Defaults to
 * intelligencePlatform.handle. Tests inject a stub to drive controlled
 * platform outcomes (ok / empty search / gap / fault) through the pipeline.
 *
 * INT38: constructor accepts an optional ICompanionFeedbackStore, used only to
 * best-effort record "shown" guidance events after the assistant turn is
 * persisted. Defaults to the production companionFeedbackStore singleton.
 * Tests inject an in-memory store.
 */
export class ConversationGateway {
  private readonly llmProvider: ILlmProvider;
  private readonly intentResolver: IIntentResolver;
  private readonly handleIntent: HandleIntentFn;
  private readonly feedbackStore: ICompanionFeedbackStore;
  private readonly actionStore: ICompanionActionStore;

  constructor(
    private readonly store: IConversationStore,
    llmProvider?: ILlmProvider,
    intentResolver?: IIntentResolver,
    handleIntent?: HandleIntentFn,
    feedbackStore?: ICompanionFeedbackStore,
    actionStore?: ICompanionActionStore,
  ) {
    this.llmProvider = llmProvider ?? createDefaultLlmProvider();
    this.intentResolver = intentResolver ?? new HybridIntentResolver(this.llmProvider);
    this.handleIntent = handleIntent ?? defaultHandleIntent;
    this.feedbackStore = feedbackStore ?? companionFeedbackStore;
    this.actionStore = actionStore ?? companionActionStore;
  }

  /**
   * Process one user utterance end-to-end:
   *   assemble context → record user turn → resolve intents → ground response → record assistant turn.
   *
   * Thread policy (Phase 1):
   *   - Reuse the active thread if one exists (no per-navigation fragmentation).
   *   - Open a new thread only when there is no active thread.
   */
  async processUserTurn(
    userId: number,
    utterance: string,
    surface: ConversationSurface,
    surfaceHints: SurfaceHints,
    intelligenceCtx: ReturnType<typeof intelligencePlatform.contextFor>,
  ): Promise<TurnResult> {
    // 1. Conversation + thread
    const conversation = await this.store.getOrCreateConversation(userId);
    let thread = await this.store.getActiveThread(conversation.id);
    if (!thread) {
      thread = await this.store.openThread(conversation.id, surface);
    }

    // EWO2 — Companion Personality Platform: read the user's stored voice
    // choice fresh, once per turn, from its one owner (user_preferences).
    // Never cached beyond this request, never written into a conversation
    // turn — mirrors how the Context Frame itself is re-read every turn
    // (EWO1 §6 non-duplication guarantee).
    //
    // BEH1 — the raw stored value goes to the Behaviour Engine, which is the
    // single owner of the decision "which voice speaks this interaction, and
    // do we actually know it is the one the user chose?". The gateway performs
    // the read (I/O); the engine performs the decision (pure).
    const prefs = await storage.getUserPreferences(userId);
    const behaviour = resolveBehaviour(prefs?.companionPersonality);

    // 2. Prior entity refs (pronoun resolution)
    const priorEntityRefs = await this.store.getLastEntityRefs(thread.id);

    // 3. Assemble context frame (pointers only)
    const frame = await assembleContextFrame(
      userId,
      surface,
      surfaceHints,
      priorEntityRefs,
      intelligenceCtx,
    );
    const frameRef = serializeFrameRef(frame);

    // 4. Record user turn
    const parsedAction = parseActionCommand(utterance);
    const reportedHealthCapture = Boolean(
      parsedAction?.verb === "add" &&
      (parsedAction.capability === "profile" || parsedAction.capability === "household"),
    );
    const userTurnData: NewConversationTurn = {
      role: "user",
      surface,
      // Keep profile health details and focus values out of duplicate turn history.
      utterance: reportedHealthCapture
        ? parsedAction?.nutritionFocus
          ? "[Nutrition preference shared with Companion]"
          : "[Health update shared with Companion]"
        : utterance,
      contextFrameRef: frameRef,
    };
    const userTurn = await this.store.appendTurn(thread.id, userTurnData);

    // 5. Build grounded response (using prior history, excluding just-appended user turn)
    const recentHistory = await this.store.getRecentTurns(thread.id, 7);
    const priorTurns = recentHistory.filter(t => t.id !== userTurn.id);
    const { text, entityRefs, outcome, discoveries, guidance, guidanceKind, enrichment, fallbackState, resolvedIntent, actionDrafts, suggestedReplies } =
      await buildGroundedResponse(
        utterance,
        frame,
        priorTurns,
        this.llmProvider,
        this.intentResolver,
        this.handleIntent,
        behaviour,
        userId,
        // OBS1: thread id as the observation correlation id (telemetry only).
        String(thread.id),
        // OBS2: the just-persisted user turn id as the per-turn correlation id,
        // so the Execution Timeline groups this turn's observations exactly.
        String(userTurn.id),
      );

    // 6. Record assistant turn. INT39: fallbackState and resolvedIntent are
    // persisted (previously ephemeral) — they are the durable Goal Completion
    // signal ("intent recognised" / "capability executed" / recovery-after-
    // failure) the dashboard reads back via listAssistantTurnGoalSignals().
    const assistantTurnData: NewConversationTurn = {
      role: "assistant",
      surface,
      utterance: text,
      contextFrameRef: frameRef,
      entityRefs,
      outcomeRef: outcome
        ? { status: outcome.status, message: outcome.message }
        : null,
      resolvedIntent,
      fallbackState: fallbackState ?? null,
    };
    const assistantTurn = await this.store.appendTurn(thread.id, assistantTurnData);

    // 6b. INT40: persist Companion Action proposals for this turn, all sharing one
    // workflowId (even a single proposal is a length-1 "workflow" — see
    // companion-action-store.ts). Wrapped so a persistence failure never fails the
    // turn itself — a Companion Action is an addition to a successful answer, not
    // a precondition of one.
    let actions: CompanionActionProposal[] = [];
    if (actionDrafts.length > 0) {
      try {
        actions = await this.actionStore.createProposals(assistantTurn.id, randomUUID(), actionDrafts);
      } catch (err) {
        console.error("[ConversationGateway] failed to persist Companion Action proposals:", err);
      }
    }

    // 7. INT38/INT39: best-effort record "shown" guidance events (next-step OR
    // recovery). Wrapped so an
    // analytics write can never fail the turn — guidance is advisory-only.
    if (guidance.length > 0) {
      try {
        await this.feedbackStore.recordGuidanceEvents(
          guidance.map((g) => ({
            conversationTurnId: assistantTurn.id,
            eventKind: "shown" as const,
            sourceDomain: g.sourceDomain,
            domain: g.domain,
            sourceCapabilityId: g.sourceCapabilityId,
            targetCapabilityId: g.targetCapabilityId,
            targetVerb: g.verb,
          })),
        );
      } catch (err) {
        console.error("[ConversationGateway] failed to record guidance-shown events:", err);
      }
    }

    return {
      userTurn,
      assistantTurn,
      text,
      entityRefs,
      outcome,
      discoveries,
      guidance,
      guidanceKind,
      enrichment,
      fallbackState,
      actions,
      conversationId: conversation.id,
      threadId: thread.id,
      suggestedReplies,
    };
  }

  /** Expose conversation + thread list for the GET /threads route. */
  async getConversationState(userId: number): Promise<{
    conversation: Conversation;
    threads: ConversationThread[];
  }> {
    const conversation = await this.store.getOrCreateConversation(userId);
    const threads = await this.store.listThreads(conversation.id);
    return { conversation, threads };
  }

  /** Expose recent turns for the GET /turns route. */
  async getRecentTurns(
    userId: number,
    limit: number,
  ): Promise<{ turns: ConversationTurn[]; threadId: number | null }> {
    const conversation = await this.store.getOrCreateConversation(userId);
    const thread = await this.store.getActiveThread(conversation.id);
    if (!thread) return { turns: [], threadId: null };
    const turns = await this.store.getRecentTurns(thread.id, limit);
    return { turns, threadId: thread.id };
  }

  /**
   * 2026-11-06 (owner) — "it remembers and I can't clear it". There was no
   * route anywhere that ever called `store.closeThread` — `processUserTurn`'s
   * own policy comment says "reuse the active thread… open a new thread only
   * when there is no active thread" (Phase 1), but nothing in the client or
   * the routes ever MADE there be no active thread. One never-closing thread
   * also means the bounded "last 5 prior turns" fed into every prompt
   * (CONVERSATION HISTORY, below) can never fully clear either — a wrong
   * answer early in a long thread keeps resurfacing as the model's own
   * stated precedent, even once the underlying data is fixed.
   *
   * Closing the active thread is sufficient on its own: the very next
   * `processUserTurn` finds no active thread and opens a fresh one under the
   * SAME existing policy above — no new thread-creation path needed here.
   */
  async startNewThread(userId: number): Promise<void> {
    const conversation = await this.store.getOrCreateConversation(userId);
    const thread = await this.store.getActiveThread(conversation.id);
    if (thread) await this.store.closeThread(thread.id);
  }
}

// ---------------------------------------------------------------------------
// Canonical singleton
// ---------------------------------------------------------------------------

/**
 * The production singleton. Routes import this — do not construct a second
 * gateway. Tests instantiate ConversationGateway directly with an
 * InMemoryConversationStore (and optionally a resolver stub).
 */
export const conversationGateway = new ConversationGateway(
  new DatabaseConversationStore(),
);
