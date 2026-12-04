import { Fragment, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient as qc } from "@/lib/queryClient";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Users, Plus, Pencil, Trash2, Copy, Loader2, Check, X } from "lucide-react";
import type { HouseholdEaterCategory } from "@shared/household-eater";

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

const CATEGORY_GROUPS: Array<{ key: HouseholdEaterCategory; label: string }> = [
  { key: "adult", label: "Adults" },
  { key: "child", label: "Children" },
  { key: "baby", label: "Babies" },
  { key: "unspecified", label: "Unspecified" },
];

interface HouseholdMember {
  /** household_members.id — null for a no-account eater, which has no membership row. */
  id: number | null;
  userId: number | null;
  /** household_eaters.id — the fact owner for age/DOB; present for every row. */
  eaterId: number | null;
  displayName: string;
  role: string;
  relationshipLabel: RelationshipLabel;
  dietTypes: string[];
  hardRestrictions: string[];
  dateOfBirth: string | null;
  ageYears: number | null;
  manualCategory: "adult" | "child" | "baby" | null;
  category: HouseholdEaterCategory;
}

interface HouseholdData {
  id: number;
  name: string;
  inviteCode: string;
  myRole: string;
  members: HouseholdMember[];
}

interface AgeFieldChange {
  dateOfBirth?: string | null;
  ageYears?: number | null;
}

export function HouseholdUnifiedTable() {
  const { toast } = useToast();
  const [changes, setChanges] = useState<Record<number, RelationshipLabel>>({});
  const [ageChanges, setAgeChanges] = useState<Record<number, AgeFieldChange>>({});
  const [ageInputMode, setAgeInputMode] = useState<Record<number, "dob" | "age">>({});
  const [editingName, setEditingName] = useState(false);
  const [newName, setNewName] = useState("");
  const [showAddMember, setShowAddMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [showJoinDialog, setShowJoinDialog] = useState(false);

  const { data: household, isLoading } = useQuery<HouseholdData>({
    queryKey: ["/api/household"],
  });

  // Household-member-age (decision record, docs/investigations/house/
  // MEMBER_CATEGORY_DATA_OWNER_PROPOSAL_20261121.md) is opt-in: the age/DOB
  // input stays hidden behind this consent until explicitly granted.
  const { data: privacySummary } = useQuery<{ consents: Array<{ consentType: string; granted: boolean }> }>({
    queryKey: ["/api/privacy/summary"],
  });
  const ageConsentGranted = Boolean(
    privacySummary?.consents.find(c => c.consentType === "household-member-age")?.granted,
  );

  const grantAgeConsentMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/privacy/consents", { consentType: "household-member-age", granted: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["/api/privacy/summary"] }),
    onError: (err: any) => toast({
      variant: "destructive",
      title: "Couldn't turn that on",
      description: err?.message || "Try again in a moment.",
    }),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["/api/household"] });

  const updateRelationshipMutation = useMutation({
    mutationFn: async ({ memberId, relationshipLabel }: { memberId: number; relationshipLabel: RelationshipLabel }) => {
      return apiRequest("PATCH", `/api/household/member/${memberId}/relationship`, { relationshipLabel });
    },
    onSuccess: () => {
      invalidate();
      setChanges({});
      toast({ title: "Relationship updated" });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update",
        variant: "destructive",
      });
    },
  });

  const updateAgeMutation = useMutation({
    mutationFn: async ({ eaterId, change }: { eaterId: number; change: AgeFieldChange }) => {
      return apiRequest("PATCH", `/api/household/eaters/${eaterId}`, change);
    },
    onSuccess: () => {
      invalidate();
      setAgeChanges({});
      toast({ title: "Age updated" });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update",
        variant: "destructive",
      });
    },
  });

  const renameMutation = useMutation({
    mutationFn: (name: string) => apiRequest("PATCH", "/api/household", { name }),
    onSuccess: () => {
      toast({ title: "Household renamed" });
      setEditingName(false);
      invalidate();
    },
    onError: (err: any) => toast({
      variant: "destructive",
      title: "Couldn't rename",
      description: err?.message || "Try again in a moment.",
    }),
  });

  const addMemberMutation = useMutation({
    mutationFn: (body: { displayName: string; defaultDietTypes: string[]; hardRestrictions: string[] }) =>
      apiRequest("POST", "/api/household/eaters", body),
    onSuccess: () => {
      toast({ title: "Member added" });
      setNewMemberName("");
      setShowAddMember(false);
      invalidate();
    },
    onError: (err: any) => toast({
      variant: "destructive",
      title: "Could not add member",
      description: err?.message || "Try again.",
    }),
  });

  const joinMutation = useMutation({
    mutationFn: (inviteCode: string) => apiRequest("POST", "/api/household/join", { inviteCode }),
    onSuccess: () => {
      toast({ title: "Joined household" });
      setJoinCode("");
      setShowJoinDialog(false);
      invalidate();
    },
    onError: (err: any) => toast({
      variant: "destructive",
      title: "Could not join",
      description: err?.message || "Invalid invite code.",
    }),
  });

  const removeMemberMutation = useMutation({
    mutationFn: (userId: number) => apiRequest("DELETE", `/api/household/members/${userId}`),
    onSuccess: () => {
      toast({ title: "Member removed" });
      invalidate();
    },
    onError: (err: any) => toast({
      variant: "destructive",
      title: "Could not remove member",
      description: err?.message || "Try again.",
    }),
  });

  const copyInviteCode = () => {
    if (!household) return;
    navigator.clipboard.writeText(household.inviteCode).then(() => {
      toast({ title: "Invite code copied", description: household.inviteCode });
    });
  };

  const handleSaveRelationships = async () => {
    for (const [memberId, relationshipLabel] of Object.entries(changes)) {
      await updateRelationshipMutation.mutateAsync({
        memberId: parseInt(memberId, 10),
        relationshipLabel: relationshipLabel as RelationshipLabel,
      });
    }
    for (const [eaterId, change] of Object.entries(ageChanges)) {
      await updateAgeMutation.mutateAsync({ eaterId: parseInt(eaterId, 10), change });
    }
  };

  const handleAddMember = () => {
    if (!newMemberName.trim()) {
      toast({
        variant: "destructive",
        title: "Name required",
        description: "Please enter a member name.",
      });
      return;
    }
    addMemberMutation.mutate({
      displayName: newMemberName.trim(),
      defaultDietTypes: [],
      hardRestrictions: [],
    });
  };

  if (isLoading || !household) return null;

  const isOwner = household.myRole === "owner";
  const hasChanges = Object.keys(changes).length > 0 || Object.keys(ageChanges).length > 0;
  const isSaving = updateRelationshipMutation.isPending || updateAgeMutation.isPending;

  const groupedMembers = CATEGORY_GROUPS.map(group => ({
    ...group,
    members: household.members.filter(m => m.category === group.key),
  })).filter(group => group.members.length > 0);
  // Fallback: if every row is somehow missing a category entirely (e.g. a stale
  // cached response from before this field existed), still render something.
  const rowsToRender = groupedMembers.length > 0
    ? groupedMembers
    : [{ key: "unspecified" as const, label: "Members", members: household.members }];

  return (
    <div className="space-y-6">
      {/* Header with household name */}
      <Card className="p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-muted-foreground" />
            {editingName && isOwner ? (
              <div className="flex gap-2 items-center flex-1">
                <Input
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  className="h-8 text-sm max-w-xs"
                  placeholder="Household name"
                  onKeyDown={e => {
                    if (e.key === "Enter") renameMutation.mutate(newName.trim());
                    if (e.key === "Escape") setEditingName(false);
                  }}
                />
                <Button
                  size="sm"
                  onClick={() => renameMutation.mutate(newName.trim())}
                  disabled={renameMutation.isPending || !newName.trim()}
                >
                  {renameMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditingName(false)}>
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium">{household.name}</h3>
                {isOwner && (
                  <button
                    className="text-muted-foreground hover:text-foreground transition-colors"
                    onClick={() => {
                      setNewName(household.name);
                      setEditingName(true);
                    }}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
          <Badge variant="secondary" className="text-xs capitalize">{household.myRole}</Badge>
        </div>

        {/* Invite code */}
        {isOwner && (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Invite code</p>
            <div className="flex items-center gap-2">
              <code className="bg-muted px-3 py-1.5 rounded text-sm font-mono tracking-wider min-w-0 flex-1 break-all">
                {household.inviteCode}
              </code>
              <Button size="sm" variant="outline" onClick={copyInviteCode}>
                <Copy className="h-3.5 w-3.5 mr-1" /> Copy
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Members Table */}
      <Card className="p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium">Members</h3>
          {!isOwner && (
            <Button size="sm" variant="outline" onClick={() => setShowJoinDialog(true)}>
              <Plus className="h-3.5 w-3.5 mr-1" /> Join household
            </Button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className="text-left py-2 px-2 font-medium text-muted-foreground">Name</th>
                <th className="text-left py-2 px-2 font-medium text-muted-foreground">Relationship</th>
                <th className="text-left py-2 px-2 font-medium text-muted-foreground">Age</th>
                <th className="text-left py-2 px-2 font-medium text-muted-foreground">Diet & Restrictions</th>
                <th className="text-left py-2 px-2 font-medium text-muted-foreground">Role</th>
                {isOwner && <th className="text-left py-2 px-2 font-medium text-muted-foreground">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rowsToRender.map(group => (
                <Fragment key={group.key}>
                  <tr className="border-b bg-muted/30">
                    <td colSpan={isOwner ? 6 : 5} className="py-1.5 px-2 text-xs font-medium text-muted-foreground">
                      {group.label}
                    </td>
                  </tr>
                  {group.members.map(member => {
                    const rowKey = member.id != null ? `m-${member.id}` : `e-${member.eaterId}`;
                    const selectedRelationship = member.id != null ? (changes[member.id] ?? member.relationshipLabel) : null;
                    const isRelationshipChanged = member.id != null && changes[member.id] !== undefined;
                    const eaterId = member.eaterId;
                    const pendingAge = eaterId != null ? ageChanges[eaterId] : undefined;
                    const isAgeChanged = pendingAge !== undefined;
                    const effectiveDob = pendingAge && "dateOfBirth" in pendingAge ? pendingAge.dateOfBirth ?? "" : member.dateOfBirth ?? "";
                    const effectiveAgeYears = pendingAge && "ageYears" in pendingAge ? pendingAge.ageYears ?? "" : member.ageYears ?? "";
                    const mode = ageInputMode[eaterId ?? -1] ?? (member.dateOfBirth ? "dob" : "age");

                    return (
                      <tr key={rowKey} className={`border-b transition-colors ${isRelationshipChanged || isAgeChanged ? "bg-blue-50" : ""}`}>
                        <td className="py-3 px-2">
                          <div className="flex items-center gap-2">
                            <Avatar className="h-7 w-7">
                              <AvatarFallback className="text-xs">
                                {(member.displayName || `User ${member.userId}`).charAt(0).toUpperCase()}
                              </AvatarFallback>
                            </Avatar>
                            <span className="font-medium truncate">{member.displayName || `User ${member.userId}`}</span>
                          </div>
                        </td>
                        <td className="py-3 px-2">
                          {member.id != null ? (
                            <Select
                              value={selectedRelationship ?? ""}
                              onValueChange={(value: string) => {
                                const val = value === "" ? null : (value as RelationshipLabel);
                                setChanges(prev => ({ ...prev, [member.id as number]: val }));
                              }}
                            >
                              <SelectTrigger className="w-32 h-8">
                                <SelectValue placeholder="Select" />
                              </SelectTrigger>
                              <SelectContent>
                                {RELATIONSHIP_LABELS.map(opt => (
                                  <SelectItem key={opt.value ?? "_null_"} value={opt.value ?? "_null_"}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <span className="text-xs text-muted-foreground">No account</span>
                          )}
                        </td>
                        <td className="py-3 px-2">
                          {eaterId == null ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : !ageConsentGranted ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-xs"
                              onClick={() => grantAgeConsentMutation.mutate()}
                              disabled={grantAgeConsentMutation.isPending}
                            >
                              {grantAgeConsentMutation.isPending ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : null}
                              Turn on age tracking
                            </Button>
                          ) : (
                            <div className="flex items-center gap-1">
                              <Select
                                value={mode}
                                onValueChange={(value: string) => setAgeInputMode(prev => ({ ...prev, [eaterId]: value as "dob" | "age" }))}
                              >
                                <SelectTrigger className="w-20 h-8 text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="dob">DOB</SelectItem>
                                  <SelectItem value="age">Age</SelectItem>
                                </SelectContent>
                              </Select>
                              {mode === "dob" ? (
                                <Input
                                  type="date"
                                  value={effectiveDob}
                                  onChange={e => setAgeChanges(prev => ({ ...prev, [eaterId]: { dateOfBirth: e.target.value || null } }))}
                                  className="h-8 w-36 text-xs"
                                  aria-label={`${member.displayName}: date of birth`}
                                />
                              ) : (
                                <Input
                                  type="number"
                                  min={0}
                                  max={130}
                                  value={effectiveAgeYears}
                                  onChange={e => setAgeChanges(prev => ({ ...prev, [eaterId]: { ageYears: e.target.value === "" ? null : Number(e.target.value) } }))}
                                  className="h-8 w-16 text-xs"
                                  aria-label={`${member.displayName}: age in years`}
                                />
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-2">
                          <div className="flex flex-wrap gap-1">
                            {member.dietTypes.map(dt => (
                              <Badge key={dt} variant="secondary" className="text-xs">
                                {dt}
                              </Badge>
                            ))}
                            {member.hardRestrictions.map(hr => (
                              <Badge key={hr} variant="destructive" className="text-xs">
                                {hr}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="py-3 px-2">
                          <Badge variant={member.role === "owner" ? "default" : "secondary"} className="text-xs capitalize">
                            {member.role}
                          </Badge>
                        </td>
                        {isOwner && (
                          <td className="py-3 px-2">
                            {member.userId != null && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-destructive hover:text-destructive"
                                onClick={() => removeMemberMutation.mutate(member.userId as number)}
                                disabled={removeMemberMutation.isPending}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>

        {/* Save changes button */}
        {hasChanges && (
          <div className="flex gap-2 pt-2 border-t">
            <Button
              onClick={handleSaveRelationships}
              disabled={isSaving}
              variant="default"
              size="sm"
            >
              {isSaving ? (
                <Loader2 className="w-3 h-3 animate-spin mr-1" />
              ) : (
                <Check className="w-3 h-3 mr-1" />
              )}
              Save changes
            </Button>
            <Button
              onClick={() => { setChanges({}); setAgeChanges({}); }}
              variant="ghost"
              size="sm"
            >
              Discard
            </Button>
          </div>
        )}

        {/* Add member button */}
        {isOwner && (
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            onClick={() => setShowAddMember(true)}
          >
            <Plus className="h-3.5 w-3.5 mr-1.5" /> Add member
          </Button>
        )}
      </Card>

      {/* Add Member Dialog */}
      <Dialog open={showAddMember} onOpenChange={setShowAddMember}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Add household member</DialogTitle>
            <DialogDescription>Add a family member or household member without an account.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium">Name</label>
              <Input
                value={newMemberName}
                onChange={e => setNewMemberName(e.target.value)}
                placeholder="e.g., Lilly, Daisy"
                onKeyDown={e => { if (e.key === "Enter") handleAddMember(); }}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setShowAddMember(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleAddMember}
              disabled={addMemberMutation.isPending || !newMemberName.trim()}
              size="sm"
            >
              {addMemberMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Join Household Dialog */}
      <Dialog open={showJoinDialog} onOpenChange={setShowJoinDialog}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Join household</DialogTitle>
            <DialogDescription>Enter the invite code to join a household.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium">Invite code</label>
              <Input
                value={joinCode}
                onChange={e => setJoinCode(e.target.value)}
                placeholder="Enter code"
                onKeyDown={e => { if (e.key === "Enter") joinMutation.mutate(joinCode); }}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setShowJoinDialog(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => joinMutation.mutate(joinCode)}
              disabled={joinMutation.isPending || !joinCode.trim()}
              size="sm"
            >
              {joinMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : "Join"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
