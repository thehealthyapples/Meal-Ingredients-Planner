import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation, Link } from "wouter";
import { useUser } from "@/hooks/use-user";
import { useToast } from "@/hooks/use-toast";
import { useTrackedMutation } from "@/hooks/use-tracked-mutation";
import {
  UnsavedChangesProvider, useUnsavedChangesGuard, useUnsavedSection,
} from "@/hooks/use-unsaved-changes";
import { LoadError } from "@/components/ui/load-error";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import {
  User, Heart, Home, Flame, Target, Settings, Shield,
  Plus, Minus, Save, Activity, Scale, Ruler,
  Baby, PersonStanding, Users, Apple,
  Volume2, Scan, Loader2, Check, Store,
  Sparkles, Mail, Trash2,
  Copy, LogOut, UserMinus, Pencil, X, RefreshCw,
  ChevronDown, MessageSquare, AlertCircle,
  // BUS1 — Help Centre, Contact and Privacy Settings doors.
  LifeBuoy, ShieldCheck, ChevronRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { normalizeIngredientKey } from "@shared/normalize";
import { nutritionFocusLabel } from "@shared/nutrition-focus";
import { NUTRITION_FOCUS_OPTIONS } from "@shared/nutrition-focus";
// CP2 — the ONE closed personality set, shared verbatim with the server's
// Personality Registry. The picker never declares a second list.
import {
  PERSONALITY_IDS,
  PERSONALITY_DISPLAY,
  normalizePersonalityId,
  type PersonalityId,
} from "@shared/companion-personality";
import { WorkspaceHeader, pageContainerClass } from "@/components/workspace-header";
import LearningSignalsPanel from "@/components/LearningSignalsPanel";
import { HouseholdUnifiedTable } from "@/components/household-unified-table";
import { apiRequest, queryClient as qc } from "@/lib/queryClient";
import { DIET_PATTERNS, DIET_RESTRICTIONS, EATING_SCHEDULES, ONBOARDING_DIET_OPTIONS, ALLERGY_OPTIONS, DIET_PATTERN_OPTIONS, ALLERGY_INTOLERANCE_OPTIONS, formatDietLabel, isDietaryExclusionOnly } from "@/lib/diets";
import { GOAL_OPTIONS, STORE_OPTIONS, UPF_OPTIONS, BUDGET_OPTIONS, deriveGoalType } from "@/lib/shared-options";
import { UPFInfoModal } from "@/components/upf-info-modal";
import type { HouseholdEater } from "@shared/household-eater";

export interface ProfileData {
  id: number;
  username: string;
  firstName: string | null;
  displayName: string;
  profilePhotoUrl: string | null;
  measurementPreference: string;
  isBetaUser: boolean;
  dietPattern: string | null;
  /** 2026-11-22 — every simultaneous hard pattern the person holds (e.g.
   *  Vegetarian AND Keto). `dietPattern` (singular, the first of these) is kept
   *  for older clients; this is the authoritative list. */
  dietPatterns: string[];
  dietRestrictions: string[];
  reportedHealthContext?: Array<{ id: string; fact: string; reportedAt: string }>;
  nutritionFocuses?: Array<{ id: string; focus: string; reportedAt: string }>;
  eatingSchedule: string | null;
  customMetricDefs: Array<{ id: string; name: string; unit: string }>;
  diaryExtraMetrics: string[];
  preferences: any;
  health: {
    bmi: number | null;
    bmiCategory: string;
    dailyCalories: number | null;
    /** LIFE2 — THA cannot estimate a calorie target: it holds no age and no sex. */
    calorieEstimate: { available: false; reason: "age-and-sex-unknown" };
    heightCm: number | null;
    weightKg: number | null;
    activityLevel: string;
    goalType: string;
  };
  household: {
    adultsCount: number;
    childrenCount: number;
    babiesCount: number;
    mealMode: string;
    maxExtraPrepMinutes: number | null;
    maxTotalCookTime: number | null;
    preferLessProcessed: boolean;
  };
}

type ActivityLevel = "low" | "moderate" | "high";

const ACTIVITY_LEVELS: { value: ActivityLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "moderate", label: "Moderate" },
  { value: "high", label: "High" },
];

function SectionGroup({
  icon,
  title,
  defaultExpanded,
  children,
  testId,
}: {
  icon: React.ReactNode;
  title: string;
  defaultExpanded: boolean;
  children: React.ReactNode;
  testId?: string;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <div id={testId} className="scroll-mt-24" data-testid={testId}>
      <button
        type="button"
        className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-muted/35 hover:bg-muted/55 transition-colors group"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">{icon}</span>
          <span className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            {title}
          </span>
        </div>
        <ChevronDown
          className={`h-3.5 w-3.5 text-muted-foreground transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      {expanded && <div className="space-y-3 sm:space-y-4 mt-2">{children}</div>}
    </div>
  );
}

function SettingRow({
  label,
  summary,
  children,
  testId,
}: {
  label: string;
  summary: string;
  children: React.ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid={testId}>
      <button
        type="button"
        className="w-full flex items-center justify-between py-3 gap-3 group min-w-0"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
      >
        <span className="flex-1 text-sm text-left">{label}</span>
        <span className="text-sm text-muted-foreground shrink-0 truncate max-w-[45%] text-right">{summary || "Add yours"}</span>
        <ChevronDown
          className={`h-4 w-4 text-muted-foreground/40 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && <div className="pb-3 pt-0.5">{children}</div>}
    </div>
  );
}

function ProfileSummary({ profile }: { profile: ProfileData }) {
  const prefs = profile.preferences || {};
  const primaryName = profile.firstName || profile.displayName || profile.username;

  const patterns = profile.dietPatterns ?? (profile.dietPattern ? [profile.dietPattern] : []);
  const cuisine = patterns.length > 0
    ? patterns.map(p => DIET_PATTERNS.find(d => d.value === p)?.label ?? p).join(" + ")
    : null;

  const allergies = profile.dietRestrictions.length > 0
    ? profile.dietRestrictions.join(" & ") + " aware"
    : null;

  const { adultsCount, childrenCount, babiesCount } = profile.household;
  const hParts: string[] = [];
  if (adultsCount > 0) hParts.push(`${adultsCount} ${adultsCount === 1 ? "Adult" : "Adults"}`);
  if (childrenCount > 0) hParts.push(`${childrenCount} ${childrenCount === 1 ? "Child" : "Children"}`);
  if (babiesCount > 0) hParts.push(`${babiesCount} ${babiesCount === 1 ? "Baby" : "Babies"}`);
  const householdLine = hParts.length > 0 ? hParts.join(" • ") : null;

  const activityLevel = prefs.activityLevel || profile.health.activityLevel;
  // Trust & Clarity (LHXP3): mirror HealthSnapshot's honest-absence policy
  // (PRESENCE1, same file) — do not fabricate an activity level for a household
  // that has set none. Only the three real values map to a chip; anything unset
  // resolves to null and is dropped by the Boolean filter below, never a
  // catch-all "Moderately Active" that asserts a fact the household never gave
  // (GEA17 — the presentation layer owns no fact; Core Principle 6).
  const activityLabel = activityLevel === "high" ? "Highly Active"
    : activityLevel === "low" ? "Low Activity"
    : activityLevel === "moderate" ? "Moderately Active"
    : null;

  const lines = [cuisine, allergies, householdLine, activityLabel].filter(Boolean) as string[];

  if (lines.length === 0) return null;

  return (
    <div className="px-1 flex flex-wrap gap-1.5" data-testid="profile-summary">
      {lines.map((line, i) => (
        <span key={i} className="text-xs bg-muted/60 text-muted-foreground px-2.5 py-1 rounded-full border border-border/30">
          {line}
        </span>
      ))}
    </div>
  );
}

// PX1-W0 (fnd-px-persistence-model-split). Profile is the ONLY surface in THA with a
// dirty→Save model, and it carries four independent dirty flags behind four separate
// Save buttons. Everywhere else in the product commits on interaction. So a household
// that has learned — correctly, everywhere else — that THA saves as you go edits two
// sections, presses one Save, leaves, and silently loses the other. There was no
// `beforeunload` and no route guard anywhere in the client.
//
// The save model is NOT redesigned here (that is a UI decision, and W0 does not make
// UI decisions). The four sections keep their Saves; they now declare their unsaved
// state to one registry, and this page will not let the household leave without being
// asked. The provider must sit above the sections, hence the split.
export default function ProfilePage() {
  return (
    <UnsavedChangesProvider>
      <ProfilePageContent />
    </UnsavedChangesProvider>
  );
}

function ProfilePageContent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [showHouseholdManagement, setShowHouseholdManagement] = useState(false);
  const unsaved = useUnsavedChangesGuard();

  const { data: profile, isPending, isError, refetch } = useQuery<ProfileData>({
    queryKey: ["/api/profile"],
  });

  // PX1-W0 (fnd-px-technical-errors-to-household). This used to toast `err.message`
  // verbatim — and `err.message` is `${status}: ${body}`. A household saving their
  // profile was shown "Couldn't save changes / 500: Internal Server Error". The
  // status code goes to the console, where it is useful; the household gets plain
  // words, what it means for their data, and one way forward (EXP §14).
  const updateMutation = useTrackedMutation({
    mutationFn: async (data: any) => {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`${res.status}: ${body.message || res.statusText}`);
      }
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["/api/profile"], data);
      // NSR1 Phase 1 (allergy safety): a person's `dietRestrictions` persist to their
      // canonical eater row — PUT /api/profile → updatePersonDiet →
      // household_eaters.hardRestrictions — the SAME row the eater card edits and the
      // SAME column the safety filter reads (household-dietary-safety.ts,
      // planner-compliance.ts). The record was always correct; what could go stale was
      // the OTHER surface's cached display. For allergy data a stale, divergent display
      // is a silent failure, so invalidate the eaters cache here (and the profile cache
      // on the eater side) — one edit, one canonical value, shown identically everywhere.
      queryClient.invalidateQueries({ queryKey: ["/api/household/eaters"] });
    },
    onError: (err: Error) => {
      console.error("[profile] save failed", err);
    },
    feedback: {
      success: "Profile saved",
      failure: "Couldn't save your changes",
      failureDescription: "Your edits are still on screen — nothing has been lost. Please try again.",
      // The nutrition-focus write 403s when the health-data consent isn't granted yet
      // (PUT /api/profile, server/routes.ts) — a real, named prerequisite, not an
      // unexplained failure. The server's own message already says exactly what to do;
      // showing the generic "Couldn't save" here would send the household looking for a
      // bug that isn't one. Not a `satisfied` outcome (the write genuinely didn't
      // happen) — reusing the hook's one override path to show the real, actionable
      // reason instead of discarding it, same spirit as PX1-W0's "one way forward".
      satisfied: (error) => {
        const match = /^403: (.*)$/s.exec(error.message);
        if (!match) return null;
        let message: string | undefined;
        try {
          message = JSON.parse(match[1])?.message;
        } catch { /* not JSON — fall through to generic failure */ }
        if (!message) return null;
        return { title: "Before you can save that", description: message };
      },
    },
  });

  const saveField = (field: string, value: any, isPreference = true) => {
    if (isPreference) {
      updateMutation.mutate({ preferences: { [field]: value } });
    } else {
      updateMutation.mutate({ [field]: value });
    }
  };

  const savePreferences = (prefs: Record<string, any>) => {
    updateMutation.mutate({ preferences: prefs });
  };

  // PX1-W4.5 (fnd-px-back-three-mechanisms): Back is the canonical header slot,
  // resolving the hierarchy parent (EXP §8 — hierarchy over history). The old
  // implementation did `window.location.href` — a full page reload that discarded
  // the TanStack cache — falling back to `window.history.back()`; its
  // `profileReturnPath` sessionStorage read had no writer anywhere in the client.
  // The unsaved-changes guard (PX1-W0) still runs before every leave.
  // EXP1 — Back is retired from this header: Household is a canonical room on
  // the shelf now, and realms in the nav do not carry Back (EXP §8). The
  // unsaved-changes guard (PX1-W0) still runs where it always genuinely ran —
  // on the section leave paths below; the shelf navigations were never guarded.

  const unsavedDialog = (
    <AlertDialog open={unsaved.isPrompting} onOpenChange={(open) => { if (!open) unsaved.stay(); }}>
      <AlertDialogContent data-testid="dialog-unsaved-changes">
        <AlertDialogHeader>
          <AlertDialogTitle>You have changes you haven't saved</AlertDialogTitle>
          <AlertDialogDescription>
            Some of what you've edited hasn't been saved yet. If you leave now, those changes
            will be lost. Each section on this page saves separately — look for the Save button
            in the section you changed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={unsaved.stay} data-testid="button-unsaved-stay">
            Stay and save
          </AlertDialogCancel>
          <AlertDialogAction onClick={unsaved.leave} data-testid="button-unsaved-leave">
            Leave without saving
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (isPending) {
    return (
      <>
      <WorkspaceHeader realm="home" title="Household" wide />
      <div className={`${pageContainerClass(true)} space-y-4`}>
        <Skeleton className="h-36 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
      </>
    );
  }

  if (isError || !profile) {
    return (
      <>
      <WorkspaceHeader realm="home" title="Household" wide />
      {/* PX1-W0: "Unable to load profile." said nothing about what it meant or what to
          do next. The canonical LoadError does both, and offers the way forward. */}
      <div className="mx-auto w-full max-w-2xl px-4 py-10">
        <LoadError what="your profile" onRetry={() => refetch()} data-testid="error-profile" />
      </div>
      </>
    );
  }

  const prefs = profile.preferences || {};

  return (
    <>
    {unsavedDialog}
    {/* EXP1 — Household is a room on the shelf now, and one surface may not
        carry two realms: the shell's table already assigned this page `home`,
        so the recorded inconsistency settles in the shell's favour. The name
        follows the nav's one label (NAV_ITEMS owns every room's name). */}
    <WorkspaceHeader
      realm="home"
      title={`${profile.username.includes("@") ? profile.username : profile.displayName || profile.username}'s Household`}
      wide
      contextBar={
        <nav aria-label="Household page sections" className="flex items-center gap-1 overflow-x-auto scrollbar-hide">
          <div className="flex items-center gap-0.5 rounded-lg bg-muted/50 p-1 border border-border/40">
            {(
              [
                { id: "section-household", label: "Household" },
                { id: "section-personal", label: "Your preferences" },
                { id: "section-account", label: "Account & support" },
              ] as const
            ).map(({ id, label }) => (
              <a
                key={id}
                href={`#${id}`}
                className="flex items-center gap-1.5 px-3 py-1 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-background/70 transition-all shrink-0"
                data-testid={`tab-profile-${id}`}
              >
                {label}
              </a>
            ))}
          </div>
        </nav>
      }
    />
    <div className={`${pageContainerClass(true)} space-y-4 sm:space-y-6`} data-testid="page-profile">

      <ProfileHeader
        profile={profile}
        onSave={(field, value) => saveField(field, value, false)}
      />

      <ProfileSummary profile={profile} />

      {profile.reportedHealthContext?.length ? (
        <ReportedHealthContextCard entries={profile.reportedHealthContext} />
      ) : null}
      <NutritionFocusCard
        entries={profile.nutritionFocuses ?? []}
        onSave={(focuses) => updateMutation.mutate({ nutritionFocuses: focuses })}
        isSaving={updateMutation.isPending}
      />

      {/* ─── HOUSEHOLD ────────────────────────────────────────── */}
      <SectionGroup
        icon={<Home className="h-4 w-4" />}
        title="Household"
        defaultExpanded={true}
        testId="section-household"
      >
        <HouseholdSettings
          household={profile.household}
          onSave={(prefs) => savePreferences(prefs)}
        />
        <ShoppingPreferences
          prefs={prefs}
          onSave={(prefs) => savePreferences(prefs)}
        />
        <MealPlanSection />

        {/* PHASE5C — Household Learning feedback, mounted at the placement
            LearningSignalsPanel itself declares: the Household section of Profile.
            Patterns are household-scoped facts (EL1's own householdId ownership),
            so they belong beside the household's other facts.

            EL1 only ever raises a Pattern from REPEATED, CONSISTENT evidence
            (MIN_EVIDENCE_COUNT = 3, MIN_CONSISTENCY = 0.7) — never from a single
            act. Confirming one is the ONLY door through which it becomes Confirmed
            Understanding, the only thing LEARN1 reads back to re-weight what
            surfaces. Declining is equally terminal and equally recorded. Nothing
            here changes a preference or a restriction by itself. */}
        <LearningSignalsPanel data-testid="panel-household-learning" />
      </SectionGroup>

      {/* ─── PERSONAL PREFERENCES ─────────────────────────────── */}
      <SectionGroup
        icon={<Target className="h-4 w-4" />}
        title="Your preferences"
        defaultExpanded={true}
        testId="section-personal"
      >
        <GoalsPreferences
          profile={profile}
          onSave={(data) => updateMutation.mutate(data)}
          showDiet={true}
        />
        <CompanionVoiceSettings
          prefs={prefs}
          onSelect={(personalityId) => saveField("companionPersonality", personalityId)}
        />
        <MealEditSaveSettings />
        <FeatureToggles
          prefs={prefs}
          onToggle={(field, value) => saveField(field, value)}
        />
      </SectionGroup>

      {/* ─── SETTINGS & SUPPORT ───────────────────────────────── */}
      <SectionGroup
        icon={<Shield className="h-4 w-4" />}
        title="Account & support"
        defaultExpanded={false}
        testId="section-account"
      >
        <AccountSettings profile={profile} />
        <PrivacySection />
        <ContactSection />
      </SectionGroup>

    </div>
    </>
  );
}

function ProfileHeader({ profile, onSave }: { profile: ProfileData; onSave: (field: string, value: any) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(profile.firstName || "");

  const primaryName = profile.firstName || profile.displayName || profile.username;
  const userInitial = primaryName.charAt(0).toUpperCase();
  const isEmailUsername = profile.username.includes("@");
  const subtitleText = isEmailUsername ? profile.username : `@${profile.username}`;

  const commitEdit = () => {
    onSave("firstName", name.trim() || null);
    setEditing(false);
  };

  const cancelEdit = () => {
    setEditing(false);
    setName(profile.firstName || "");
  };

  return (
    <Card className="p-4 sm:p-5" data-testid="card-profile-header">
      <div className="flex items-center gap-4">
        {/* Avatar */}
        <Avatar className="h-14 w-14 shrink-0" data-testid="avatar-profile">
          <AvatarFallback className="bg-primary/10 text-primary text-xl font-semibold">
            {userInitial}
          </AvatarFallback>
        </Avatar>

        {/* Name area - stable height whether editing or not */}
        <div className="flex-1 min-w-0">
          {editing ? (
            <div className="flex items-center gap-1.5">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your first name"
                aria-label="First name"
                className="h-8 text-sm max-w-[180px] min-w-0"
                autoFocus
                data-testid="input-first-name"
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitEdit();
                  if (e.key === "Escape") cancelEdit();
                }}
              />
              <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={commitEdit} aria-label="Save name" data-testid="button-save-name">
                <Check className="h-3.5 w-3.5" />
              </Button>
              <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={cancelEdit} aria-label="Cancel editing name" data-testid="button-cancel-name">
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-lg font-semibold truncate" data-testid="text-display-name">
                {primaryName}
              </h2>
              <button
                onClick={() => setEditing(true)}
                className="shrink-0 text-muted-foreground/40 hover:text-muted-foreground transition-colors"
                aria-label="Edit name"
                data-testid="button-edit-name"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {/* Username / email - tiny, faded, always rendered so layout doesn't shift */}
          {/* LIVING HOME PASS 1 \u2014 the household room is a warm portrait, not an
              account form. A raw machine email under the name reads as admin
              chrome (HOMEOWNER1: reduce administrative appearance); the friendly
              @handle still shows, but a login email is suppressed here and stays
              available in its proper place, the Account section. The line is kept
              (as nbsp) so the layout never shifts. */}
          <p className="text-xs text-muted-foreground/45 truncate mt-0.5 leading-tight" data-testid="text-username">
            {editing || isEmailUsername ? "\u00A0" : subtitleText}
          </p>
        </div>

        {/* PRESENCE1: THA's mark and the letters "THA" sat here, in the trailing
            slot of the card about the household, doing nothing. That is the
            product decorating with itself on the one page whose whole subject is
            the family — GEA12 (marks are placed by the architecture, never
            applied for reinforcement) and § 3.4 (the household is the subject,
            not the product). It also announced "The Healthy Apples" to a screen
            reader inside a person's own identity card. The room keeps the space
            as air (GEA11); a room that wants warmth wants light, not a logo. */}
      </div>
    </Card>
  );
}

export function HealthSnapshot({ profile }: { profile: ProfileData }) {
  const { bmi, bmiCategory, dailyCalories, activityLevel } = profile.health;

  // PRESENCE1: four separate judgements were removed from this card.
  //
  //  1. A traffic light on BMI — green for "Healthy", amber, then RED. A red
  //     number is the house's verdict on a person's body (GEA10: light and
  //     colour express atmosphere, never performance).
  //  2. "Target aligned" under kcal, rendered green UNCONDITIONALLY whenever a
  //     calorie figure existed — so it was never a finding, only reassurance
  //     that looked like one. A verdict that cannot come out the other way is
  //     not information (Core Principle 6).
  //  3. "Optimal" / "Could improve" under Activity — the second is plain
  //     deficit language about a household, in a room that does not have the
  //     standing to say it (GEA8, GEA13).
  //  4. A fabricated default: activityLevel fell through to "Moderate" when it
  //     was UNSET, so the card stated an activity level for households who had
  //     never given one (GEA17 — the presentation layer owns no fact; where the
  //     owner has nothing, the room shows honest absence).
  //
  // The measurements themselves are kept and shown plainly. BMI's category is a
  // published clinical classification of a number the household entered, not
  // THA's opinion of them, so it stays — uncoloured.
  const activityLabel =
    activityLevel === "high" ? "High" :
    activityLevel === "low" ? "Low" :
    activityLevel === "moderate" ? "Moderate" :
    null;

  return (
    <Card className="p-4 sm:p-5" data-testid="card-health-snapshot">
      <div className="flex items-center gap-2 mb-3">
        <Heart className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Health Snapshot</h3>
      </div>

      <div className="grid grid-cols-3 gap-3 text-center">
        <div data-testid="metric-bmi">
          <p className="text-2xl font-semibold text-foreground">{bmi ?? " "}</p>
          <p className="text-xs text-muted-foreground mt-0.5">BMI</p>
          <p className="text-xs font-medium text-muted-foreground">
            {bmiCategory || "Add yours"}
          </p>
        </div>
        <div data-testid="metric-calories">
          <p className="text-2xl font-semibold text-foreground">
            {dailyCalories ? dailyCalories.toLocaleString() : " "}
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">kcal / day</p>
          <p className="text-xs font-medium text-muted-foreground">
            {dailyCalories ? "Your setting" : "Add yours"}
          </p>
        </div>
        <div data-testid="metric-activity">
          <p className="text-2xl font-semibold text-foreground">{activityLabel ?? " "}</p>
          <p className="text-xs text-muted-foreground mt-0.5">Activity</p>
          <p className="text-xs font-medium text-muted-foreground">
            {activityLabel ? "Your setting" : "Add yours"}
          </p>
        </div>
      </div>
    </Card>
  );
}

function HouseholdSettings({ household, onSave }: { household: ProfileData["household"]; onSave: (prefs: any) => void }) {
  const [adults, setAdults] = useState(household.adultsCount);
  const [children, setChildren] = useState(household.childrenCount);
  const [babies, setBabies] = useState(household.babiesCount);
  const [mealMode, setMealMode] = useState(household.mealMode ?? "exact");
  const [maxExtraPrep, setMaxExtraPrep] = useState<string>(household.maxExtraPrepMinutes != null ? String(household.maxExtraPrepMinutes) : "");
  const [maxCookTime, setMaxCookTime] = useState<string>(household.maxTotalCookTime != null ? String(household.maxTotalCookTime) : "");
  const [preferLessProcessed, setPreferLessProcessed] = useState(household.preferLessProcessed ?? false);
  const [dirty, setDirty] = useState(false);
  // PX1-W0 (fnd-px-persistence-model-split): this section keeps its own dirty flag
  // and its own Save button. It now DECLARES that state, so the page can ask before
  // the household walks away from work THIS section is still holding.
  useUnsavedSection("household", dirty);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    setAdults(household.adultsCount);
    setChildren(household.childrenCount);
    setBabies(household.babiesCount);
    setMealMode(household.mealMode ?? "exact");
    setMaxExtraPrep(household.maxExtraPrepMinutes != null ? String(household.maxExtraPrepMinutes) : "");
    setMaxCookTime(household.maxTotalCookTime != null ? String(household.maxTotalCookTime) : "");
    setPreferLessProcessed(household.preferLessProcessed ?? false);
    setDirty(false);
  }, [household.adultsCount, household.childrenCount, household.babiesCount, household.mealMode, household.maxExtraPrepMinutes, household.maxTotalCookTime, household.preferLessProcessed]);

  const adjust = (setter: (v: number) => void, current: number, delta: number, min = 0) => {
    const next = Math.max(min, current + delta);
    setter(next);
    setDirty(true);
  };

  const save = () => {
    onSave({
      adultsCount: adults,
      childrenCount: children,
      babiesCount: babies,
      mealMode,
      maxExtraPrepMinutes: maxExtraPrep !== "" ? parseInt(maxExtraPrep, 10) : null,
      maxTotalCookTime: maxCookTime !== "" ? parseInt(maxCookTime, 10) : null,
      preferLessProcessed,
    });
    setDirty(false);
  };

  const hParts: string[] = [];
  if (adults > 0) hParts.push(`${adults} ${adults === 1 ? "Adult" : "Adults"}`);
  if (children > 0) hParts.push(`${children} ${children === 1 ? "Child" : "Children"}`);
  if (babies > 0) hParts.push(`${babies} ${babies === 1 ? "Baby" : "Babies"}`);
  const mealModeLabel = mealMode === "exact" ? "Same Recipe" : "Shared + Swaps";

  return (
    <>
    <Card className="p-4 sm:p-5" data-testid="card-household">
      {/* Summary row — tap to expand editing controls */}
      <button
        type="button"
        className="w-full flex items-center justify-between py-2.5 gap-3 group min-w-0"
        onClick={() => setSettingsOpen(v => !v)}
        aria-expanded={settingsOpen}
        data-testid="button-toggle-household-settings"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Home className="h-4 w-4 text-muted-foreground shrink-0" />
          <div className="text-left min-w-0">
            <p className="text-sm font-medium text-foreground truncate">{hParts.join(" · ") || "No members set"}</p>
            <p className="text-xs text-muted-foreground">{mealModeLabel}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {dirty && (
            <Button variant="default" size="sm" onClick={e => { e.stopPropagation(); save(); }} data-testid="button-save-household" className="h-7 px-2 text-xs">
              <Save className="h-3 w-3 mr-1" /> Save
            </Button>
          )}
          <ChevronDown className={`h-4 w-4 text-muted-foreground/40 transition-transform duration-200 ${settingsOpen ? "rotate-180" : ""}`} />
        </div>
      </button>

      {settingsOpen && (
        <div className="space-y-3 pt-3 mt-2 border-t border-border/40">
          <CounterRow icon={<Users className="h-4 w-4 text-muted-foreground" />} label="Adults" value={adults} onMinus={() => adjust(setAdults, adults, -1, 1)} onPlus={() => adjust(setAdults, adults, 1)} testId="counter-adults" />
          <CounterRow icon={<PersonStanding className="h-4 w-4 text-sky-500" />} label="Children" value={children} onMinus={() => adjust(setChildren, children, -1)} onPlus={() => adjust(setChildren, children, 1)} testId="counter-children" />
          <CounterRow icon={<Baby className="h-4 w-4 text-pink-500" />} label="Babies" value={babies} onMinus={() => adjust(setBabies, babies, -1)} onPlus={() => adjust(setBabies, babies, 1)} testId="counter-babies" />

          <Separator className="my-1" />

          <div>
            <p className="text-xs text-muted-foreground mb-2">Shared meal style</p>
            <div className="flex gap-2">
              {[
                { value: "exact", label: "Same recipe" },
                { value: "shared-with-swaps", label: "Shared + swaps" },
              ].map((opt) => (
                <Button
                  key={opt.value}
                  size="sm"
                  variant={mealMode === opt.value ? "default" : "outline"}
                  className="text-xs flex-1"
                  onClick={() => { setMealMode(opt.value); setDirty(true); }}
                  data-testid={`button-meal-mode-${opt.value}`}
                >
                  {mealMode === opt.value && <Check className="h-3 w-3 mr-1" />}
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex gap-3">
            <div className="flex-1">
              <Label htmlFor="input-max-extra-prep" className="text-xs text-muted-foreground">Max extra prep (min)</Label>
              <Input
                id="input-max-extra-prep"
                type="number"
                min={0}
                placeholder="-"
                value={maxExtraPrep}
                onChange={(e) => { setMaxExtraPrep(e.target.value); setDirty(true); }}
                className="mt-1 h-8 text-sm"
                data-testid="input-max-extra-prep"
              />
            </div>
            <div className="flex-1">
              <Label htmlFor="input-max-cook-time" className="text-xs text-muted-foreground">Max cook time (min)</Label>
              <Input
                id="input-max-cook-time"
                type="number"
                min={0}
                placeholder="-"
                value={maxCookTime}
                onChange={(e) => { setMaxCookTime(e.target.value); setDirty(true); }}
                className="mt-1 h-8 text-sm"
                data-testid="input-max-cook-time"
              />
            </div>
          </div>

          <div className="flex items-center justify-between">
            <Label htmlFor="prefer-less-processed" className="text-sm cursor-pointer">Prefer less processed foods</Label>
            <Switch
              id="prefer-less-processed"
              checked={preferLessProcessed}
              onCheckedChange={(v) => { setPreferLessProcessed(v); setDirty(true); }}
              data-testid="switch-prefer-less-processed"
            />
          </div>
        </div>
      )}
    </Card>

    {/* Members, relationships, dietary requirements management */}
    <HouseholdUnifiedTable />
  </>
  );
}

function CounterRow({ icon, label, value, onMinus, onPlus, testId }: {
  icon: React.ReactNode; label: string; value: number;
  onMinus: () => void; onPlus: () => void; testId: string;
}) {
  return (
    <div className="flex items-center justify-between" data-testid={testId}>
      <div className="flex items-center gap-2.5">
        {icon}
        <span className="text-sm font-medium">{label}</span>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="icon" onClick={onMinus} aria-label={`Decrease ${label.toLowerCase()}`} data-testid={`button-${testId}-minus`}>
          <Minus className="h-3.5 w-3.5" />
        </Button>
        <span className="w-8 text-center text-sm font-semibold" data-testid={`text-${testId}-value`}>{value}</span>
        <Button variant="outline" size="icon" onClick={onPlus} aria-label={`Increase ${label.toLowerCase()}`} data-testid={`button-${testId}-plus`}>
          <Plus className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

interface HouseholdData {
  id: number;
  name: string;
  inviteCode: string;
  myRole: string;
  members: { userId: number; displayName: string; role: string; status: string }[];
}

function ReportedHealthContextCard({ entries }: {
  entries: Array<{ id: string; fact: string; reportedAt: string }>;
}) {
  return (
    <Card className="p-4 sm:p-5" data-testid="card-reported-health-context">
      <div className="flex items-center gap-2 mb-2">
        <Heart className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Health information shared with Companion</h3>
      </div>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <li key={entry.id} className="text-sm text-foreground">{entry.fact}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">These are details you reported; Companion has not independently verified them.</p>
    </Card>
  );
}

function NutritionFocusCard({ entries, onSave, isSaving }: {
  entries: Array<{ id: string; focus: string; reportedAt: string }>;
  onSave: (focuses: string[]) => void;
  isSaving: boolean;
}) {
  const saved = entries.map((entry) => entry.focus);
  const [selected, setSelected] = useState<string[]>(saved);
  useEffect(() => setSelected(saved), [entries.map((entry) => `${entry.id}:${entry.focus}`).join("|")]);
  const toggle = (id: string) => setSelected((current) => current.includes(id)
    ? current.filter((focus) => focus !== id)
    : [...current, id]);
  const sameSelection = selected.length === saved.length && selected.every((focus) => saved.includes(focus));
  return (
    <Card className="p-4 sm:p-5" data-testid="card-nutrition-focuses">
      <div className="flex items-center gap-2 mb-2">
        <Sparkles className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Nutrition focuses</h3>
      </div>
      <div className="flex flex-wrap gap-2">
        {NUTRITION_FOCUS_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={selected.includes(option.id)}
            onClick={() => toggle(option.id)}
            className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${selected.includes(option.id) ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-muted/40"}`}
            data-testid={`toggle-nutrition-focus-${option.id}`}
          >
            {option.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">Food preferences to keep in mind, not medical targets.</p>
        <Button variant="default" size="sm" onClick={() => onSave(selected)} disabled={sameSelection || isSaving} data-testid="button-save-nutrition-focuses">
          {isSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : <Save className="h-3.5 w-3.5 mr-1" />}
          Save
        </Button>
      </div>
    </Card>
  );
}

export function CalorieSettings({ profile, onSave }: { profile: ProfileData; onSave: (prefs: any) => void }) {
  const prefs = profile.preferences || {};
  const [mode, setMode] = useState<"auto" | "manual">(prefs.calorieMode || "auto");
  const [manualCal, setManualCal] = useState(prefs.calorieTarget || 2000);
  const [height, setHeight] = useState(profile.health.heightCm || "");
  const [weight, setWeight] = useState(profile.health.weightKg || "");
  const [dirty, setDirty] = useState(false);
  // PX1-W0 (fnd-px-persistence-model-split): this section keeps its own dirty flag
  // and its own Save button. It now DECLARES that state, so the page can ask before
  // the household walks away from work THIS section is still holding.
  useUnsavedSection("calories", dirty);

  useEffect(() => {
    setMode(prefs.calorieMode || "auto");
    setManualCal(prefs.calorieTarget || 2000);
    setHeight(profile.health.heightCm || "");
    setWeight(profile.health.weightKg || "");
    setDirty(false);
  }, [prefs.calorieMode, prefs.calorieTarget, profile.health.heightCm, profile.health.weightKg]);

  const save = () => {
    const data: any = {
      calorieMode: mode,
      heightCm: height ? Number(height) : null,
      weightKg: weight ? Number(weight) : null,
    };
    if (mode === "manual") data.calorieTarget = manualCal;
    onSave(data);
    setDirty(false);
  };

  return (
    <Card className="p-4 sm:p-5" data-testid="card-calorie-settings">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Flame className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-medium">Nutrition Targets</h3>
        </div>
        {dirty && (
          <Button variant="default" size="sm" onClick={save} data-testid="button-save-calories">
            <Save className="h-3.5 w-3.5 mr-1" /> Save
          </Button>
        )}
      </div>

      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="input-height" className="text-xs text-muted-foreground mb-1 block">
              <Ruler className="h-3 w-3 inline mr-1" />Height (cm)
            </Label>
            <Input
              id="input-height"
              type="number"
              value={height}
              onChange={(e) => { setHeight(e.target.value); setDirty(true); }}
              placeholder="170"
              data-testid="input-height"
            />
          </div>
          <div>
            <Label htmlFor="input-weight" className="text-xs text-muted-foreground mb-1 block">
              <Scale className="h-3 w-3 inline mr-1" />Weight (kg)
            </Label>
            <Input
              id="input-weight"
              type="number"
              value={weight}
              onChange={(e) => { setWeight(e.target.value); setDirty(true); }}
              placeholder="70"
              data-testid="input-weight"
            />
          </div>
        </div>

        <Separator />

        <div>
          <Label className="text-xs text-muted-foreground mb-2 block">Daily Calories</Label>
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer" data-testid="radio-calorie-auto">
              <input
                type="radio"
                name="calorieMode"
                checked={mode === "auto"}
                onChange={() => { setMode("auto"); setDirty(true); }}
                className="accent-primary"
              />
              <span className="text-sm">No daily target</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer" data-testid="radio-calorie-manual">
              <input
                type="radio"
                name="calorieMode"
                checked={mode === "manual"}
                onChange={() => { setMode("manual"); setDirty(true); }}
                className="accent-primary"
              />
              <span className="text-sm">Set my own target</span>
            </label>
          </div>

          {mode === "manual" && (
            <div className="mt-3">
              <Input
                type="number"
                value={manualCal}
                onChange={(e) => { setManualCal(Number(e.target.value)); setDirty(true); }}
                aria-label="Daily calorie target"
                className="max-w-[140px]"
                data-testid="input-manual-calories"
              />
              <p className="text-xs text-muted-foreground mt-1">kcal per day</p>
            </div>
          )}

          {mode === "auto" && (
            <p className="text-xs text-muted-foreground mt-2" data-testid="text-calorie-estimate-unavailable">
              THA won't work a target out for you. Doing that honestly needs your age and sex, and THA doesn't hold either. Choose <span className="font-medium text-foreground">Set my own target</span> if you'd like one.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

export function GoalsPreferences({ profile, onSave, showDiet = true }: { profile: ProfileData; onSave: (data: any) => void; showDiet?: boolean }) {
  const prefs = profile.preferences || {};
  const [activity, setActivity] = useState<string>(prefs.activityLevel || profile.health.activityLevel || "moderate");
  // 2026-11-22 — a person may hold more than one simultaneous hard pattern
  // (Vegetarian AND Keto is a real, common combination). `dietPatterns` (plural)
  // is now the authoritative selection state; `profile.dietPattern` (singular)
  // only covers older responses, so it seeds the array when `dietPatterns` is absent.
  const [dietPatterns, setDietPatterns] = useState<string[]>(
    profile.dietPatterns ?? (profile.dietPattern ? [profile.dietPattern] : []),
  );
  const [dietRestrictions, setDietRestrictions] = useState<string[]>(profile.dietRestrictions ?? []);
  const [eatingSchedule, setEatingSchedule] = useState<string | null>(profile.eatingSchedule ?? null);
  const [healthGoals, setHealthGoals] = useState<string[]>(prefs.healthGoals || []);
  const [dirty, setDirty] = useState(false);
  // PX1-W0 (fnd-px-persistence-model-split): this section keeps its own dirty flag
  // and its own Save button. It now DECLARES that state, so the page can ask before
  // the household walks away from work THIS section is still holding.
  useUnsavedSection("goals", dirty);

  useEffect(() => {
    setActivity(prefs.activityLevel || profile.health.activityLevel || "moderate");
    setDietPatterns(profile.dietPatterns ?? (profile.dietPattern ? [profile.dietPattern] : []));
    setDietRestrictions(profile.dietRestrictions ?? []);
    setEatingSchedule(profile.eatingSchedule ?? null);
    setHealthGoals(prefs.healthGoals || []);
    setDirty(false);
  }, [
    prefs.activityLevel, JSON.stringify(prefs.healthGoals),
    profile.health.activityLevel,
    profile.dietPattern, JSON.stringify(profile.dietPatterns), JSON.stringify(profile.dietRestrictions), profile.eatingSchedule,
  ]);

  const toggleDietPattern = (pattern: string) => {
    setDietPatterns(prev => prev.includes(pattern) ? prev.filter(x => x !== pattern) : [...prev, pattern]);
    setDirty(true);
  };

  const toggleRestriction = (r: string) => {
    setDietRestrictions(prev => prev.includes(r) ? prev.filter(x => x !== r) : [...prev, r]);
    setDirty(true);
  };

  const toggleGoal = (g: string) => {
    setHealthGoals(prev => prev.includes(g) ? prev.filter(x => x !== g) : [...prev, g]);
    setDirty(true);
  };

  const save = () => {
    onSave({
      dietPatterns,
      dietRestrictions,
      eatingSchedule: eatingSchedule ?? null,
      preferences: { goalType: deriveGoalType(healthGoals), activityLevel: activity, healthGoals },
    });
    setDirty(false);
  };

  // Summary text for each setting row
  const cuisineSummary = dietPatterns.length > 0
    ? dietPatterns.map(p => DIET_PATTERNS.find(d => d.value === p)?.label ?? p).join(" + ")
    : "Add yours";
  // NSR1 follow-up: stored dietRestrictions mixes declared medical allergies with
  // hard dietary exclusions the canonical restriction library itself tags as "not
  // an allergen" (isDietaryExclusionOnly, defined above). Split the display only —
  // dietRestrictions itself, and what gets saved, is unchanged below.
  const trueAllergyRestrictions = dietRestrictions.filter(r => !isDietaryExclusionOnly(r));
  const dietaryExclusionRestrictions = dietRestrictions.filter(isDietaryExclusionOnly);
  const allergiesSummary = trueAllergyRestrictions.length > 0
    ? trueAllergyRestrictions.map(formatDietLabel).join(", ")
    : "Nothing noted";
  const dietaryExclusionsSummary = dietaryExclusionRestrictions.length > 0
    ? dietaryExclusionRestrictions.map(formatDietLabel).join(", ")
    : "Nothing noted";
  const scheduleSummary = (eatingSchedule && eatingSchedule !== "None")
    ? (EATING_SCHEDULES.find(s => s.value === eatingSchedule)?.label ?? eatingSchedule)
    : "Add yours";
  const activitySummary = activity === "high" ? "High" : activity === "low" ? "Low" : "Moderate";
  const goalsSummary = healthGoals.length > 0
    ? healthGoals.map(id => GOAL_OPTIONS.find(g => g.id === id)?.label).filter(Boolean).join(", ")
    : "Add yours";

  return (
    <Card className="p-4 sm:p-5" data-testid="card-goals">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2">
          <Target className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-medium">{showDiet ? "Dietary Pattern" : "Goals"}</h3>
        </div>
        {dirty && (
          <Button variant="default" size="sm" onClick={save} data-testid="button-save-goals">
            <Save className="h-3.5 w-3.5 mr-1" /> Save
          </Button>
        )}
      </div>

      <div className="divide-y divide-border/40">
        {showDiet && (
          <>
            <SettingRow label="Dietary Pattern" summary={cuisineSummary} testId="row-cuisine">
              {/* 2026-11-22 — multi-select: a person may hold more than one
                  simultaneous hard pattern (Vegetarian AND Keto is a real, common
                  combination). "None" clears every selection; any other badge
                  toggles independently of the others. */}
              <div className="flex flex-wrap gap-2 pt-1">
                <Badge
                  variant={dietPatterns.length === 0 ? "default" : "outline"}
                  role="button"
                  tabIndex={0}
                  className="cursor-pointer"
                  onClick={() => { setDietPatterns([]); setDirty(true); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      if (e.key === " ") e.preventDefault();
                      setDietPatterns([]); setDirty(true);
                    }
                  }}
                  data-testid="badge-diet-pattern-none"
                >
                  {dietPatterns.length === 0 && <Check className="h-3 w-3 mr-1" />}
                  None
                </Badge>
                {DIET_PATTERNS.map((d) => (
                  <Badge
                    key={d.value}
                    variant={dietPatterns.includes(d.value) ? "default" : "outline"}
                    role="button"
                    tabIndex={0}
                    className="cursor-pointer"
                    onClick={() => toggleDietPattern(d.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        if (e.key === " ") e.preventDefault();
                        toggleDietPattern(d.value);
                      }
                    }}
                    data-testid={`badge-diet-pattern-${d.value}`}
                  >
                    {dietPatterns.includes(d.value) && <Check className="h-3 w-3 mr-1" />}
                    {d.label}
                  </Badge>
                ))}
              </div>
            </SettingRow>

            <SettingRow label="Allergies & Intolerances" summary={allergiesSummary} testId="row-allergies">
              <div className="flex flex-wrap gap-2 pt-1">
                {ALLERGY_INTOLERANCE_OPTIONS.map((r) => (
                  <Badge
                    key={r.value}
                    variant={dietRestrictions.includes(r.value) ? "default" : "outline"}
                    role="button"
                    tabIndex={0}
                    className="cursor-pointer"
                    onClick={() => toggleRestriction(r.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        if (e.key === " ") e.preventDefault();
                        toggleRestriction(r.value);
                      }
                    }}
                    data-testid={`badge-restriction-${r.value}`}
                  >
                    {dietRestrictions.includes(r.value) && <Check className="h-3 w-3 mr-1" />}
                    {r.label}
                  </Badge>
                ))}
              </div>
            </SettingRow>

            {/* NSR1 follow-up: a stored restriction THA's canonical library tags
                "not an allergen" (e.g. meat, honey — see isDietaryExclusionOnly
                above) is shown here, visibly apart from Allergies & Intolerances,
                never inside it. Read-only: these values are edited by changing the
                Dietary Pattern above or on the household Eaters section, never here. */}
            {dietaryExclusionRestrictions.length > 0 && (
              <SettingRow label="Other Dietary Restrictions" summary={dietaryExclusionsSummary} testId="row-dietary-exclusions">
                <div className="flex flex-wrap gap-2 pt-1">
                  {dietaryExclusionRestrictions.map((r) => (
                    <Badge key={r} variant="outline" data-testid={`badge-dietary-exclusion-${r}`}>
                      {formatDietLabel(r)}
                    </Badge>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground pt-1.5">
                  Hard exclusions THA enforces as strictly as an allergy, but that are not themselves a declared medical allergy.
                </p>
              </SettingRow>
            )}

            <SettingRow label="Eating Schedule" summary={scheduleSummary} testId="row-eating-schedule">
              <div className="flex flex-wrap gap-2 pt-1">
                {EATING_SCHEDULES.map((s) => (
                  <Badge
                    key={s.value}
                    variant={(eatingSchedule ?? "None") === s.value ? "default" : "outline"}
                    role="button"
                    tabIndex={0}
                    className="cursor-pointer"
                    onClick={() => { setEatingSchedule(s.value === "None" ? null : s.value); setDirty(true); }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        if (e.key === " ") e.preventDefault();
                        setEatingSchedule(s.value === "None" ? null : s.value); setDirty(true);
                      }
                    }}
                    data-testid={`badge-schedule-${s.value}`}
                  >
                    {(eatingSchedule ?? "None") === s.value && <Check className="h-3 w-3 mr-1" />}
                    {s.label}
                  </Badge>
                ))}
              </div>
            </SettingRow>
          </>
        )}

        <SettingRow label="Activity Level" summary={activitySummary} testId="row-activity">
          <div className="flex gap-2 pt-1">
            {ACTIVITY_LEVELS.map((a) => (
              <Button
                key={a.value}
                variant={activity === a.value ? "default" : "outline"}
                size="sm"
                className="flex-1"
                onClick={() => { setActivity(a.value); setDirty(true); }}
                data-testid={`button-activity-${a.value}`}
              >
                {activity === a.value && <Check className="h-3.5 w-3.5 mr-1" />}
                {a.label}
              </Button>
            ))}
          </div>
        </SettingRow>

        <SettingRow label="Goals" summary={goalsSummary} testId="row-goals">
          <div className="flex flex-wrap gap-2 pt-1" data-testid="goals-content">
            {GOAL_OPTIONS.map((g) => {
              const Icon = g.icon;
              const selected = healthGoals.includes(g.id);
              return (
                <Badge
                  key={g.id}
                  variant={selected ? "default" : "outline"}
                  role="button"
                  tabIndex={0}
                  className="cursor-pointer flex items-center gap-1"
                  onClick={() => toggleGoal(g.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      if (e.key === " ") e.preventDefault();
                      toggleGoal(g.id);
                    }
                  }}
                  data-testid={`badge-goal-${g.id}`}
                >
                  <Icon className="h-3 w-3" />
                  {g.label}
                  {selected && <Check className="h-3 w-3 ml-0.5" />}
                </Badge>
              );
            })}
          </div>
        </SettingRow>
      </div>
    </Card>
  );
}

function ShoppingPreferences({ prefs, onSave }: { prefs: any; onSave: (prefs: any) => void }) {
  const [budget, setBudget] = useState<string>(prefs.budgetLevel || "standard");
  const [stores, setStores] = useState<string[]>(prefs.preferredStores || []);
  const [upf, setUpf] = useState<string>(prefs.upfSensitivity || "moderate");
  const [dirty, setDirty] = useState(false);
  // PX1-W0 (fnd-px-persistence-model-split): this section keeps its own dirty flag
  // and its own Save button. It now DECLARES that state, so the page can ask before
  // the household walks away from work THIS section is still holding.
  useUnsavedSection("shopping", dirty);

  useEffect(() => {
    setBudget(prefs.budgetLevel || "standard");
    setStores(prefs.preferredStores || []);
    setUpf(prefs.upfSensitivity || "moderate");
    setDirty(false);
  }, [prefs.budgetLevel, JSON.stringify(prefs.preferredStores), prefs.upfSensitivity]);

  const toggleStore = (storeId: string) => {
    setStores(prev => prev.includes(storeId) ? prev.filter(s => s !== storeId) : [...prev, storeId]);
    setDirty(true);
  };

  const save = () => {
    onSave({ budgetLevel: budget, preferredStores: stores, upfSensitivity: upf, qualityPreference: budget });
    setDirty(false);
  };

  const budgetSummary = BUDGET_OPTIONS.find(b => b.id === budget)?.label ?? "Balanced";
  const storesSummary = stores.length > 0
    ? stores.map(id => STORE_OPTIONS.find(s => s.id === id)?.label).filter(Boolean).join(", ")
    : "Add yours";
  const upfSummary = UPF_OPTIONS.find(u => u.id === upf)?.label ?? "Moderate";

  return (
    <Card className="p-4 sm:p-5" data-testid="card-shopping-prefs">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2">
          <Store className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-medium">Shopping & UPF</h3>
        </div>
        {dirty && (
          <Button variant="default" size="sm" onClick={save} data-testid="button-save-shopping">
            <Save className="h-3.5 w-3.5 mr-1" /> Save
          </Button>
        )}
      </div>

      <div className="divide-y divide-border/40">
        <SettingRow label="Budget" summary={budgetSummary} testId="row-budget">
          <div className="pt-2 grid grid-cols-2 gap-2">
            {BUDGET_OPTIONS.map((b) => (
              <Button
                key={b.id}
                variant={budget === b.id ? "default" : "outline"}
                size="sm"
                className="justify-start flex-col items-start h-auto py-2 min-w-0 overflow-hidden"
                onClick={() => { setBudget(b.id); setDirty(true); }}
                data-testid={`button-budget-${b.id}`}
              >
                <span className="flex items-center gap-1.5 w-full min-w-0">
                  {budget === b.id && <Check className="h-3.5 w-3.5 flex-shrink-0" />}
                  <span className="whitespace-normal break-words leading-tight">{b.label}</span>
                </span>
                <span className="text-[10px] font-normal opacity-70 whitespace-normal break-words leading-tight w-full">{b.desc}</span>
              </Button>
            ))}
          </div>
        </SettingRow>

        <SettingRow label="Preferred Stores" summary={storesSummary} testId="row-stores">
          <div className="pt-2 flex flex-wrap gap-2">
            {STORE_OPTIONS.map((s) => (
              <Badge
                key={s.id}
                variant={stores.includes(s.id) ? "default" : "outline"}
                role="button"
                tabIndex={0}
                className="cursor-pointer"
                onClick={() => toggleStore(s.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    if (e.key === " ") e.preventDefault();
                    toggleStore(s.id);
                  }
                }}
                data-testid={`badge-store-${s.id}`}
              >
                {stores.includes(s.id) && <Check className="h-3 w-3 mr-1" />}
                {s.label}
              </Badge>
            ))}
          </div>
        </SettingRow>

        <SettingRow label="UPF Preference" summary={upfSummary} testId="row-upf">
          {/* PRESENCE1: THA's approach to processed food used to be pushed at the
              household from a banner on their food diary. It now waits here,
              inside the row where somebody has already opened the question
              themselves. Same explanation, opposite posture: pulled, not pushed,
              and it retires no household's evening to say it. */}
          <div className="pt-2">
            <UPFInfoModal
              trigger={
                <span
                  className="text-xs text-muted-foreground underline underline-offset-2 cursor-pointer hover:text-foreground transition-colors"
                  data-testid="link-upf-approach"
                >
                  How THA thinks about processed food
                </span>
              }
            />
          </div>
          <div className="pt-2 grid grid-cols-3 gap-2">
            {UPF_OPTIONS.map((u) => {
              const Icon = u.icon;
              return (
                <Button
                  key={u.id}
                  variant={upf === u.id ? "default" : "outline"}
                  size="sm"
                  className="flex-col items-center h-auto py-2.5 px-2 gap-1 min-w-0 overflow-hidden"
                  onClick={() => { setUpf(u.id); setDirty(true); }}
                  data-testid={`button-upf-${u.id}`}
                >
                  <Icon className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="text-[10px] font-medium leading-tight text-center break-words whitespace-normal w-full line-clamp-2">{u.label}</span>
                  {upf === u.id && <Check className="h-3 w-3 flex-shrink-0" />}
                </Button>
              );
            })}
          </div>
        </SettingRow>
      </div>
    </Card>
  );
}
/**
 * BUS1 — the Help & Contact section.
 *
 * WHAT THIS REPLACED: two `mailto:` links, which were the entire support surface
 * of the product. They are kept — writing an email is still the right answer for
 * some people, and removing a working door to replace it with a form would be a
 * downgrade dressed as a feature — but they are no longer the only option, and
 * they no longer carry a second hardcoded copy of the addresses.
 *
 * The two hardcoded fallback strings that used to sit here were the second owner
 * of a fact whose first owner is shared/legal/company-profile.ts (Principle 2).
 * `/api/config` now serves those values FROM that owner, so this surface reads
 * them and holds none. If the config request fails, the mailto links are simply
 * not rendered — an honest absence rather than an address this file invented.
 */
function ContactSection() {
  const { data: config } = useQuery<{ supportEmail?: string; suggestionsEmail?: string }>({
    queryKey: ["/api/config"],
  });

  const support = config?.supportEmail;
  const suggestions = config?.suggestionsEmail;

  return (
    <Card className="p-4 sm:p-5" data-testid="card-contact">
      <div className="flex items-center gap-2 mb-3">
        <LifeBuoy className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Help and contact</h3>
      </div>
      <div className="space-y-2">
        <Link
          href="/help"
          className="flex items-center justify-between gap-3 rounded-md py-2 text-sm transition-colors hover:text-primary"
          data-testid="link-help-centre"
        >
          <span>Help Centre</span>
          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
        </Link>
        <Separator />
        <Link
          href="/contact"
          className="flex items-center justify-between gap-3 rounded-md py-2 text-sm transition-colors hover:text-primary"
          data-testid="link-contact-us"
        >
          <span>Contact us, report a problem, or suggest an idea</span>
          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
        </Link>

        {(support || suggestions) && (
          <>
            <Separator />
            <p className="pt-1 text-xs text-muted-foreground">Or write to us directly:</p>
            {support && (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="text-sm text-muted-foreground shrink-0">Support</span>
                <a
                  href={`mailto:${support}`}
                  className="text-sm text-primary hover:underline font-medium break-all"
                  data-testid="link-support-email"
                >
                  {support}
                </a>
              </div>
            )}
            {suggestions && (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="text-sm text-muted-foreground shrink-0">Suggestions</span>
                <a
                  href={`mailto:${suggestions}`}
                  className="text-sm text-primary hover:underline font-medium break-all"
                  data-testid="link-suggestions-email"
                >
                  {suggestions}
                </a>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

/**
 * BUS1 — the door to Privacy Settings.
 *
 * Placed beside Contact rather than inside Account Settings, and never behind a
 * "danger zone" heading. A person's data rights are ordinary, not dangerous, and
 * styling them as a hazard is how products discourage their use.
 */
function PrivacySection() {
  return (
    <Card className="p-4 sm:p-5" data-testid="card-privacy">
      <div className="flex items-center gap-2 mb-3">
        <ShieldCheck className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Privacy and your data</h3>
      </div>
      <div className="space-y-2">
        <Link
          href="/privacy-settings"
          className="flex items-center justify-between gap-3 rounded-md py-2 text-sm transition-colors hover:text-primary"
          data-testid="link-privacy-settings"
        >
          <span>Download your data, correct it, or delete your account</span>
          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
        </Link>
        <Separator />
        <Link
          href="/legal"
          className="flex items-center justify-between gap-3 rounded-md py-2 text-sm transition-colors hover:text-primary"
          data-testid="link-legal-policies"
        >
          <span>Privacy Policy, Terms and Cookies</span>
          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
        </Link>
      </div>
    </Card>
  );
}

function MealPlanSection() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);

  const handleLoad = async () => {
    setLoading(true);
    try {
      const defaultRes = await fetch("/api/plan-templates/default");
      if (!defaultRes.ok) throw new Error("No default template found");
      const { id } = await defaultRes.json();
      const applyRes = await fetch(`/api/plan-templates/${id}/apply?mode=replace`, { method: "POST" });
      if (!applyRes.ok) throw new Error("We couldn't apply that template.");
      const data = await applyRes.json();
      toast({
        title: "Plan loaded!",
        description: `${data.createdCount + data.updatedCount} meals added to your planner.`,
      });
    } catch (err: any) {
      // PX1-W0 (fnd-px-technical-errors-to-household): forwarded the raw response body.
      console.error("[profile:load-plan]", err);
      toast({ title: "Couldn't load that plan", description: "Your planner is unchanged. Please try again.", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card className="p-4 sm:p-5" data-testid="card-meal-plan">
      <div className="flex items-center gap-2 mb-3">
        <Sparkles className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Meal Plan</h3>
      </div>
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Load a ready-made 6-week family dinner plan covering all six weeks of your planner. This replaces any dinners currently in your planner.
        </p>
        <Button variant="default"
          onClick={handleLoad}
          disabled={loading}
          className="w-full whitespace-normal h-auto py-3"
          data-testid="button-load-family-plan-profile"
        >
          {loading
            ? <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            : <Sparkles className="h-4 w-4 mr-2" />}
          Load The Healthy Apples Family 6-Week Meal Plan
        </Button>
      </div>
    </Card>
  );
}

function FeatureToggles({ prefs, onToggle }: { prefs: any; onToggle: (field: string, value: boolean) => void }) {
  const toggles = [
    { key: "eliteTrackingEnabled", label: "The Healthy Apples Health Score tracking", icon: Apple, default: true },
    { key: "soundEnabled", label: "Sound effects", icon: Volume2, default: true },
    { key: "barcodeScannerEnabled", label: "Barcode scanner", icon: Scan, default: true },
  ];

  return (
    <Card className="p-4 sm:p-5" data-testid="card-feature-toggles">
      <div className="flex items-center gap-2 mb-3">
        <Settings className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Features</h3>
      </div>

      <div className="space-y-3">
        {toggles.map((t) => {
          const Icon = t.icon;
          const isOn = prefs[t.key] !== undefined ? prefs[t.key] : t.default;
          return (
            <div key={t.key} className="flex items-center justify-between gap-3" data-testid={`toggle-${t.key}`}>
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
                <label htmlFor={`feature-toggle-${t.key}`} className="text-sm leading-snug">{t.label}</label>
              </div>
              <Switch
                id={`feature-toggle-${t.key}`}
                checked={isOn}
                onCheckedChange={(v) => onToggle(t.key, v)}
                data-testid={`switch-${t.key}`}
                className="shrink-0"
              />
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/**
 * CP2 — the Companion voice picker.
 *
 * The list, the display names and the descriptions all come from
 * `shared/companion-personality.ts`, the one closed set shared verbatim with
 * the server's Personality Registry. This component holds no second list, and
 * it never renders a voice's phrasing — the registry owns every word the
 * Companion says, and the Behaviour Engine is the only thing allowed to say it.
 *
 * Choosing a voice changes HOW the Companion speaks, never what it knows, what
 * it can do, or what it will ask you to confirm (INT21 §5.2). The copy below
 * says so, because a user who believed otherwise would be misled.
 */
function CompanionVoiceSettings({
  prefs,
  onSelect,
}: {
  prefs: any;
  onSelect: (personalityId: PersonalityId) => void;
}) {
  const selected: PersonalityId = normalizePersonalityId(prefs?.companionPersonality);

  return (
    <Card className="p-4 sm:p-5" data-testid="card-companion-voice">
      <div className="flex items-center gap-2 mb-1">
        <MessageSquare className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Companion voice</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        Changes how Apple talks to you. Same answers, same data, same checks before anything changes.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {PERSONALITY_IDS.map((id) => {
          const display = PERSONALITY_DISPLAY[id];
          const isSelected = id === selected;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelect(id)}
              aria-pressed={isSelected}
              className={cn(
                "text-left rounded-lg border p-3 transition-colors",
                isSelected
                  ? "border-primary bg-primary/5"
                  : "border-border/60 hover:bg-muted/50",
              )}
              data-testid={`button-companion-voice-${id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{display.displayName}</span>
                {isSelected && <Check className="h-4 w-4 text-primary shrink-0" />}
              </div>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug">
                {display.description}
              </p>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

/**
 * 2026-12-01 (owner-reported) — the "Remember my choice" setting behind the
 * recipe-edit Save prompt (client/src/pages/meal-detail-page.tsx). Lives in
 * its own small table-backed setting (not the generic `prefs` object this
 * page's other sections share) because it is written from two different
 * places — the prompt's checkbox, and this page — and a dedicated
 * GET/PATCH pair (/api/user/meal-edit-settings) keeps both honest about the
 * one real value, the same pattern this app already uses for planner/
 * intelligence settings.
 */
const SAVE_BEHAVIOR_OPTIONS: Array<{ id: "ask" | "overwrite" | "save-as"; label: string; description: string }> = [
  { id: "ask", label: "Always ask", description: "Shows the choice every time you save an edited recipe." },
  { id: "overwrite", label: "Always overwrite", description: "Updates the recipe everywhere it's used, including other weeks you've already planned it, no prompt." },
  { id: "save-as", label: "Always save as new", description: "Keeps the original untouched and creates a new copy, no prompt." },
];

function MealEditSaveSettings() {
  const queryClient = useQueryClient();
  const { data } = useQuery<{ saveBehavior: "ask" | "overwrite" | "save-as" }>({
    queryKey: ["/api/user/meal-edit-settings"],
    queryFn: async () => {
      const res = await fetch("/api/user/meal-edit-settings", { credentials: "include" });
      if (!res.ok) return { saveBehavior: "ask" as const };
      return res.json();
    },
  });
  const selected = data?.saveBehavior ?? "ask";

  const saveBehaviorMutation = useMutation({
    mutationFn: async (saveBehavior: "ask" | "overwrite" | "save-as") => {
      await apiRequest('PATCH', "/api/user/meal-edit-settings", { saveBehavior });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/user/meal-edit-settings"] });
    },
  });

  return (
    <Card className="p-4 sm:p-5" data-testid="card-meal-edit-save-settings">
      <div className="flex items-center gap-2 mb-1">
        <Save className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Saving an edited recipe</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        When you edit a recipe you own and hit Save, THA can ask what you want each time, or always do the same thing.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {SAVE_BEHAVIOR_OPTIONS.map((option) => {
          const isSelected = option.id === selected;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => saveBehaviorMutation.mutate(option.id)}
              aria-pressed={isSelected}
              className={cn(
                "text-left rounded-lg border p-3 transition-colors",
                isSelected
                  ? "border-primary bg-primary/5"
                  : "border-border/60 hover:bg-muted/50",
              )}
              data-testid={`button-save-behavior-${option.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{option.label}</span>
                {isSelected && <Check className="h-4 w-4 text-primary shrink-0" />}
              </div>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug">
                {option.description}
              </p>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

function AccountSettings({ profile }: { profile: ProfileData }) {
  const { logout } = useUser();
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwState, setPwState] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [pwError, setPwError] = useState("");
  const [showPrefsConfirm, setShowPrefsConfirm] = useState(false);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError("");
    if (newPassword !== confirmPassword) {
      setPwError("New passwords don't match.");
      return;
    }
    if (newPassword.length < 6) {
      setPwError("New password must be at least 6 characters.");
      return;
    }
    setPwState("loading");
    try {
      const res = await fetch("/api/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPwError(data.message || "That didn't go through — please try again.");
        setPwState("error");
      } else {
        setPwState("success");
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setShowChangePassword(false);
        toast({ title: "Password changed" });
      }
    } catch {
      setPwError("That didn't go through — please try again.");
      setPwState("error");
    }
  };

  return (
    <Card className="p-4 sm:p-5" data-testid="card-account">
      <div className="flex items-center gap-2 mb-3">
        <Shield className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Account</h3>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between min-w-0">
          <div className="min-w-0">
            <p className="text-sm font-medium">Email / Username</p>
            <p className="text-xs text-muted-foreground break-all">{profile.username}</p>
          </div>
        </div>

        <Separator />

        <div className="flex items-center justify-between">
          <p className="text-sm font-medium">Measurement system</p>
          <Badge variant="outline">{profile.measurementPreference === "metric" ? "Metric" : "Imperial"}</Badge>
        </div>

        {profile.isBetaUser && (
          <>
            <Separator />
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">Beta Access</p>
              <Badge className="bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30">Active</Badge>
            </div>
          </>
        )}

        {(profile as any).role === "admin" && (
          <>
            <Separator />
            <div className="flex items-center justify-between" data-testid="row-role">
              <p className="text-sm font-medium">Role</p>
              <Badge className="bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/30" data-testid="badge-role">Admin</Badge>
            </div>
          </>
        )}

        <Separator />
        <div className="flex items-center justify-between" data-testid="row-subscription">
          <p className="text-sm font-medium">Subscription</p>
          {(profile as any).hasPremiumAccess ? (
            <Badge className="bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/30" data-testid="badge-subscription-premium">Premium Active</Badge>
          ) : (
            <Badge variant="outline" className="text-muted-foreground" data-testid="badge-subscription-free">Free</Badge>
          )}
        </div>

        <Separator />

        {!showChangePassword ? (
          <Button
            variant="outline"
            className="w-full"
            onClick={() => { setShowChangePassword(true); setPwState("idle"); setPwError(""); }}
            data-testid="button-show-change-password"
          >
            Change Password
          </Button>
        ) : (
          <form onSubmit={handleChangePassword} className="space-y-3" data-testid="form-change-password">
            <p className="text-sm font-medium">Change Password</p>
            {pwError && (
              <p className="text-xs text-destructive" data-testid="text-pw-error">{pwError}</p>
            )}
            <div className="space-y-1">
              <Label htmlFor="current-password" className="text-xs">Current password</Label>
              <Input
                id="current-password"
                type="password"
                placeholder="Your current password"
                value={currentPassword}
                onChange={e => setCurrentPassword(e.target.value)}
                required
                data-testid="input-current-password"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="new-password-profile" className="text-xs">New password</Label>
              <Input
                id="new-password-profile"
                type="password"
                placeholder="At least 6 characters"
                value={newPassword}
                onChange={e => setNewPassword(e.target.value)}
                required
                data-testid="input-new-password-profile"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-password-profile" className="text-xs">Confirm new password</Label>
              <Input
                id="confirm-password-profile"
                type="password"
                placeholder="Repeat new password"
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                required
                data-testid="input-confirm-password-profile"
              />
            </div>
            <div className="flex gap-2">
              <Button variant="default"
                type="submit"
                size="sm"
                className="flex-1"
                disabled={pwState === "loading"}
                data-testid="button-update-password"
              >
                {pwState === "loading" ? "Updating…" : "Update Password"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => { setShowChangePassword(false); setPwError(""); setPwState("idle"); setCurrentPassword(""); setNewPassword(""); setConfirmPassword(""); }}
                data-testid="button-cancel-change-password"
              >
                Cancel
              </Button>
            </div>
          </form>
        )}

        <Separator />

        <Button
          variant="outline"
          className="w-full"
          onClick={() => setShowPrefsConfirm(true)}
          data-testid="button-update-preferences"
        >
          <RefreshCw className="h-4 w-4 mr-2" />
          Update my preferences
        </Button>

        <Separator />

        <Button
          variant="outline"
          className="w-full text-destructive"
          onClick={() => logout()}
          data-testid="button-logout-profile"
        >
          Sign out
        </Button>
      </div>

      <Dialog open={showPrefsConfirm} onOpenChange={setShowPrefsConfirm}>
        <DialogContent className="sm:max-w-sm" data-testid="dialog-update-preferences">
          <DialogHeader>
            <DialogTitle>Update your preferences?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground mt-1">
                <p>You'll go back through your setup questions so you can review or change your food and shopping preferences.</p>
                <p>Your current answers will be reused where available.</p>
                <p>No unrelated account data will be removed.</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => setShowPrefsConfirm(false)}
              data-testid="button-cancel-update-preferences"
            >
              Cancel
            </Button>
            <Button variant="default"
              onClick={() => {
                setShowPrefsConfirm(false);
                setLocation("/onboarding");
              }}
              data-testid="button-confirm-update-preferences"
            >
              Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/**
 * 2026-11-21 (household relations): Inline relationship editor for family members.
 * Lets users set relationships (spouse, child, etc.) for each household member,
 * enabling Companion to understand natural-language queries like "what can't my wife eat?"
 */
function HouseholdMembersRelationships() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [changes, setChanges] = useState<Record<number, string | null>>({});

  type RelationshipLabel = "owner" | "spouse" | "child" | "parent" | "sibling" | "other" | null;
  const RELATIONSHIP_LABELS: Array<{ value: RelationshipLabel; label: string }> = [
    { value: null, label: "Not specified" },
    { value: "owner", label: "Me (Account owner)" },
    { value: "spouse", label: "Spouse / Partner" },
    { value: "child", label: "Child" },
    { value: "parent", label: "Parent" },
    { value: "sibling", label: "Sibling" },
    { value: "other", label: "Other family member" },
  ];

  const { data: household, isLoading } = useQuery({
    queryKey: ["/api/household"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/household");
      return response.json() as Promise<{
        id: number;
        name: string;
        members: Array<{
          id: number;
          userId: number;
          displayName: string;
          role: string;
          relationshipLabel: RelationshipLabel;
          dietTypes: string[];
          hardRestrictions: string[];
        }>;
      }>;
    },
  });

  const updateRelationshipMutation = useMutation({
    mutationFn: async ({ memberId, relationshipLabel }: { memberId: number; relationshipLabel: RelationshipLabel }) => {
      return apiRequest("PATCH", `/api/household/member/${memberId}/relationship`, { relationshipLabel });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/household"] });
      setChanges({});
      toast({
        title: "Success",
        description: "Relationship updated",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update",
        variant: "destructive",
      });
    },
  });

  const handleRelationshipChange = (memberId: number, value: RelationshipLabel) => {
    setChanges(prev => ({ ...prev, [memberId]: value }));
  };

  const handleSaveChanges = async () => {
    for (const [memberId, relationshipLabel] of Object.entries(changes)) {
      await updateRelationshipMutation.mutateAsync({
        memberId: parseInt(memberId, 10),
        relationshipLabel: relationshipLabel as RelationshipLabel,
      });
    }
  };

  if (isLoading || !household || household.members.length === 0) return null;

  const hasChanges = Object.keys(changes).length > 0;

  return (
    <Card className="p-4 sm:p-5">
      <div className="space-y-3">
        <div className="flex items-start gap-2 mb-4">
          <AlertCircle className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" />
          <div className="text-xs text-muted-foreground">
            <p className="font-medium text-gray-900">Tag family members</p>
            <p className="text-gray-600 mt-0.5">Help Companion understand "what can't my wife eat?" by marking relationships</p>
          </div>
        </div>

        <div className="space-y-2">
          {household.members.map(member => {
            const selectedRelationship = changes[member.id] ?? member.relationshipLabel;
            const isChanged = changes[member.id] !== undefined;

            return (
              <div key={member.id} className={`flex items-center gap-3 p-2 rounded-lg ${isChanged ? "bg-blue-50" : ""}`}>
                <Avatar className="w-8 h-8">
                  <AvatarFallback className="text-xs">
                    {member.displayName.charAt(0).toUpperCase()}
                  </AvatarFallback>
                </Avatar>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{member.displayName}</p>
                  {((member.dietTypes?.length ?? 0) > 0 || (member.hardRestrictions?.length ?? 0) > 0) && (
                    <div className="flex gap-1 mt-0.5 flex-wrap">
                      {(member.dietTypes ?? []).map(dt => (
                        <Badge key={dt} variant="secondary" className="text-xs">
                          {dt}
                        </Badge>
                      ))}
                      {(member.hardRestrictions ?? []).map(hr => (
                        <Badge key={hr} variant="destructive" className="text-xs">
                          {hr}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
                <Select
                  value={selectedRelationship ?? ""}
                  onValueChange={(value: string) => {
                    const val = value === "" ? null : (value as RelationshipLabel);
                    handleRelationshipChange(member.id, val);
                  }}
                >
                  <SelectTrigger className="w-32 h-8">
                    <SelectValue placeholder="Select" />
                  </SelectTrigger>
                  <SelectContent>
                    {RELATIONSHIP_LABELS.map(opt => (
                      <SelectItem
                        key={opt.value ?? "_null_"}
                        value={opt.value ?? "_null_"}
                      >
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>

        {hasChanges && (
          <div className="flex gap-2 pt-2 border-t">
            <Button
              onClick={handleSaveChanges}
              disabled={updateRelationshipMutation.isPending}
              variant="default"
              size="sm"
            >
              {updateRelationshipMutation.isPending ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Save className="w-3 h-3" />
              )}
              <span className="ml-1">Save</span>
            </Button>
            <Button
              variant="outline"
              onClick={() => setChanges({})}
              size="sm"
            >
              Discard
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
