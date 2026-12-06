/**
 * D-42 goal steering for the rule walker (owner prompt run 79e09327: "Test the calling feature, messaging feature between
 * two users" never reached chat or calls, because the job's goals reached only the model picks).
 *
 * From the job's goals, the prompt run's Feature Map areas and the peer test account, this module derives goal topics
 * (keywords, Feature Map routes and key controls) and picks, before the rule walker's own pick (and so before its
 * exploration-memory targets, which stay the lower tier):
 *  1. a control naming the peer's username (a search result, the peer's profile);
 *  2. a control matching a goal topic (Message, Chat, Inbox, Call …) or an area's key control;
 *  3. with a peer: a people-search field (typed with the peer's username) or a search / people / friends entry;
 *  4. with nothing on screen: the first hop of a known path (graph edges) to a state that still has an untried goal control.
 * Every pick still goes through the driver's staging rules (deny pattern, peer gate, rate limits, touch rules): a contact
 * control is offered only when the peer gate would let it through (the peer alone on screen), and a control is offered at
 * most `MAX_PICKS_PER_CONTROL` times per route, so a refused control never loops. The run reports `goalCoverage`.
 */
import {CONTACT_ACTION_LABEL, peerOnScreen, resolveFeaturesForRoute, type FeatureMapEntry} from '../../../../contracts/src/index.ts';
import type {FeatureTracker} from './explore-features.ts';
import {normalizeRoute, type ExploreAction, type ExploreStepAction, type GraphEdge} from './explore-graph.ts';

type Topic = {id: string; words: RegExp; routeWords: RegExp; entries: FeatureMapEntry[]; weight: number};

/** Built-in topics: the words a goal names and the control/route words that lead to them. */
const TOPICS: {id: string; area: RegExp; goal: RegExp; words: string[]; routeWords: string[]; weight: number}[] = [
  {id: 'messaging', area: /messag|chat|inbox/i, goal: /\bmessag|\bchat|\binbox|\bconversation|\bdm\b|direct message/i,
    words: ['chat', 'chats', 'message', 'messages', 'messaging', 'inbox', 'conversation', 'conversations', 'dm', 'direct message'], routeWords: ['chat', 'message', 'inbox', 'conversation', 'msg'], weight: 6},
  {id: 'calls', area: /call/i, goal: /\bcall/i,
    words: ['call', 'calls', 'calling', 'video call', 'audio call', 'voice call'], routeWords: ['call'], weight: 6},
  {id: 'live-reels-games', area: /live|reel|game/i, goal: /\breels?\b|\blive\b|\bstream|\bgames?\b/i,
    words: ['live', 'reel', 'reels', 'stream', 'streams', 'game', 'games'], routeWords: ['live', 'reel', 'game', 'stream'], weight: 3},
];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (words: readonly string[]) => new RegExp(`\\b(?:${words.map(w => esc(w).replace(/\s+/g, '\\s*')).join('|')})\\b`, 'i');
const OPENER = /\b(?:search|find|people|friends?|contacts?|discover|explore users?)\b/i;
const PEOPLE_SEARCH_FIELD = /\bsearch\b|\bfind\b|people|user ?name/i;
export const MAX_PICKS_PER_CONTROL = 2;
const MAX_HOPS_PER_EDGE = 3;

export type GoalSteerInput = {goals: readonly string[]; areas?: readonly string[]; featureMap?: FeatureMapEntry[] | unknown; peerUsername?: string;
  /** D-43: the product feature catalogue's tracker: steer to active features not yet exercised, never to inactive ones. */
  features?: FeatureTracker};
export type GoalPick = {action: ExploreStepAction; reason: string; target: ExploreAction; tier: 'peer' | 'topic' | 'feature' | 'opener' | 'hop'; topic?: string};
export type GoalCoverage = {
  topics: string[];
  peer: boolean;
  /** Steps the goal steering chose. */
  steeredSteps: number;
  /** D-43: of those, steps towards an active feature of the catalogue not yet exercised. */
  featureSteps?: number;
  /** Distinct goal-matching routes reached (normalized), by topic. */
  goalRoutesReached: string[];
  byTopic: Record<string, {routes: string[]; controlsTapped: number}>;
  /** Distinct goal-matching controls seen on screen / acted on (route + control). */
  goalControlsSeen: number;
  goalControlsReached: number;
  peerSeen: boolean;
  line: string;
};

const texts = (a: ExploreAction) => [a.label, a.hint, a.identifier].filter((t): t is string => typeof t === 'string' && !!t.trim());

export class GoalSteer {
  private readonly picks = new Map<string, number>();
  private readonly hops = new Map<string, number>();
  private readonly goalKeysByState = new Map<string, Set<string>>();
  private readonly seen = new Set<string>();
  private readonly acted = new Map<string, string | undefined>();
  private readonly routes = new Map<string, Set<string>>();
  private readonly stateRoute = new Map<string, string>();
  private steered = 0;
  private peerSeen = false;

  private featureSteps = 0;

  private constructor(readonly topics: Topic[], private readonly peer: string | undefined, private readonly features?: FeatureTracker) {}

  /** Undefined when the goals name nothing the walker can steer towards. */
  static from(input: GoalSteerInput): GoalSteer | undefined {
    const areas = (input.areas ?? []).map(String);
    const goalText = input.goals.join(' \n ');
    const fm = Array.isArray(input.featureMap) ? (input.featureMap as FeatureMapEntry[]) : [];
    const topics: Topic[] = [];
    for (const t of TOPICS) {
      const byArea = areas.filter(a => t.area.test(a));
      if (!byArea.length && !t.goal.test(goalText)) continue;
      const entries = fm.filter(f => byArea.includes(f.id));
      const keyControls = entries.flatMap(f => (Array.isArray(f.keyControls) ? f.keyControls : [])).filter(k => typeof k === 'string' && k.length >= 3 && k.length <= 40);
      topics.push({id: t.id, words: wordRe([...t.words, ...keyControls]), routeWords: new RegExp(t.routeWords.map(esc).join('|'), 'i'),
        entries, weight: t.weight});
    }
    const peer = input.peerUsername && /^[a-z0-9_]{3,40}$/.test(input.peerUsername) ? input.peerUsername : undefined;
    const features = input.features?.hasTargets || input.features?.matcher.size ? input.features : undefined;
    if (!topics.length && !peer && !features?.hasTargets) return undefined;
    return new GoalSteer(topics, peer, features);
  }

  /** Goal topics of a route: a Feature Map route of the topic's area, or a route whose name carries a topic word. */
  routeTopics(route: string): string[] {
    const r = normalizeRoute(route);
    if (!r || r === '/unknown') return [];
    return this.topics.filter(t => t.routeWords.test(r) || resolveFeaturesForRoute(t.entries, r).length > 0).map(t => t.id);
  }

  /** Score of one control (0 = not a goal control) and the topic it matches. */
  private score(a: ExploreAction, labels: readonly string[]): {score: number; tier: GoalPick['tier']; topic?: string} {
    if (!a.enabled || a.unlabeled) return {score: 0, tier: 'topic'};
    const t = texts(a);
    if (!t.length) return {score: 0, tier: 'topic'};
    const contact = t.some(x => CONTACT_ACTION_LABEL.test(x));
    const peerLabel = !!this.peer && t.some(x => x.toLowerCase().includes(this.peer!));
    // Mirror of the peer gate: a contact control only when it names the peer or the screen shows the peer alone.
    if (this.peer && contact && !peerLabel) {
      const on = peerOnScreen(labels, {username: this.peer});
      if (!on.visible || on.others.length) return {score: 0, tier: 'topic'};
    }
    if (a.kind === 'textField') {
      return this.peer && t.some(x => PEOPLE_SEARCH_FIELD.test(x)) && !(a.value ?? '').toLowerCase().includes(this.peer) ? {score: 3, tier: 'opener'} : {score: 0, tier: 'topic'};
    }
    if (peerLabel) return {score: 10, tier: 'peer'};
    // D-43: a control of an inactive-by-design feature (hidden, on hold, halted) is never a goal.
    const feature = this.features?.steer(a);
    if (feature?.blocked) return {score: 0, tier: 'topic'};
    let best: {score: number; tier: GoalPick['tier']; topic?: string} = {score: 0, tier: 'topic'};
    for (const topic of this.topics) if (t.some(x => topic.words.test(x)) && topic.weight > best.score) best = {score: topic.weight, tier: 'topic', topic: topic.id};
    if (feature && feature.score > best.score) best = {score: feature.score, tier: 'feature', topic: `feature:${feature.featureId}`};
    if (!best.score && this.peer && t.some(x => OPENER.test(x))) best = {score: 2, tier: 'opener'};
    return best;
  }

  private pickKey(route: string, a: ExploreAction) { return `${normalizeRoute(route)}\u0000${a.controlKey}`; }

  /** Record an observation (goal controls seen, goal routes reached, peer on screen). */
  observe(stateId: string, route: string, actions: readonly ExploreAction[], labels: readonly string[]) {
    const r = normalizeRoute(route);
    for (const id of this.routeTopics(r)) { if (!this.routes.has(id)) this.routes.set(id, new Set()); this.routes.get(id)!.add(r); }
    if (this.peer && labels.some(l => String(l).toLowerCase().includes(this.peer!))) this.peerSeen = true;
    const keys = new Set<string>();
    for (const a of actions) if (this.score(a, labels).score > 0) { keys.add(a.controlKey); this.seen.add(this.pickKey(r, a)); }
    this.goalKeysByState.set(stateId, keys);
    this.stateRoute.set(stateId, r);
  }

  /** Record a performed step (counts a goal control reached). */
  noteActed(route: string, target: ExploreAction | undefined, labels: readonly string[]) {
    if (!target) return;
    const s = this.score(target, labels);
    if (s.score > 0) this.acted.set(this.pickKey(route, target), s.topic);
  }

  private exhausted(route: string, a: ExploreAction) { return (this.picks.get(this.pickKey(route, a)) ?? 0) >= MAX_PICKS_PER_CONTROL; }

  /**
   * The goal pick for this screen, or undefined (the rule walker then picks as before). `edges` and `stateId` give the
   * known paths for a hop towards a state that still has an untried goal control.
   */
  pick(snap: {stateId: string; route: string; actions: readonly ExploreAction[]; labels: readonly string[]}, edges: readonly GraphEdge[] = []): GoalPick | undefined {
    let best: {a: ExploreAction; score: number; tier: GoalPick['tier']; topic?: string} | undefined;
    for (const a of snap.actions) {
      if (this.exhausted(snap.route, a)) continue;
      const s = this.score(a, snap.labels);
      if (s.score > (best?.score ?? 0)) best = {a, ...s};
    }
    if (best) {
      const k = this.pickKey(snap.route, best.a);
      this.picks.set(k, (this.picks.get(k) ?? 0) + 1);
      this.steered++;
      if (best.tier === 'feature') this.featureSteps++;
      const a = best.a;
      const action: ExploreStepAction = a.kind === 'textField'
        ? {kind: 'type', actionId: a.id, label: a.label, center: a.center, text: this.peer!, isSecret: false, selector: a.selector}
        : {kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector};
      const what = best.tier === 'peer' ? 'peer test account' : best.tier === 'opener' ? (a.kind === 'textField' ? 'people search' : 'search/people entry')
        : best.tier === 'feature' ? `feature ${best.topic!.slice('feature:'.length)}` : best.topic!;
      return {action, target: a, tier: best.tier, topic: best.topic, reason: `[goal ${what}] ${a.kind === 'textField' ? 'type the peer username into' : 'tap'} "${a.label}"`.slice(0, 200)};
    }
    return this.hop(snap, edges);
  }

  /** First hop (BFS over known edges) to another state that still has a goal control not yet used up. */
  private hop(snap: {stateId: string; route: string; actions: readonly ExploreAction[]}, edges: readonly GraphEdge[]): GoalPick | undefined {
    const live = (state: string) => [...(this.goalKeysByState.get(state) ?? [])].some(key => {
      const route = this.stateRoute.get(state);
      return route !== undefined && (this.picks.get(`${route}\u0000${key}`) ?? 0) < MAX_PICKS_PER_CONTROL;
    });
    const queue: {state: string; first?: string}[] = [{state: snap.stateId}];
    const visited = new Set([snap.stateId]);
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur.state !== snap.stateId && cur.first && live(cur.state)) {
        const hopKey = `${snap.stateId}\u0000${cur.first}`;
        if ((this.hops.get(hopKey) ?? 0) >= MAX_HOPS_PER_EDGE) return undefined;
        const a = snap.actions.find(x => x.controlKey === cur.first && x.enabled && x.kind !== 'textField');
        if (!a) return undefined;
        this.hops.set(hopKey, (this.hops.get(hopKey) ?? 0) + 1);
        this.steered++;
        return {action: {kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, target: a, tier: 'hop',
          reason: `[goal hop ${normalizeRoute(this.stateRoute.get(cur.state) ?? '')}] tap "${a.label}"`.slice(0, 200)};
      }
      for (const e of edges) {
        if (e.fromState !== cur.state || visited.has(e.toState) || e.kind !== 'tap') continue;
        visited.add(e.toState);
        queue.push({state: e.toState, first: cur.first ?? e.actionKey});
      }
    }
    return undefined;
  }

  coverage(): GoalCoverage {
    const byTopic: GoalCoverage['byTopic'] = {};
    for (const t of this.topics) byTopic[t.id] = {routes: [...(this.routes.get(t.id) ?? [])].sort(), controlsTapped: [...this.acted.values()].filter(x => x === t.id).length};
    const goalRoutesReached = [...new Set([...this.routes.values()].flatMap(s => [...s]))].sort();
    const out = {topics: this.topics.map(t => t.id), peer: !!this.peer, steeredSteps: this.steered, ...(this.features ? {featureSteps: this.featureSteps} : {}), goalRoutesReached, byTopic,
      goalControlsSeen: this.seen.size, goalControlsReached: this.acted.size, peerSeen: this.peerSeen};
    const line = `goal coverage: ${goalRoutesReached.length} goal route(s) reached${goalRoutesReached.length ? ` (${goalRoutesReached.slice(0, 5).join(', ')})` : ''}, `
      + `${out.goalControlsReached} of ${out.goalControlsSeen} goal control(s) acted on, ${this.steered} steered step(s)${this.peer ? `, peer ${this.peerSeen ? 'seen' : 'not seen'}` : ''}`;
    return {...out, line};
  }
}
