import {z} from 'zod';

/**
 * D-43 — product feature inventory distiller (pure; no I/O, no model).
 *
 * Input: the plain text of a product feature inventory in the two-column layout that `pdftotext -layout` produces:
 * numbered section headings (`7. Some section`), optional group headings (a short line on its own), and rows of
 * `Feature name — behaviour` on the left with a development status on the right (either column may wrap over several
 * lines; repeated table headers at page breaks are ignored). Output: a feature catalogue (`features.json`) that the
 * coordinator and the explorer use to steer exploration, measure feature coverage and word findings.
 *
 * Everything here is deterministic: status normalisation, keywords (the UI words a control or route may show),
 * machine-checkable constraints found in the text (sizes, lengths, counts, durations) and the Feature Map area (a
 * configurable rule list first, then the Feature Map's own vocabulary).
 *
 * The real catalogue is product-confidential: it lives only under the git-ignored `.state/knowledge/<project>/`.
 * Tests use an invented inventory.
 */

export const FEATURE_STATUSES = ['implemented', 'platform-support', 'rollout-pending', 'hidden', 'in-progress', 'partial', 'on-hold', 'halted', 'unknown'] as const;
export type FeatureStatus = (typeof FEATURE_STATUSES)[number];
/**
 * `active`: developed and expected in the app; `may-be-active`: developed, availability depends on configuration,
 * rollout or approval (staging may have it); `incomplete`: partly built (findings are expected, still reported);
 * `inactive`: hidden, on hold or halted by design (never steered to, never filed as a bug).
 */
export const FEATURE_ACTIVATIONS = ['active', 'may-be-active', 'incomplete', 'inactive'] as const;
export type FeatureActivation = (typeof FEATURE_ACTIVATIONS)[number];
/** `app`: a user does it on a screen; `service`: server or platform behaviour with no entry point of its own. */
export const FEATURE_SURFACES = ['app', 'service', 'unknown'] as const;
export type FeatureSurface = (typeof FEATURE_SURFACES)[number];
export const EXPECTATION_KINDS = ['max-size', 'max-length', 'max-dimension', 'max-count', 'duration', 'amount'] as const;
export type ExpectationKind = (typeof EXPECTATION_KINDS)[number];

export const featureExpectationSchema = z.object({
  kind: z.enum(EXPECTATION_KINDS),
  value: z.number().nonnegative(),
  /** Normalised unit: `bytes`, `characters`, `pixels`, `seconds`, or the counted noun (`photos`, `points` …). */
  unit: z.string().min(1).max(40),
  /** True when an on-screen statement can be compared with it (sizes, lengths, dimensions, counts). */
  checkable: z.boolean(),
  /** The phrase it came from (at most 160 characters). */
  text: z.string().max(160),
});
export type FeatureExpectation = z.infer<typeof featureExpectationSchema>;

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
export const featureRecordSchema = z.object({
  id: idSchema,
  sectionNo: z.number().int().nonnegative(),
  section: z.string().max(200),
  group: z.string().max(160).nullable(),
  name: z.string().min(1).max(240),
  behaviour: z.string().max(600),
  status: z.enum(FEATURE_STATUSES),
  statusText: z.string().max(200),
  /** Implemented, but availability depends on approval, activation or rollout (counts as `may-be-active`). */
  gated: z.boolean(),
  activation: z.enum(FEATURE_ACTIVATIONS),
  active: z.boolean(),
  surface: z.enum(FEATURE_SURFACES),
  /** Feature Map area id (`targets/<project>/project.json` `featureMap[].id`), or null (platform / not app-facing). */
  area: z.string().max(60).nullable(),
  keywords: z.array(z.string().min(2).max(60)).max(12),
  expectations: z.array(featureExpectationSchema).max(8),
});
export type FeatureRecord = z.infer<typeof featureRecordSchema>;

export const featureCatalogueSchema = z.object({
  schema: z.literal('testingagent.features.v1'),
  project: z.string().max(60),
  generatedAt: z.string().max(40),
  /** sha256 of the source text (to tell catalogues apart; the text itself is never stored). */
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  features: z.array(featureRecordSchema).max(5000),
});
export type FeatureCatalogue = z.infer<typeof featureCatalogueSchema>;

/** A rule that sets the area: `section` and/or `feature` are case-insensitive regular expressions (feature = name + behaviour). */
export type AreaRule = {section?: string; feature?: string; area: string | null};
export type DistillOptions = {
  project: string;
  generatedAt?: string;
  sourceSha256: string;
  /** Rules tried in order (feature rules and section rules alike); the first match wins. */
  areaRules?: AreaRule[];
  /** The project's Feature Map: its vocabulary decides the area when no rule matched. */
  featureMap?: {id: string; name?: string; summary?: string; routes?: string[]; keyControls?: string[]}[];
  /** Extra UI synonyms: a word of a feature name -> words a control may show instead (`purchase` -> [`buy`]). */
  synonyms?: Record<string, string[]>;
};

export type InventoryRow = {sectionNo: number; section: string; group: string | null; text: string; statusText: string; line: number};
export type InventoryParse = {rows: InventoryRow[]; sections: {no: number; title: string}[]; skipped: {line: number; text: string}[]};

const STATUS_START = /^(?:Implemented|Platform support|Development complete|Partial|In progress|On hold|Halted|Verified|Developed)\b/;
const HEADER = /Feature and functionality|^\s*Development(?:\s+status)?\s*$|^\s*status\s*$/;
const SECTION = /^\s{0,3}(\d{1,3})\.\s+(\S.*)$/;
/** A line indented this far holds only right-column (status) text. */
const RIGHT_ONLY_INDENT = 24;

/** Join wrapped lines: a trailing hyphen joins without a space (`one-` + `to-one`). */
function joinWrapped(parts: string[]): string {
  let out = '';
  for (const p of parts.map(s => s.trim()).filter(Boolean)) out = !out ? p : /-$/.test(out) ? out + p : `${out} ${p}`;
  return out.replace(/\s+/g, ' ').trim();
}

function splitColumns(raw: string): {left: string; right: string} {
  const line = raw.replace(/\s+$/, '');
  const indent = line.length - line.trimStart().length;
  const body = line.trim();
  if (!body) return {left: '', right: ''};
  if (indent >= RIGHT_ONLY_INDENT) return {left: '', right: body};
  const parts = body.split(/\s{3,}/);
  if (parts.length >= 2) return {left: parts.slice(0, -1).join(' '), right: parts.at(-1)!};
  // A narrow table may leave only two spaces before a status cell.
  const two = /^(.*?\S)\s{2}(\S.*)$/.exec(body);
  if (two && STATUS_START.test(two[2]!)) return {left: two[1]!, right: two[2]!};
  return {left: body, right: ''};
}

/** Parse the two-column layout into rows (section, group, left text, status text). */
export function parseInventoryLayout(text: string): InventoryParse {
  const lines = String(text ?? '').replace(/\r/g, '').replace(/\f/g, '\n').split('\n');
  const rows: InventoryRow[] = [], sections: {no: number; title: string}[] = [], skipped: {line: number; text: string}[] = [];
  let section: {no: number; title: string} | undefined;
  let group: string | null = null;
  let block: {left: string; right: string; line: number}[] = [];
  let headingOpen = false;

  const flush = () => {
    const b = block;
    block = [];
    if (!b.length || !section) return;
    const lefts = b.map(x => x.left).filter(Boolean), rights = b.map(x => x.right).filter(Boolean);
    const first = b[0]!.line;
    if (!rights.length) {
      const t = joinWrapped(lefts);
      if (lefts.length === 1 && t.length <= 90 && !/[.:]$/.test(t)) group = t;
      else skipped.push({line: first, text: t.slice(0, 120)});
      return;
    }
    if (!lefts.length) { skipped.push({line: first, text: joinWrapped(rights).slice(0, 120)}); return; }
    rows.push({sectionNo: section.no, section: section.title, group, text: joinWrapped(lefts), statusText: joinWrapped(rights), line: first});
  };

  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    if (!raw.trim()) { flush(); headingOpen = false; return; }
    if (HEADER.test(raw)) { flush(); headingOpen = false; return; }
    const sec = SECTION.exec(raw);
    if (sec && splitColumns(raw).right === '') {
      flush();
      section = {no: Number(sec[1]), title: sec[2]!.trim()};
      sections.push(section);
      group = null;
      headingOpen = true;
      return;
    }
    if (headingOpen && section) {
      // A wrapped section heading ("… —" / "overview").
      section.title = joinWrapped([section.title, raw]);
      return;
    }
    const {left, right} = splitColumns(raw);
    block.push({left, right, line: lineNo});
  });
  flush();
  for (const s of sections) s.title = cleanSectionTitle(s.title);
  for (const r of rows) r.section = cleanSectionTitle(r.section);
  return {rows, sections, skipped};
}

/** Drop the page-continuation suffix (`— overview`, `— continued`) and trailing dashes. */
export function cleanSectionTitle(t: string): string {
  return t.replace(/\s*[—–-]\s*(?:overview|continued)\s*$/i, '').replace(/\s*[—–-]\s*$/, '').trim();
}

const GATED = /approval|activation|activate|rollout|roll-out|release|program|provider|depends|business|commercial/i;

/** Normalise a status cell (`Implemented; …`, `Development complete; currently hidden`, `On hold` …). */
export function normalizeStatus(statusText: string): {status: FeatureStatus; gated: boolean; activation: FeatureActivation} {
  const t = statusText.toLowerCase().replace(/\s+/g, ' ').trim();
  let status: FeatureStatus = 'unknown';
  if (/^on hold\b/.test(t)) status = 'on-hold';
  else if (/^halted\b/.test(t)) status = 'halted';
  else if (/currently hidden|\bhidden\b/.test(t)) status = 'hidden';
  else if (/rollout pending|^development complete/.test(t)) status = 'rollout-pending';
  else if (/^platform support/.test(t)) status = 'platform-support';
  else if (/^partial/.test(t)) status = 'partial';
  else if (/^in progress/.test(t)) status = 'in-progress';
  else if (/^(?:implemented|verified|developed|complete[d]?|done|live)\b/.test(t)) status = 'implemented';
  const note = t.replace(/^[^;—–]*[;—–]?/, '');
  const gated = status === 'implemented' && GATED.test(note) && !/device acceptance|refinement/.test(note);
  const unfinished = status === 'implemented' && /not fully|not delivered|not confirmed|incomplete/.test(note);
  const activation: FeatureActivation =
    status === 'hidden' || status === 'on-hold' || status === 'halted' ? 'inactive'
      : status === 'partial' || status === 'in-progress' || unfinished ? 'incomplete'
        : status === 'implemented' && !gated ? 'active' : 'may-be-active';
  return {status, gated, activation};
}

/** Verbs that start a feature a person does on a screen. */
const APP_VERBS = new Set(('attach show display open browse see view swipe tap double-tap choose select pick add edit delete remove share search find start join leave send reply like unlike ' +
  'follow unfollow block unblock report upload play pause resume switch create set change enter claim request invite scan save bookmark cancel end mute unmute ' +
  'call answer accept decline review manage watch read comment post publish sign log register reset update rate buy pay purchase redeem subscribe go ' +
  'use? filter sort tag mention react download preview import trim crop rearrange arrange pin unpin hide? archive restore? return track? write upload type').split(/\s+/)
  .filter(w => !w.endsWith('?')));
/** Verbs that start server/platform behaviour. */
const SERVICE_VERBS = new Set(('process verify keep apply count reject require compute calculate store sync synchronise synchronize log emit award raise allow enforce ' +
  'validate deduplicate cache schedule retry monitor deploy run rotate issue credit debit capture carry relay persist prevent protect encrypt hash expire ' +
  'generate index rank score serve route limit bound detect expose host back provision replicate scale migrate audit recover maintain isolate ' +
  'separate prioritise prioritize balance throttle clean purge refresh notify deliver handle avoid ensure').split(/\s+/));
const APP_BEHAVIOUR = /^(?:lets?|allows?|shows?|see|view|open|browse|choose|select|displays?|presents?|review|find|move|play|read|tap|add|post|send|share|watch|pick|switch|start|join|quickly|save|remove|write|turn|place|update)\b/i;
const SERVICE_BEHAVIOUR = /^(?:process(?:es)?|keeps?|applies|records?|stores?|counts?|computes?|calculates?|syncs?|logs?|emits?|enforces?|validates?|prevents?|protects?|rejects?|requires?|issues?|provides temporary|confirms?|checks?|runs?|maintains?|serves?|routes?|deploys?|backs up|restores?|replicates?|monitors?|bounds?|limits?|caps?)\b/i;

/** `app` / `service` / `unknown` from the first verb of the name, then of the behaviour. */
export function featureSurface(name: string, behaviour: string): FeatureSurface {
  const first = name.trim().toLowerCase().split(/[\s,]+/)[0]?.replace(/[^a-z-]/g, '') ?? '';
  if (APP_VERBS.has(first)) return 'app';
  if (SERVICE_VERBS.has(first)) return 'service';
  if (APP_BEHAVIOUR.test(behaviour.trim())) return 'app';
  if (SERVICE_BEHAVIOUR.test(behaviour.trim())) return 'service';
  return 'unknown';
}

/** Words that never identify a feature on a screen (verbs, qualifiers, function words). */
/** Verbs: not a keyword at the start of a name ("Start a voice call"), but kept later ("Rate with the rate button"). */
const VERB_STOP = new Set([...APP_VERBS, ...SERVICE_VERBS]);
const KEYWORD_STOP = new Set([...('a an the and or of for to in on at by with from into via per as is are be its it this that these those their your our ' +
  'available existing current configured supported relevant new own multiple individual selected recent other each every all any some more less ' +
  'when where while before after during without within between across using through about only also than then not no can may ' +
  'details information info item items list data status flow flows screen screens page pages surface surfaces option options action actions ' +
  'feature features functionality support supporting capability capabilities related associated represented tracked separately ' +
  'quickly gradually automatically correctly properly one two three single first last next previous later per-post ' +
  'another user full receive place use paused inaccessible unavailable possible required optional general basic').split(/\s+/)]);

/** Singular form of an English word (enough for UI nouns: `photos` -> `photo`, `categories` -> `category`). */
export function singular(w: string): string {
  if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(?:ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /(?:ss|us|is|ics)$/.test(w)) return w;
  if (w.length > 3 && /s$/.test(w)) return w.slice(0, -1);
  return w;
}

/** Lower-case words of a text in singular form: keyword matching singularises both sides. */
export function keywordTokens(text: string): string[] {
  return String(text ?? '').toLowerCase().replace(/[’']s\b/g, '').split(/[^a-z0-9]+/).filter(Boolean).map(singular);
}

/** Word units of a name: a hyphenated compound stays one unit (`top-up` -> `top up`), each part singular. */
function keywordUnits(text: string): string[] {
  return String(text ?? '').toLowerCase().replace(/[’']s\b/g, '').split(/[^a-z0-9-]+/).map(t => t.replace(/^-+|-+$/g, '')).filter(Boolean)
    .map(t => t.split('-').filter(Boolean).map(singular).join(' '));
}

/**
 * UI words for a feature: the content words of its name (verbs and qualifiers dropped) and adjacent pairs of them, in
 * singular form, quoted labels from the behaviour, and configured synonyms. At most 12.
 */
export function featureKeywords(name: string, behaviour = '', synonyms: Record<string, string[]> = {}): string[] {
  const out: string[] = [];
  const push = (w: string) => { const k = keywordTokens(w).join(' '); if (k.length >= 3 && k.length <= 60 && !out.includes(k)) out.push(k); };
  const content = (t: string) => t.length >= 3 && !KEYWORD_STOP.has(t) && !/^\d+$/.test(t) && !/ly$/.test(t);
  const kept: (string | null)[] = keywordUnits(name).map((t, i) => (content(t) && !(i === 0 && VERB_STOP.has(t)) ? t : null));
  for (let i = 0; i + 1 < kept.length; i++) if (kept[i] && kept[i + 1]) push(`${kept[i]} ${kept[i + 1]}`);
  for (const t of kept) if (t) push(t);
  for (const m of behaviour.matchAll(/[“"]([^”"]{2,40})[”"]/g)) push(m[1]!);
  if (!kept.some(Boolean)) {
    // No content word in the name: fall back to the behaviour's content words.
    for (const t of keywordUnits(behaviour)) if (t.length >= 4 && content(t)) push(t);
  }
  for (const t of [...out]) for (const s of synonyms[t] ?? []) push(s);
  return out.slice(0, 12);
}

const SIZE_UNIT: Record<string, number> = {b: 1, byte: 1, bytes: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3};
const DURATION_UNIT: Record<string, number> = {second: 1, seconds: 1, sec: 1, secs: 1, s: 1, minute: 60, minutes: 60, min: 60, mins: 60, hour: 3600, hours: 3600, day: 86400, days: 86400};
const LIMIT_WORDS = /(?:larger|bigger|longer|more|greater) than|up to|at most|maximum|max\.?|limit(?:ed|s)? to|bounds?(?: \w+){0,3} to|no more than|not exceed|exceed(?:s|ing)?|cap(?:ped)? at|under|within/i;

/**
 * Machine-checkable constraints in a feature's text: sizes (`5 MB`), lengths (`500 characters`), dimensions
 * (`4096 pixels`), counts with a limit word (`up to 9 photos`), durations (`30 seconds`) and other amounts (`30 points`).
 */
export function extractExpectations(text: string): FeatureExpectation[] {
  const out: FeatureExpectation[] = [];
  const t = text.replace(/\s+/g, ' ');
  const phrase = (index: number, length: number) => t.slice(Math.max(0, index - 60), index + length + 20).trim().slice(0, 160);
  const add = (e: FeatureExpectation) => { if (!out.some(o => o.kind === e.kind && o.value === e.value && o.unit === e.unit)) out.push(e); };
  for (const m of t.matchAll(/\b(\d+(?:\.\d+)?)\s*(kb|mb|gb|bytes?)\b/gi))
    add({kind: 'max-size', value: Number(m[1]) * SIZE_UNIT[m[2]!.toLowerCase()]!, unit: 'bytes', checkable: true, text: phrase(m.index!, m[0].length)});
  for (const m of t.matchAll(/\b(\d+)\s*(?:characters?|chars)\b/gi))
    add({kind: 'max-length', value: Number(m[1]), unit: 'characters', checkable: true, text: phrase(m.index!, m[0].length)});
  for (const m of t.matchAll(/\b(\d+)\s*(?:pixels?|px)\b/gi))
    add({kind: 'max-dimension', value: Number(m[1]), unit: 'pixels', checkable: true, text: phrase(m.index!, m[0].length)});
  for (const m of t.matchAll(/\b(\d+)[- ]?(seconds?|secs?|minutes?|mins?|hours?|days?)\b/gi))
    add({kind: 'duration', value: Number(m[1]) * DURATION_UNIT[m[2]!.toLowerCase()]!, unit: 'seconds', checkable: false, text: phrase(m.index!, m[0].length)});
  for (const m of t.matchAll(/\b(\d+)\s+(?:more\s+)?([a-z]{3,20})\b/gi)) {
    const noun = m[2]!.toLowerCase();
    if (/ly$/.test(noun) || /^(?:kb|mb|gb|bytes?|characters?|chars|pixels?|px|seconds?|secs?|minutes?|mins?|hours?|days?|november|december|january|february|march|april|may|june|july|august|september|october)$/.test(noun)) continue;
    if (/^(?:19|20)\d\d$/.test(m[1]!)) continue;
    const before = t.slice(Math.max(0, m.index! - 30), m.index!);
    const limited = LIMIT_WORDS.test(before);
    add({kind: limited ? 'max-count' : 'amount', value: Number(m[1]), unit: noun, checkable: limited, text: phrase(m.index!, m[0].length)});
  }
  return out.slice(0, 8);
}

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const words = (s: unknown) => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);

/** The area for a feature: the first matching rule, else the Feature Map entry whose vocabulary it shares most, else null. */
export function featureArea(f: {section: string; name: string; behaviour: string}, opts: Pick<DistillOptions, 'areaRules' | 'featureMap'>): string | null {
  const featureText = `${f.name} ${f.behaviour}`;
  for (const r of opts.areaRules ?? []) {
    const secOk = r.section === undefined || new RegExp(r.section, 'i').test(f.section);
    const featOk = r.feature === undefined || new RegExp(r.feature, 'i').test(featureText);
    if ((r.section !== undefined || r.feature !== undefined) && secOk && featOk) return r.area;
  }
  // The section decides (its features share an area); the feature's own name only when the section names no area.
  const vocabs = (opts.featureMap ?? []).map(e => ({id: e.id,
    vocab: new Set([...words(e.id), ...words(e.name), ...words(e.summary), ...(e.routes ?? []).flatMap(words), ...(e.keyControls ?? []).flatMap(words)].map(singular))}));
  for (const text of [f.section, f.name]) {
    const mine = new Set(words(text).map(singular).filter(w => !KEYWORD_STOP.has(w)));
    let best: {id: string; score: number} | undefined;
    for (const v of vocabs) {
      const score = [...mine].filter(w => v.vocab.has(w)).length;
      if (score > (best?.score ?? 0)) best = {id: v.id, score};
    }
    if (best) return best.id;
  }
  return null;
}

/** Rows -> catalogue records (ids `<section no>-<name slug>`, unique). */
export function distillInventory(parse: InventoryParse, opts: DistillOptions): FeatureCatalogue {
  const used = new Set<string>();
  const features: FeatureRecord[] = [];
  for (const r of parse.rows) {
    const dash = r.text.search(/\s[—–]\s/);
    const name = (dash >= 0 ? r.text.slice(0, dash) : r.text).trim().replace(/[.;:]$/, '');
    const behaviour = dash >= 0 ? r.text.slice(dash).replace(/^\s[—–]\s/, '').trim() : '';
    if (!name) continue;
    const {status, gated, activation} = normalizeStatus(r.statusText);
    let id = `${String(r.sectionNo).padStart(2, '0')}-${slugify(name).slice(0, 60)}`.replace(/-+$/, '');
    for (let k = 2; used.has(id); k++) id = `${id.replace(/-\d+$/, '')}-${k}`;
    used.add(id);
    const area = featureArea({section: r.section, name, behaviour}, opts);
    features.push({
      id, sectionNo: r.sectionNo, section: r.section.slice(0, 200), group: r.group?.slice(0, 160) ?? null, name: name.slice(0, 240), behaviour: behaviour.slice(0, 600),
      status, statusText: r.statusText.slice(0, 200), gated, activation, active: activation !== 'inactive',
      surface: featureSurface(name, behaviour), area,
      keywords: featureKeywords(name, behaviour, opts.synonyms), expectations: extractExpectations(`${name}. ${behaviour}`),
    });
  }
  return featureCatalogueSchema.parse({schema: 'testingagent.features.v1', project: opts.project, generatedAt: opts.generatedAt ?? new Date().toISOString(),
    sourceSha256: opts.sourceSha256, features});
}

/** Counts for a report: per status, per activation, per area, per surface. */
export function catalogueCounts(c: FeatureCatalogue) {
  const by = (key: (f: FeatureRecord) => string) => c.features.reduce<Record<string, number>>((acc, f) => { const k = key(f); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
  return {total: c.features.length, status: by(f => f.status), activation: by(f => f.activation), area: by(f => f.area ?? '(none)'), surface: by(f => f.surface),
    withExpectations: c.features.filter(f => f.expectations.length).length, sections: new Set(c.features.map(f => f.sectionNo)).size};
}

/* Run-time shapes (the job's feature brief and a finding's feature); helpers live in `feature-knowledge.ts`. */
export const featureBriefEntrySchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(240),
  area: z.string().max(60).nullable(),
  status: z.string().max(24),
  activation: z.enum(FEATURE_ACTIVATIONS),
  surface: z.enum(FEATURE_SURFACES).default('unknown'),
  keywords: z.array(z.string().min(2).max(60)).max(12),
  /** The expected behaviour (active features only), shown next to a finding as "expected". */
  behaviour: z.string().max(300).optional(),
  expectations: z.array(featureExpectationSchema).max(4).optional(),
  /** The prompt named it. */
  target: z.boolean().optional(),
});
export type FeatureBriefEntry = z.infer<typeof featureBriefEntrySchema>;
export const featureBriefSchema = z.object({
  /** First 16 hex of the catalogue's source sha256. */
  source: z.string().max(80),
  areas: z.array(z.string().max(60)).max(16),
  matched: z.array(idSchema).max(60),
  features: z.array(featureBriefEntrySchema).max(150),
  inactive: z.array(featureBriefEntrySchema).max(200),
});
export type FeatureBrief = z.infer<typeof featureBriefSchema>;

/** The feature a finding is attached to (incident details): what was expected next to what was observed. */
export const findingFeatureSchema = z.object({
  id: idSchema,
  name: z.string().max(240),
  status: z.string().max(24),
  expected: z.string().max(300).optional(),
  matchedBy: z.enum(['text', 'route']),
});
export type FindingFeature = z.infer<typeof findingFeatureSchema>;
