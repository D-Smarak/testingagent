import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type pg from 'pg';
import {config, redact} from '../config.ts';
import {setting} from '../db/settings.ts';
import {accountQuota, accountQuotaExhausted, gateway} from '../models.ts';
import {ROUTER_MODEL, type ModelProbe} from '../../../../packages/contracts/src/models.ts';

/** A solid-colour PNG generated in memory, so the vision probe needs no file and leaks nothing. */
export function solidPng(size: number, rgb: [number, number, number]) {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3).map((_, i) => rgb[i % 3])]);
  const raw = Buffer.concat(Array.from({length: size}, () => row));
  const crcTable = Array.from({length: 256}, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const verdictTool = {type: 'function', function: {name: 'record_probe', description: 'Record the probe answer.', parameters: {type: 'object', properties: {value: {type: 'string'}}, required: ['value'], additionalProperties: false}}};

async function call(pool: pg.Pool, model: string, content: any[], timeoutMs: number) {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO model_usage(id,job_id,model,status,reserved_usd,tier,attempt) VALUES($1,NULL,$2,'reserved',0,'probe',0)", [id, model]);
  const started = Date.now();
  try {
    const r = await gateway.send(config.openrouterUrl + '/chat/completions', {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + (await gateway.key()), 'Content-Type': 'application/json', 'X-Title': 'TestingAgent model probe'},
      body: JSON.stringify({
        model, max_tokens: 256, stream: false, usage: {include: true}, plugins: [],
        provider: {max_price: {prompt: 0, completion: 0, request: 0, image: 0}},
        messages: [{role: 'user', content}], tools: [verdictTool], tool_choice: {type: 'function', function: {name: 'record_probe'}},
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json: any = await r.json().catch(() => ({}));
    const status = r.ok ? 'settled' : 'failed';
    await pool.query('UPDATE model_usage SET status=$2,actual_usd=$3,input_tokens=$4,output_tokens=$5,outcome=$6,error=$7 WHERE id=$1', [
      id, status, Number(json.usage?.cost ?? 0) || 0, json.usage?.prompt_tokens ?? 0, json.usage?.completion_tokens ?? 0,
      r.ok ? 'probe' : 'probe:' + r.status, r.ok ? null : redact(JSON.stringify(json.error ?? {})).slice(0, 300),
    ]);
    const quota = r.status === 429 ? accountQuotaExhausted(json) : undefined;
    if (quota) Object.assign(accountQuota, quota);
    if (!r.ok) return {ok: false as const, error: quota ? `account quota exhausted until ${new Date(quota.until).toISOString()}` : `HTTP ${r.status}: ` + redact(JSON.stringify(json.error ?? {})).slice(0, 200), ms: Date.now() - started};
    const args = json.choices?.[0]?.message?.tool_calls?.find((t: any) => t.function?.name === 'record_probe')?.function?.arguments;
    let value: string | undefined;
    try {
      value = String(JSON.parse(args).value ?? '');
    } catch {}
    return {ok: true as const, value, cost: Number(json.usage?.cost ?? 0), ms: Date.now() - started};
  } catch (e) {
    await pool.query("UPDATE model_usage SET status='failed',actual_usd=0,outcome='probe:transport',error=$2 WHERE id=$1", [id, redact(String(e)).slice(0, 300)]);
    return {ok: false as const, error: redact(String(e)).slice(0, 200), ms: Date.now() - started};
  }
}

/**
 * Live admission probe for one candidate: catalog $0 price, tool calling, forced tool choice, a forced
 * structured verdict, and (for image-capable models) a real image question. Results are stored in the
 * `modelProbes` setting; the gateway only fails over to candidates with a fresh passing probe.
 */
export async function probeModel(pool: pg.Pool, model: string, opts: {image?: boolean; timeoutMs?: number} = {}): Promise<ModelProbe> {
  const budget = await setting('budget', pool);
  const base: ModelProbe = {model, probedAt: new Date().toISOString(), pass: false, zeroPrice: false, tools: false, toolChoice: false, image: false, structuredVerdict: false};
  const done = async (probe: ModelProbe) => {
    await pool.query("UPDATE settings SET value=COALESCE(value,'{}'::jsonb)||jsonb_build_object($1::text,$2::jsonb) WHERE key='modelProbes'", [model, JSON.stringify(probe)]);
    return probe;
  };
  if (ROUTER_MODEL.test(model)) return done({...base, error: 'Auto routers are not admissible'});
  const entry = (await gateway.catalog(true)).data.find((m: any) => m.id === model);
  if (!entry) return done({...base, error: 'Not in the live catalog'});
  const params: string[] = entry.supported_parameters ?? [];
  const probe: ModelProbe = {
    ...base,
    zeroPrice: [entry.pricing?.prompt, entry.pricing?.completion, entry.pricing?.request || 0, entry.pricing?.image || 0].every((v: any) => Number(v) === 0),
    tools: params.includes('tools'), toolChoice: params.includes('tool_choice'), image: !!entry.architecture?.input_modalities?.includes('image'),
  };
  if (budget?.freeOnly && !probe.zeroPrice) return done({...probe, error: 'Free-only policy: nonzero catalog price; not called'});
  if (!probe.tools || !probe.toolChoice) return done({...probe, error: 'Lacks tool calling or forced tool choice; not called'});
  // An exhausted account quota says nothing about this model: do not overwrite an earlier verdict with a failure.
  if (budget?.freeOnly && accountQuota.until > Date.now()) return {...probe, error: `Not probed: account free quota exhausted until ${new Date(accountQuota.until).toISOString()}`};
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const text = await call(pool, model, [{type: 'text', text: 'Bounded integration probe. Call record_probe exactly once with value READY.'}], timeoutMs);
  probe.latencyMs = text.ms;
  if (!text.ok) return done({...probe, error: text.error});
  probe.structuredVerdict = text.value === 'READY';
  if (opts.image && probe.image) {
    const png = solidPng(32, [220, 20, 20]).toString('base64');
    const vision = await call(pool, model, [
      {type: 'text', text: 'Bounded integration probe. The image is one solid colour. Call record_probe with value set to that colour as one lowercase English word.'},
      {type: 'image_url', image_url: {url: 'data:image/png;base64,' + png}},
    ], timeoutMs);
    probe.imageVerdict = vision.ok && /\bred\b/i.test(vision.value ?? '');
    if (!vision.ok) probe.error = 'image: ' + vision.error;
  }
  probe.pass = probe.zeroPrice && probe.structuredVerdict && (!opts.image || probe.imageVerdict === true);
  if (!probe.pass && !probe.error) probe.error = probe.structuredVerdict ? 'Image verdict wrong or missing' : 'Forced structured verdict missing or wrong';
  return done(probe);
}
