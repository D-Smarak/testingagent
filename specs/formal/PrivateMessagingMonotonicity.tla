------------------- MODULE PrivateMessagingMonotonicity -------------------
EXTENDS Naturals

(*
 * Formal TLA+ model of two-peer private messaging delivery status under network
 * reordering, duplicate delivery, and WebSocket reconnect echoes (NepoLive PLAN.md §2.6).
 *
 * Proves that under monotonic lattice merge (`Rank(sent)=1 < Rank(delivered)=2 < Rank(read)=3`),
 * a delayed "sent" echo arriving after "delivered" or "read" NEVER downgrades client status.
 *)

CONSTANTS MaxEchoes

VARIABLES
  serverRank,        \* 1 = sent, 2 = delivered, 3 = read
  inFlightRanks,     \* Subset of {1, 2, 3} currently deliverable over WebSocket/reconnect
  clientRank,        \* 0 = none, 1 = sent, 2 = delivered, 3 = read
  highWaterRank,     \* Highest rank ever shown to the user on the client
  echoCount          \* Bounded duplicate/delayed echoes

vars == <<serverRank, inFlightRanks, clientRank, highWaterRank, echoCount>>

Max(a, b) == IF a >= b THEN a ELSE b

Init ==
  /\ serverRank = 1
  /\ inFlightRanks = {1}
  /\ clientRank = 0
  /\ highWaterRank = 0
  /\ echoCount = 0

ServerAdvanceToDelivered ==
  /\ serverRank = 1
  /\ serverRank' = 2
  /\ inFlightRanks' = inFlightRanks \cup {2}
  /\ UNCHANGED <<clientRank, highWaterRank, echoCount>>

ServerAdvanceToRead ==
  /\ serverRank = 2
  /\ serverRank' = 3
  /\ inFlightRanks' = inFlightRanks \cup {3}
  /\ UNCHANGED <<clientRank, highWaterRank, echoCount>>

NetworkDelayedSentEcho ==
  /\ echoCount < MaxEchoes
  /\ inFlightRanks' = inFlightRanks \cup {1}
  /\ echoCount' = echoCount + 1
  /\ UNCHANGED <<serverRank, clientRank, highWaterRank>>

ClientReceiveMonotonic(r) ==
  /\ r \in inFlightRanks
  /\ clientRank' = Max(clientRank, r)
  /\ highWaterRank' = Max(highWaterRank, clientRank')
  /\ UNCHANGED <<serverRank, inFlightRanks, echoCount>>

Next ==
  \/ ServerAdvanceToDelivered
  \/ ServerAdvanceToRead
  \/ NetworkDelayedSentEcho
  \/ \E r \in inFlightRanks : ClientReceiveMonotonic(r)

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ serverRank \in 1..3
  /\ inFlightRanks \subseteq 1..3
  /\ clientRank \in 0..3
  /\ highWaterRank \in 0..3
  /\ echoCount \in 0..MaxEchoes

MonotonicClientStatus == clientRank >= highWaterRank

=============================================================================
