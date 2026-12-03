import type {ExploreAction, ExploreStepAction} from '../flutter/explore-graph.ts';
import type {DriverActResult, DriverObservation, DriverScreenshot, ExploreDriver} from '../flutter/explore-driver.ts';
import type {ScenarioClock} from './clock.ts';
import type {ScenarioBackend} from './orchestrator.ts';

/**
 * W10 X5 test double: a tiny in-memory social app (messages with sent/delivered/read status, follows, gifts, a
 * one-item shop, reel comments, blocks, sessions) and an `ExploreDriver` per device that renders its screens as
 * labels and controls. Synthetic data only; no network, no device. Used by the unit tests and by the fixture
 * scenarios for bar M2. Optional `faults` reproduce classic cross-device defects so the X5.3 checks can be proven
 * end to end (they are test plants, not the sealed bench).
 */

export type FakeSocialFaults = {
  /** The receiver's thread shows the newest received message twice. */
  duplicateDelivery?: boolean;
  /** The receiver's thread shows the two newest messages swapped. */
  reorder?: boolean;
  /** A delayed "sent" echo overwrites "read" on the sender's screen (the naive overwrite bug). */
  statusRegression?: boolean;
  /** The shop sells the last item to everyone (no stock check). */
  oversell?: boolean;
  /** A gift credits the receiver twice. */
  doubleCredit?: boolean;
  /** Messages sent while the receiver's app is closed are dropped. */
  dropWhileOffline?: boolean;
};

type Message = {seq: number; from: string; to: string; text: string; status: 'sent' | 'delivered' | 'read'; shownStatus?: 'sent' | 'delivered' | 'read'; staleViews?: number};
type User = {followers: Set<string>; following: Set<string>; balance: number; blocked: Set<string>; sessions: Set<string>};

export class FakeSocialBackend implements ScenarioBackend {
  readonly users = new Map<string, User>();
  readonly messages: Message[] = [];
  readonly comments: {seq: number; owner: string; author: string; text: string}[] = [];
  readonly orders: {account: string; item: string}[] = [];
  stock: number;
  private seq = 0;
  /** Devices whose app is in the foreground, by account. */
  private readonly online = new Map<string, Set<string>>();
  constructor(accounts: string[] = ['userA', 'userB', 'admin'], readonly faults: FakeSocialFaults = {}, opts: {stock?: number; balance?: number; giftPrice?: number} = {}) {
    for (const a of accounts) this.users.set(a, {followers: new Set(), following: new Set(), balance: opts.balance ?? 100, blocked: new Set(), sessions: new Set()});
    this.stock = opts.stock ?? 1;
    this.giftPrice = opts.giftPrice ?? 10;
  }
  readonly giftPrice: number;

  user(a: string) {
    const u = this.users.get(a);
    if (!u) throw Error(`Unknown synthetic account ${a}`);
    return u;
  }
  setOnline(account: string, device: string, on: boolean) {
    const set = this.online.get(account) ?? this.online.set(account, new Set()).get(account)!;
    if (on) set.add(device); else set.delete(device);
    if (on) for (const m of this.messages) if (m.to === account && m.status === 'sent') m.status = 'delivered';
  }
  isOnline(account: string) { return (this.online.get(account)?.size ?? 0) > 0; }
  signIn(account: string, device: string) { this.user(account).sessions.add(device); }

  send(from: string, to: string, text: string) {
    if (this.user(to).blocked.has(from)) return false;
    if (this.faults.dropWhileOffline && !this.isOnline(to)) return true;
    this.messages.push({seq: ++this.seq, from, to, text, status: this.isOnline(to) ? 'delivered' : 'sent'});
    return true;
  }
  thread(a: string, b: string) { return this.messages.filter(m => (m.from === a && m.to === b) || (m.from === b && m.to === a)); }
  markRead(reader: string, peer: string) {
    for (const m of this.messages) if (m.to === reader && m.from === peer) {
      if (m.status !== 'read' && this.faults.statusRegression) { m.shownStatus = 'sent'; m.staleViews = 2; }
      m.status = 'read';
    }
  }
  follow(a: string, b: string, on: boolean) {
    if (on && this.user(b).blocked.has(a)) return false;
    if (on) { this.user(a).following.add(b); this.user(b).followers.add(a); } else { this.user(a).following.delete(b); this.user(b).followers.delete(a); }
    return true;
  }
  block(a: string, b: string, on: boolean) {
    if (on) { this.user(a).blocked.add(b); this.follow(b, a, false); } else this.user(a).blocked.delete(b);
  }
  gift(from: string, to: string) {
    const price = this.giftPrice;
    if (this.user(from).balance < price) return false;
    this.user(from).balance -= price;
    this.user(to).balance += this.faults.doubleCredit ? 2 * price : price;
    return true;
  }
  buy(account: string) {
    if (this.stock <= 0 && !this.faults.oversell) return false;
    this.stock -= 1;
    this.orders.push({account, item: 'ta-m1-last-item'});
    return true;
  }
  comment(author: string, owner: string, text: string) { this.comments.push({seq: ++this.seq, owner, author, text}); }
  deleteComment(author: string, owner: string, text: string) {
    const i = this.comments.findIndex(c => c.author === author && c.owner === owner && c.text === text);
    if (i >= 0) this.comments.splice(i, 1);
    return i >= 0;
  }

  /** Reviewed probes (values only, as an API would return them to that account). */
  async probe(name: string, params: Record<string, string>, account: string): Promise<unknown> {
    const peer = params.peer ?? params.user ?? account;
    switch (name) {
      case 'profile': return {followers: this.user(peer).followers.size, following: this.user(peer).following.size, blockedByMe: this.user(account).blocked.has(peer)};
      case 'wallet': return {balance: this.user(account).balance};
      case 'thread': return {messages: this.thread(account, peer).map(m => ({text: m.text, from: m.from, status: m.status})), count: this.thread(account, peer).length};
      case 'shop-item': return {stock: this.stock, orders: this.orders.length};
      case 'reel-comments': return {count: this.comments.filter(c => c.owner === peer).length};
      case 'sessions': return {count: this.user(account).sessions.size};
      default: throw Error(`Unknown probe ${name}`);
    }
  }
}

const SCREEN = {width: 400, height: 800};

/** One device signed in as `account`. Routes: /home, /chats-list, /chat/<peer>, /profile/<user>, /wallet, /shop/item, /reel/<owner>. */
export class FakeSocialDriver implements ExploreDriver {
  readonly kind = 'fake' as const;
  private route = '/home';
  private foreground = true;
  private draft = '';
  private focused: string | null = null;
  private notice: string | null = null;
  constructor(readonly deviceId: string, readonly account: string, private readonly backend: FakeSocialBackend, private readonly clock: ScenarioClock) {
    backend.signIn(account, deviceId);
    backend.setOnline(account, deviceId, true);
  }

  private controls(): {label: string; kind: ExploreAction['kind']; on: () => void}[] {
    const b = this.backend, me = this.account;
    const [, page, arg] = this.route.split('/');
    const out: {label: string; kind: ExploreAction['kind']; on: () => void}[] = [];
    const nav = (label: string, route: string) => out.push({label, kind: 'button', on: () => this.go(route)});
    if (page === 'home') { nav('Chats', '/chats-list'); nav('Wallet', '/wallet'); nav('Shop', '/shop/item'); }
    if (page === 'chats-list') for (const peer of b.users.keys()) if (peer !== me) nav(`Chat with ${peer}`, `/chat/${peer}`);
    if (page === 'chat') {
      out.push({label: 'Message', kind: 'textField', on: () => { this.focused = 'Message'; }});
      out.push({label: 'Send', kind: 'button', on: () => {
        if (!this.draft) return;
        this.notice = b.send(me, arg, this.draft) ? null : 'You cannot message this user';
        this.draft = '';
      }});
    }
    if (page === 'profile' && arg !== me) {
      const blockedMe = b.user(arg).blocked.has(me);
      if (!blockedMe) out.push({label: b.user(me).following.has(arg) ? 'Unfollow' : 'Follow', kind: 'button', on: () => { b.follow(me, arg, !b.user(me).following.has(arg)); }});
      out.push({label: b.user(me).blocked.has(arg) ? 'Unblock' : 'Block', kind: 'button', on: () => { b.block(me, arg, !b.user(me).blocked.has(arg)); }});
      if (!blockedMe) out.push({label: 'Send gift', kind: 'button', on: () => { this.notice = b.gift(me, arg) ? 'Gift sent' : 'Not enough balance'; }});
    }
    if (page === 'shop') out.push({label: 'Buy now', kind: 'button', on: () => { this.notice = b.buy(me) ? 'Order confirmed' : 'Sold out'; }});
    if (page === 'reel') {
      out.push({label: 'Add comment', kind: 'textField', on: () => { this.focused = 'Add comment'; }});
      out.push({label: 'Post', kind: 'button', on: () => { if (this.draft) b.comment(me, arg, this.draft); this.draft = ''; }});
      for (const c of b.comments.filter(c => c.owner === arg && c.author === me)) out.push({label: `Delete ${c.text}`, kind: 'button', on: () => { b.deleteComment(me, arg, c.text); }});
    }
    return out;
  }

  private labels(): string[] {
    const b = this.backend, me = this.account;
    const [, page, arg] = this.route.split('/');
    const out: string[] = [];
    if (this.notice) out.push(this.notice);
    if (page === 'home') out.push(`Signed in as ${me}`);
    if (page === 'chats-list') for (const peer of b.users.keys()) if (peer !== me) {
      const last = b.thread(me, peer).at(-1);
      out.push(`Chat with ${peer}${last ? `: ${last.text}` : ''}`);
    }
    if (page === 'chat') {
      if (b.user(me).blocked.has(arg) || b.user(arg).blocked.has(me)) out.push('Messaging unavailable');
      b.markRead(me, arg);
      const thread = b.thread(me, arg).map(m => (m.from === me ? `${m.text} · ${m.shownStatus ?? m.status}` : m.text));
      // The stale echo is shown for two sender views, then the server's newest status wins.
      for (const m of b.thread(me, arg)) if (m.from === me && m.shownStatus && --m.staleViews! <= 0) delete m.shownStatus;
      const received = b.thread(me, arg).filter(m => m.to === me);
      if (b.faults.reorder && thread.length >= 2) thread.splice(-2, 2, thread.at(-1)!, thread.at(-2)!);
      if (b.faults.duplicateDelivery && received.length) thread.push(received.at(-1)!.text);
      out.push(`Chat with ${arg}`, ...thread);
      if (this.draft) out.push(`Draft: ${this.draft}`);
    }
    if (page === 'profile') {
      if (arg !== me && b.user(arg).blocked.has(me)) out.push('Profile unavailable');
      else out.push(arg, `Followers: ${b.user(arg).followers.size}`, `Following: ${b.user(arg).following.size}`);
    }
    if (page === 'wallet') out.push(`Balance: ${b.user(me).balance}`);
    if (page === 'shop') out.push('TA M1 Last Item', `Stock: ${b.stock}`);
    if (page === 'reel') {
      const comments = b.comments.filter(c => c.owner === arg);
      out.push(`Reel by ${arg}`, `Comments: ${comments.length}`, ...comments.map(c => `${c.author}: ${c.text}`));
    }
    return out;
  }

  private go(route: string) { this.route = route; this.notice = null; this.draft = ''; this.focused = null; }

  private actions(): ExploreAction[] {
    return this.controls().map((c, i) => {
      const top = 100 + i * 60;
      return {id: `a${i}`, controlKey: `${this.route}|${c.label}`, kind: c.kind, label: c.label, hint: '', identifier: c.label.toLowerCase().replace(/\W+/g, '-'),
        obscured: false, focused: this.focused === c.label, enabled: true, box: {left: 20, top, right: 380, bottom: top + 48}, center: [200, top + 24] as [number, number]};
    });
  }

  async observe(): Promise<DriverObservation> {
    if (!this.foreground) return {route: null, stateId: 'background', actions: [], labels: [], foreground: false, screen: SCREEN, atMs: this.clock.now()};
    const labels = this.labels();
    return {route: this.route, stateId: `${this.route}|${labels.length}`, actions: this.actions(), labels, foreground: true, screen: SCREEN, atMs: this.clock.now()};
  }

  async act(step: ExploreStepAction, target: ExploreAction | undefined): Promise<DriverActResult> {
    const t0 = this.clock.now();
    if (!this.foreground) return {performed: false, reason: 'App is not in the foreground', elapsedMs: 0};
    const controls = this.controls();
    const find = () => controls.find(c => c.label === (target?.label ?? ('label' in step ? step.label : '')));
    switch (step.kind) {
      case 'tap': {
        const c = find();
        if (!c) return {performed: false, reason: 'No such control', elapsedMs: 0};
        c.on();
        break;
      }
      case 'type': {
        const c = find();
        if (!c || c.kind !== 'textField') return {performed: false, reason: 'Not a text field', elapsedMs: 0};
        c.on();
        this.draft = step.text;
        break;
      }
      case 'back': this.go('/home'); break;
      case 'ime-submit': {
        const send = controls.find(c => c.label === 'Send' || c.label === 'Post');
        send?.on();
        break;
      }
      case 'hide-keyboard': this.focused = null; break;
      case 'scroll': break;
      default: return {performed: false, reason: `Unsupported ${step.kind}`, elapsedMs: 0};
    }
    await this.clock.sleep(50);
    return {performed: true, inputVia: 'sim', elapsedMs: this.clock.now() - t0};
  }

  async navigate(route: string) {
    if (!/^\/(home|chats-list|wallet|shop\/item|chat\/[A-Za-z0-9]+|profile\/[A-Za-z0-9]+|reel\/[A-Za-z0-9]+)$/.test(route)) return {navigated: false, route: this.route, error: `Unknown route ${route}`};
    if (!this.foreground) return {navigated: false, route: null, error: 'App is not in the foreground'};
    this.go(route);
    return {navigated: true, route};
  }

  async screenshot(): Promise<DriverScreenshot> { return {ok: false, reason: 'fake driver has no pixels'}; }

  async relaunch() {
    this.foreground = true;
    this.go('/home');
    this.backend.setOnline(this.account, this.deviceId, true);
  }

  async lifecycle(event: 'pause' | 'resume' | 'inactive' | 'detach') {
    if (event === 'pause' || event === 'detach') { this.foreground = false; this.backend.setOnline(this.account, this.deviceId, false); }
    if (event === 'resume') { this.foreground = true; this.backend.setOnline(this.account, this.deviceId, true); }
    return true;
  }

  async close() { this.backend.setOnline(this.account, this.deviceId, false); }
}
