--------------------------- MODULE MultiDeviceLease ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

(*
 * W10 X5.2: one job leases N devices, all or nothing (apps/coordinator/src/routes/workers.ts tryLease with
 * apps/coordinator/src/services/leases.ts acquireAllLeases).
 *
 * Production mapping:
 *  - Lock(j)        pg_advisory_xact_lock('ta-lease:' || name) on the next name in the job's SORTED order, then the
 *                   live-holder read; the insert is private to the transaction until Commit.
 *  - Conflict(j)    the read finds a live exclusive row: acquireAllLeases deletes this job+fence's rows and the
 *                   caller rolls back (every advisory lock and pending insert is dropped).
 *  - TxnAbort(j)    the transaction dies (connection lost, deadlock detector): rollback, same effect.
 *  - Commit(j)      all rows become visible at once with one fence; the job is running.
 *  - Finish(j)      POST /worker/result: DELETE ... WHERE job_id AND fence (fenced release of every device).
 *  - WorkerCrash(j) the worker dies while holding: rows stay until expiry.
 *  - Expire(j)      heartbeats stopped for 90 s: reconcile requeues the job and deletes its rows. A worker that was
 *                   only hung keeps believing in its old fence (staleFence) and may later try to release.
 *  - StaleRelease(j) that late release; fenced, it matches no row of a newer holder.
 *
 * Invariants: NoDoubleHold (no device in two jobs' rows), NoPartialHold (a job's rows are all of its devices while
 * it runs, and none otherwise; in particular none after a failed acquire), FencedRows, NoLockWaitCycle (sorted order
 * makes hold-and-wait cycles impossible). Liveness: EventualRelease (every held device is released, by finish or
 * expiry). The TypeScript transcription in tests/unit/w10-multi-device-lease-model.test.ts explores the same state
 * space exhaustively on every `npm test` and checks planted bugs (unsorted order, non-atomic acquire, unfenced
 * release, no expiry) are caught.
 *)

CONSTANTS MaxAttempts, None

Jobs == {"j1", "j2", "j3"}
Devices == {"a", "b", "c"}
\* Device sets: j1 {a,b}, j2 {b,c}, j3 {a,c}. Every acquirer locks in sorted order (orderLeaseRequests).
Order == [j \in Jobs |-> CASE j = "j1" -> <<"a", "b">>
                           [] j = "j2" -> <<"b", "c">>
                           [] j = "j3" -> <<"a", "c">>]
DevSet(j) == {Order[j][i] : i \in 1..Len(Order[j])}

VARIABLES phase, idx, pend, locks, rows, fence, nextFence, attempts, staleFence

vars == <<phase, idx, pend, locks, rows, fence, nextFence, attempts, staleFence>>

Phases == {"idle", "acquiring", "holding", "crashed", "done"}
RowsOf(j) == {r \in rows : r.job = j}
HeldBy(j) == {r.dev : r \in RowsOf(j)}
LocksOf(j) == {d \in Devices : locks[d] = j}
ReleaseLocks(j) == [d \in Devices |-> IF locks[d] = j THEN None ELSE locks[d]]
Next1(j) == Order[j][idx[j] + 1]

Init ==
  /\ phase = [j \in Jobs |-> "idle"]
  /\ idx = [j \in Jobs |-> 0]
  /\ pend = [j \in Jobs |-> {}]
  /\ locks = [d \in Devices |-> None]
  /\ rows = {}
  /\ fence = [j \in Jobs |-> 0]
  /\ nextFence = 1
  /\ attempts = [j \in Jobs |-> 0]
  /\ staleFence = [j \in Jobs |-> 0]

Begin(j) ==
  /\ phase[j] = "idle" /\ attempts[j] < MaxAttempts
  /\ phase' = [phase EXCEPT ![j] = "acquiring"]
  /\ idx' = [idx EXCEPT ![j] = 0]
  /\ attempts' = [attempts EXCEPT ![j] = @ + 1]
  /\ UNCHANGED <<pend, locks, rows, fence, nextFence, staleFence>>

Lock(j) ==
  /\ phase[j] = "acquiring" /\ idx[j] < Len(Order[j])
  /\ locks[Next1(j)] = None
  /\ ~\E r \in rows : r.dev = Next1(j)
  /\ locks' = [locks EXCEPT ![Next1(j)] = j]
  /\ pend' = [pend EXCEPT ![j] = @ \cup {Next1(j)}]
  /\ idx' = [idx EXCEPT ![j] = @ + 1]
  /\ UNCHANGED <<phase, rows, fence, nextFence, attempts, staleFence>>

Rollback(j) ==
  /\ phase' = [phase EXCEPT ![j] = "idle"]
  /\ pend' = [pend EXCEPT ![j] = {}]
  /\ idx' = [idx EXCEPT ![j] = 0]
  /\ locks' = ReleaseLocks(j)
  /\ UNCHANGED <<rows, fence, nextFence, attempts, staleFence>>

Conflict(j) ==
  /\ phase[j] = "acquiring" /\ idx[j] < Len(Order[j])
  /\ locks[Next1(j)] = None
  /\ \E r \in rows : r.dev = Next1(j)
  /\ Rollback(j)

TxnAbort(j) == phase[j] = "acquiring" /\ Rollback(j)

Commit(j) ==
  /\ phase[j] = "acquiring" /\ idx[j] = Len(Order[j])
  /\ rows' = rows \cup {[dev |-> d, job |-> j, fence |-> nextFence] : d \in pend[j]}
  /\ fence' = [fence EXCEPT ![j] = nextFence]
  /\ nextFence' = nextFence + 1
  /\ phase' = [phase EXCEPT ![j] = "holding"]
  /\ pend' = [pend EXCEPT ![j] = {}]
  /\ locks' = ReleaseLocks(j)
  /\ UNCHANGED <<idx, attempts, staleFence>>

Finish(j) ==
  /\ phase[j] = "holding"
  /\ rows' = {r \in rows : ~(r.job = j /\ r.fence = fence[j])}
  /\ phase' = [phase EXCEPT ![j] = "done"]
  /\ UNCHANGED <<idx, pend, locks, fence, nextFence, attempts, staleFence>>

WorkerCrash(j) ==
  /\ phase[j] = "holding"
  /\ phase' = [phase EXCEPT ![j] = "crashed"]
  /\ UNCHANGED <<idx, pend, locks, rows, fence, nextFence, attempts, staleFence>>

Expire(j) ==
  /\ phase[j] \in {"holding", "crashed"}
  /\ rows' = {r \in rows : r.job # j}
  /\ phase' = [phase EXCEPT ![j] = IF attempts[j] < MaxAttempts THEN "idle" ELSE "done"]
  /\ staleFence' = [staleFence EXCEPT ![j] = IF phase[j] = "holding" THEN fence[j] ELSE 0]
  /\ UNCHANGED <<idx, pend, locks, fence, nextFence, attempts>>

StaleRelease(j) ==
  /\ staleFence[j] # 0
  /\ rows' = {r \in rows : ~(r.job = j /\ r.fence = staleFence[j])}
  /\ staleFence' = [staleFence EXCEPT ![j] = 0]
  /\ UNCHANGED <<phase, idx, pend, locks, fence, nextFence, attempts>>

Next == \E j \in Jobs :
  Begin(j) \/ Lock(j) \/ Conflict(j) \/ TxnAbort(j) \/ Commit(j) \/ Finish(j) \/ WorkerCrash(j) \/ Expire(j) \/ StaleRelease(j)

Fairness == \A j \in Jobs : WF_vars(Lock(j)) /\ WF_vars(Conflict(j)) /\ WF_vars(Commit(j)) /\ WF_vars(Expire(j))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeInvariant ==
  /\ phase \in [Jobs -> Phases]
  /\ \A r \in rows : r.dev \in Devices /\ r.job \in Jobs /\ r.fence \in 1..nextFence
  /\ locks \in [Devices -> Jobs \cup {None}]
  /\ attempts \in [Jobs -> 0..MaxAttempts]

NoDoubleHold == \A r1, r2 \in rows : r1.dev = r2.dev => r1 = r2

\* A running (or crashed, not yet expired) job holds all of its devices; any other job holds none, in particular
\* none after a failed acquire.
NoPartialHold == \A j \in Jobs :
  IF phase[j] \in {"holding", "crashed"} THEN HeldBy(j) = DevSet(j) ELSE HeldBy(j) = {}

FencedRows == \A r \in rows : phase[r.job] \in {"holding", "crashed"} /\ r.fence = fence[r.job]

Waits(j, k) == phase[j] = "acquiring" /\ idx[j] < Len(Order[j]) /\ locks[Next1(j)] = k

NoLockWaitCycle == ~\E j, k, l \in Jobs :
  \/ (j # k /\ Waits(j, k) /\ Waits(k, j))
  \/ (j # k /\ k # l /\ j # l /\ Waits(j, k) /\ Waits(k, l) /\ Waits(l, j))

Held(d) == \E r \in rows : r.dev = d
EventualRelease == \A d \in Devices : Held(d) ~> ~Held(d)

=============================================================================
