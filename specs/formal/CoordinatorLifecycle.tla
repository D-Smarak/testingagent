------------------------- MODULE CoordinatorLifecycle -------------------------
EXTENDS Naturals, FiniteSets

(*
 * Formal TLA+ model of TestingAgent's coordinator job-lease, fencing token,
 * per-probe incident auto-closure, and 3/3 quarantined-test promotion lifecycle.
 *
 * Captures three historical / high-risk distributed safety properties:
 *  1. NoStaleFenceOverwrite: a worker holding an expired fence can never finalize
 *     a job or mutate incidents after a newer lease has been issued.
 *  2. NoFalseIncidentAutoClose: an incident is auto-resolved ONLY when the
 *     finalizing job has >= 1 passing assertion for that probe, ZERO failed or
 *     blocked assertions for that probe, and complete diagnostics (prevents the
 *     Phase A1 fail+pass auto-closure defect).
 *  3. PromotionRequiresThreeOfThree & PromotedIsImmutable: a quarantined generated
 *     test reaches `promoted` ONLY with >= 3/3 consistent passes, content edits
 *     reset verification to 0/0, and promoted rows cannot be mutated.
 *  4. (M9) SharedExclusiveLeaseExclusion: on one resource, many `shared` holders OR
 *     exactly one `exclusive` holder — an exclusive lease never overlaps any other
 *     lease. Acquisition is atomic (per-name advisory lock in apps/coordinator/src/
 *     services/leases.ts); the BFS mirror plants a non-atomic check-then-insert race
 *     and finds a minimal counterexample.
 *  5. (C2) LeaseOnlyToEligibleWorker / IneligibleJobStaysQueued: a job is leased (or re-leased after
 *     expiry) only to a worker in Eligible, the workers whose capabilities satisfy the coordinator-resolved
 *     requirements (device owner, darwin for iOS, the environment's host site, engine tools;
 *     packages/contracts/src/worker-routing.ts). With no eligible worker the job stays queued.
 *     Eligibility is a constant here: the lease route re-checks it under the row lock.
 *     This C2 change was NOT model-checked with TLC; the BFS mirror in
 *     tests/unit/formal-model-check.test.ts exercises the same rule against the production matcher.
 *)

CONSTANTS MaxFence, MaxTrials, Holders, Workers, Eligible

ASSUME Eligible \subseteq Workers

VARIABLES
  jobStatus,            \* "queued" | "running" | "passed" | "failed" | "blocked"
  currentFence,         \* Monotonic fencing token issued by coordinator (0..MaxFence)
  workerFences,         \* Subset of fences still believed active by workers
  assertions,           \* Subset of {"passed", "failed", "blocked"} emitted for the probe
  diagnosticsComplete,  \* BOOLEAN
  incidentStatus,       \* "open" | "resolved"
  quarantineStatus,     \* "quarantined" | "verified" | "promoted"
  replayPassed,         \* 0..MaxTrials
  replayTrials,         \* 0..MaxTrials
  leases,               \* (M9) set of <<holder, mode>> on one cooperative resource
  leasedTo              \* (C2) the worker holding the current lease, or "none"

vars == <<jobStatus, currentFence, workerFences, assertions, diagnosticsComplete,
          incidentStatus, quarantineStatus, replayPassed, replayTrials, leases, leasedTo>>

Init ==
  /\ jobStatus = "queued"
  /\ currentFence = 0
  /\ workerFences = {}
  /\ assertions = {}
  /\ diagnosticsComplete = TRUE
  /\ incidentStatus = "open"
  /\ quarantineStatus = "quarantined"
  /\ replayPassed = 0
  /\ replayTrials = 0
  /\ leases = {}
  /\ leasedTo = "none"

LeaseJob(w) ==
  /\ jobStatus = "queued"
  /\ w \in Eligible
  /\ leasedTo' = w
  /\ currentFence < MaxFence
  /\ currentFence' = currentFence + 1
  /\ workerFences' = workerFences \cup {currentFence + 1}
  /\ jobStatus' = "running"
  /\ assertions' = {}
  /\ diagnosticsComplete' = TRUE
  /\ UNCHANGED <<leases, incidentStatus, quarantineStatus, replayPassed, replayTrials>>

ExpireAndRelease(w) ==
  /\ jobStatus = "running"
  /\ w \in Eligible
  /\ leasedTo' = w
  /\ currentFence < MaxFence
  /\ currentFence' = currentFence + 1
  /\ workerFences' = workerFences \cup {currentFence + 1}
  /\ assertions' = {}
  /\ diagnosticsComplete' = TRUE
  /\ UNCHANGED <<leases, jobStatus, incidentStatus, quarantineStatus, replayPassed, replayTrials>>

EmitAssertion(status) ==
  /\ jobStatus = "running"
  /\ status \in {"passed", "failed", "blocked"}
  /\ assertions' = assertions \cup {status}
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, diagnosticsComplete,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

ToggleIncompleteDiagnostics ==
  /\ jobStatus = "running"
  /\ diagnosticsComplete = TRUE
  /\ diagnosticsComplete' = FALSE
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, assertions,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

StaleWorkerRejected(f) ==
  /\ f \in workerFences
  /\ f < currentFence
  /\ workerFences' = workerFences \ {f}
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, assertions, diagnosticsComplete,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

CanResolveIncident ==
  /\ "passed" \in assertions
  /\ "failed" \notin assertions
  /\ "blocked" \notin assertions
  /\ diagnosticsComplete = TRUE

ValidFinalize(f) ==
  /\ jobStatus = "running"
  /\ f \in workerFences
  /\ f = currentFence
  /\ jobStatus' =
       IF "failed" \in assertions THEN "failed"
       ELSE IF "blocked" \in assertions \/ ~diagnosticsComplete THEN "blocked"
       ELSE "passed"
  /\ incidentStatus' =
       IF CanResolveIncident THEN "resolved" ELSE incidentStatus
  /\ workerFences' = workerFences \ {f}
  /\ UNCHANGED <<leasedTo, leases, currentFence, assertions, diagnosticsComplete,
                 quarantineStatus, replayPassed, replayTrials>>

RecordReplayPass ==
  /\ quarantineStatus \in {"quarantined", "verified"}
  /\ replayTrials < MaxTrials
  /\ replayTrials' = replayTrials + 1
  /\ replayPassed' = replayPassed + 1
  /\ quarantineStatus' =
       IF replayPassed' >= 3 /\ replayPassed' = replayTrials'
       THEN "verified" ELSE "quarantined"
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, assertions,
                 diagnosticsComplete, incidentStatus>>

RecordReplayFail ==
  /\ quarantineStatus \in {"quarantined", "verified"}
  /\ replayTrials < MaxTrials
  /\ replayTrials' = replayTrials + 1
  /\ quarantineStatus' = "quarantined"
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, assertions,
                 diagnosticsComplete, incidentStatus, replayPassed>>

EditQuarantineContent ==
  /\ quarantineStatus \in {"quarantined", "verified"}
  /\ replayPassed' = 0
  /\ replayTrials' = 0
  /\ quarantineStatus' = "quarantined"
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, assertions,
                 diagnosticsComplete, incidentStatus>>

PromoteQuarantine ==
  /\ quarantineStatus = "verified"
  /\ replayPassed >= 3
  /\ replayPassed = replayTrials
  /\ quarantineStatus' = "promoted"
  /\ UNCHANGED <<leasedTo, leases, jobStatus, currentFence, workerFences, assertions,
                 diagnosticsComplete, incidentStatus, replayPassed, replayTrials>>


(* ---- M9 cooperative shared/exclusive leases (one resource; job/incident state unchanged) ---- *)
HoldsAny(h) == \E m \in {"shared", "exclusive"} : <<h, m>> \in leases

AcquireShared(h) ==
  /\ ~HoldsAny(h)
  /\ \A l \in leases : l[2] = "shared"
  /\ leases' = leases \cup {<<h, "shared">>}
  /\ UNCHANGED <<leasedTo, jobStatus, currentFence, workerFences, assertions, diagnosticsComplete,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

AcquireExclusive(h) ==
  /\ leases = {}
  /\ leases' = {<<h, "exclusive">>}
  /\ UNCHANGED <<leasedTo, jobStatus, currentFence, workerFences, assertions, diagnosticsComplete,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

ReleaseLease(h) ==
  /\ HoldsAny(h)
  /\ leases' = {l \in leases : l[1] # h}
  /\ UNCHANGED <<leasedTo, jobStatus, currentFence, workerFences, assertions, diagnosticsComplete,
                 incidentStatus, quarantineStatus, replayPassed, replayTrials>>

Next ==
  \/ \E w \in Workers : LeaseJob(w)
  \/ \E w \in Workers : ExpireAndRelease(w)
  \/ \E s \in {"passed", "failed", "blocked"} : EmitAssertion(s)
  \/ ToggleIncompleteDiagnostics
  \/ \E f \in workerFences : StaleWorkerRejected(f)
  \/ \E f \in workerFences : ValidFinalize(f)
  \/ RecordReplayPass
  \/ RecordReplayFail
  \/ EditQuarantineContent
  \/ PromoteQuarantine
  \/ \E h \in Holders : AcquireShared(h)
  \/ \E h \in Holders : AcquireExclusive(h)
  \/ \E h \in Holders : ReleaseLease(h)

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ jobStatus \in {"queued", "running", "passed", "failed", "blocked"}
  /\ currentFence \in 0..MaxFence
  /\ assertions \subseteq {"passed", "failed", "blocked"}
  /\ diagnosticsComplete \in BOOLEAN
  /\ incidentStatus \in {"open", "resolved"}
  /\ quarantineStatus \in {"quarantined", "verified", "promoted"}
  /\ replayPassed \in 0..MaxTrials
  /\ replayTrials \in 0..MaxTrials
  /\ replayPassed <= replayTrials
  /\ leases \subseteq (Holders \X {"shared", "exclusive"})
  /\ leasedTo \in Workers \cup {"none"}

NoFalseIncidentAutoClose ==
  incidentStatus = "resolved" =>
    (/\ jobStatus = "passed"
     /\ "passed" \in assertions
     /\ "failed" \notin assertions
     /\ "blocked" \notin assertions
     /\ diagnosticsComplete = TRUE)

PromotionRequiresThreeOfThree ==
  quarantineStatus = "promoted" => (replayPassed >= 3 /\ replayPassed = replayTrials)

SharedExclusiveLeaseExclusion ==
  \A a, b \in leases : a # b => (a[2] = "shared" /\ b[2] = "shared")

LeaseOnlyToEligibleWorker ==
  jobStatus = "running" => leasedTo \in Eligible

IneligibleJobStaysQueued ==
  Eligible = {} => (jobStatus = "queued" /\ leasedTo = "none")

=============================================================================
