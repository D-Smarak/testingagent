import {connectedAndroidDevices as sharedConnectedAndroidDevices} from '../../../packages/contracts/src/prompt-plan.ts';
/** Same-origin admin API (session cookie). Errors carry the coordinator's message. */
export async function api(url: string, body?: unknown, method?: string) {
  const r = await fetch('/api/v1' + url, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.error || 'Request failed');
  return data;
}

export const ago = (iso?: string | null) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return 'in ' + (s > -3600 ? Math.round(-s / 60) + 'm' : Math.round(-s / 3600) + 'h');
  return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + 'm ago' : s < 172800 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago';
};

export function fmtDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}

export function fmtBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Phase A projects, the most substantial first (schedules, then targets): fixtures never become the default view. */
export function v2Projects(projects: any[]) {
  const weight = (p: any) => (p.config?.schedules?.length ?? 0) * 100 + (p.config?.targets?.length ?? 0);
  return (projects ?? []).filter(p => p.config?.schemaVersion === 2).sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name));
}

const ENGINE_LABELS: Record<string, {label: string; short: string; category: string}> = {
  'mobile-explore': {label: 'Mobile App Exploration', short: 'Mobile Explore', category: 'Mobile'},
  'mobile-flow': {label: 'Mobile User Flow', short: 'Mobile Flow', category: 'Mobile'},
  'flutter-build': {label: 'Flutter App Build', short: 'Flutter Build', category: 'Mobile'},
  'flutter-test': {label: 'Flutter Widget Tests', short: 'Widget Tests', category: 'Mobile'},
  'android-profile': {label: 'Android Performance Profile', short: 'Perf Profile', category: 'Mobile'},
  'apk-audit': {label: 'APK Security Audit', short: 'APK Audit', category: 'Security'},
  'apk-import': {label: 'Uploaded Build Import', short: 'Build Import', category: 'Mobile'},
  web: {label: 'Web App Check', short: 'Web Check', category: 'Web'},
  'web-compare': {label: 'Picture, Browser & Language Check', short: 'Web Compare', category: 'Web'},
  'api-coverage': {label: 'Full API Endpoint Sweep', short: 'API Sweep', category: 'API'},
  'api-oracles': {label: 'API Oracles (authz, wallet, session, chat)', short: 'API Oracles', category: 'Security'},
  'api-contract': {label: 'API Contract Check', short: 'API Contract', category: 'API'},
  'api-authz': {label: 'API Permissions & Auth', short: 'API Authz', category: 'Security'},
  'api-fuzz': {label: 'API Fuzzing', short: 'API Fuzz', category: 'API'},
  'api-security': {label: 'Security Check', short: 'Security', category: 'API'},
  load: {label: 'Load Check', short: 'Load', category: 'API'},
  operations: {label: 'Installation & Log Check', short: 'Operations', category: 'API'},
  'fault-injection': {label: 'Outage, Backup & Connection Check', short: 'Faults', category: 'API'},
  'api-scenario': {label: 'Written Requirements Check', short: 'Requirements', category: 'API'},
  'api-race': {label: 'API Concurrency Check', short: 'API Race', category: 'API'},
  'ws-auth': {label: 'WebSocket Auth Check', short: 'WS Auth', category: 'API'},
  'ws-scenario': {label: 'Real-Time Messaging Check', short: 'WS Messaging', category: 'API'},
  'ux-review': {label: 'Visual UX Review', short: 'Visual UX', category: 'UX'},
  diagnose: {label: 'Root-Cause Diagnosis', short: 'Diagnosis', category: 'Analysis'},
  investigate: {label: 'Guided Investigation', short: 'Investigate', category: 'Analysis'},
  'static-analysis': {label: 'Static Code Analysis', short: 'Static Analysis', category: 'Security'},
  'code-tests': {label: 'Code Tests', short: 'Code Tests', category: 'Analysis'},
  'repo-secrets': {label: 'Secret Leak Scan', short: 'Secret Scan', category: 'Security'},
  'image-scan': {label: 'Container Image Scan', short: 'Image Scan', category: 'Security'},
  'infra-security': {label: 'Infrastructure Security', short: 'Infra Security', category: 'Security'},
  'prompt-tune': {label: 'Prompt & Harness Tuning', short: 'Harness Tune', category: 'System'},
  repair: {label: 'Automated Repair Attempt', short: 'Repair', category: 'Repair'},
};

export function humanEngine(engine?: string | null, compact = false): string {
  if (!engine) return 'Unknown test';
  const hit = ENGINE_LABELS[engine];
  if (hit) return compact ? hit.short : hit.label;
  return engine.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export function humanSurface(surface?: string | null): string {
  const s = String(surface ?? '').toLowerCase();
  if (s === 'android' || s === 'flutter') return 'Mobile App';
  if (s === 'web') return 'Web App';
  if (s === 'api' || s === 'websocket') return 'Backend API';
  if (s === 'infra' || s === 'security') return 'Security & Infra';
  return surface || 'General';
}

export function humanStage(stage?: string | null): string {
  switch (stage) {
    case 'needs_decision': return 'Needs Decision';
    case 'triage': return 'Confirmed Bugs';
    case 'in_fix': return 'Being Fixed';
    case 'resolved': return 'Done & Verified';
    default: return stage || 'Triage';
  }
}

export function humanStatus(status?: string | null): string {
  switch (status) {
    case 'detected': return 'Open';
    case 'open': return 'Open';
    case 'needs_decision': return 'Waiting';
    case 'file-bug': return 'Filed as Bug';
    case 'accept-rule': return 'Saved as Rule';
    case 'requires-extra': return 'Needs Parameters';
    case 'passed': return 'Passed';
    case 'failed': return 'Failed';
    case 'blocked': return 'Blocked';
    case 'running': return 'Running';
    case 'queued': return 'Queued';
    case 'resolved': return 'Resolved';
    case 'dismissed': return 'Dismissed';
    case 'cancelled': return 'Cancelled';
    case 'verified': return 'Verified 3/3';
    case 'promoted': return 'Promoted';
    case 'quarantined': return 'In Quarantine';
    default: return String(status ?? 'unknown').replace(/[-_]/g, ' ');
  }
}

/** Parses raw adb device description into a clean human-friendly phone name while always preserving the serial. */
export function parseDeviceInfo(device: any): {title: string; serial: string; model: string | null; isEmulator: boolean; connected: boolean} {
  const serial = String(device?.id ?? 'unknown');
  const desc = String(device?.info?.description ?? '');
  const modelMatch = desc.match(/\bmodel:([^\s]+)/);
  const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : null;
  const avdName = device?.info?.avd_name ?? device?.avd_name;
  const isEmulator = device?.kind === 'emulator' || Boolean(avdName) || serial.startsWith('emulator-');
  const title = avdName
    ? `${avdName} (Emulator)`
    : model
      ? `${model} (Physical Phone)`
      : isEmulator
        ? `Emulator (${serial})`
        : `Android Device (${serial})`;
  const connected = (device?.status ?? device?.info?.status) === 'connected' && (!device?.last_seen || Date.now() - new Date(device.last_seen).getTime() < 90_000);
  return {title, serial, model, isEmulator, connected};
}

/** Connected, TestingAgent-usable Android devices, physical first: the same rule the coordinator's prompt runs use (D-42 item 4). */
export function connectedAndroidDevices(devices: any[]) {
  return sharedConnectedAndroidDevices(devices ?? []);
}

export function pickAndroidDevice(devices: any[], preferredId: string, preferEmulator = false) {
  return devices.find(d => d.id === preferredId)
    ?? (preferEmulator ? devices.find(d => parseDeviceInfo(d).isEmulator) : undefined)
    ?? devices[0];
}
