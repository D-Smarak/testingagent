/**
 * Pure classifier for "why did the app process die?" from a raw logcat dump.
 *
 * Input is logcat text in any of the formats the DeviceBroker allows (`threadtime` default, `epoch`, `time`, `brief`).
 * `-v epoch` right-aligns the seconds in a 19-character field (liblog `%19lld`), so its lines start with spaces: every
 * format is matched after leading whitespace.
 * Attribution is fail-closed: a crash or ANR is only charged to the app when the log line names the app package
 * (or one of its `pkg:<proc>` subprocesses) or carries the app pid. Other apps' crashes and ANRs are ignored.
 */

export type CrashKind = 'java-crash' | 'flutter-unhandled' | 'native-crash' | 'anr' | 'process-death-unknown' | 'none';

export type CrashVerdict = {
  kind: CrashKind;
  /** One line, no log payload beyond exception type / signal name. */
  reason: string;
  /** The few matching log lines (at most EXCERPT_MAX_LINES lines and EXCERPT_MAX_BYTES bytes). */
  excerpt: string[];
};

export type ClassifyCrashInput = {
  logcat: string;
  packageName: string;
  /** Pid of the app process that disappeared, when known. */
  pid?: string | number;
  /** True when the caller observed the process die; turns "no evidence" into `process-death-unknown`. */
  processDied?: boolean;
};

export const EXCERPT_MAX_LINES = 10;
export const EXCERPT_MAX_BYTES = 2048;
const LINE_MAX_CHARS = 300;

type LogLine = {raw: string; pid?: string; tag: string; msg: string};

const THREADTIME = /^\s*\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(?:\S+\s+)?(\d+)\s+\d+\s+[VDIWEFS]\s+(.*?)\s*:\s(.*)$/;
const EPOCH = /^\s*\d+\.\d+\s+(?:\S+\s+)?(\d+)\s+\d+\s+[VDIWEFS]\s+(.*?)\s*:\s(.*)$/;
const BRIEF = /^\s*(?:\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+)?[VDIWEFS]\/(.+?)\(\s*(\d+)\):\s?(.*)$/;

export function parseLogcatLine(raw: string): LogLine {
  const line = raw.replace(/\r$/, '');
  let m = THREADTIME.exec(line) ?? EPOCH.exec(line);
  if (m) return {raw: line, pid: m[1], tag: m[2].trim(), msg: m[3]};
  m = BRIEF.exec(line);
  if (m) return {raw: line, pid: m[2], tag: m[1].trim(), msg: m[3]};
  return {raw: line, tag: '', msg: line};
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function classifyCrash(input: ClassifyCrashInput): CrashVerdict {
  const pkg = input.packageName;
  const appPid = input.pid === undefined || input.pid === null || input.pid === '' ? undefined : String(input.pid);
  const lines = input.logcat.split('\n').filter(l => l.trim() && !/^-{5,} beginning of /.test(l)).map(parseLogcatLine);
  const ownPid = (pid: string | undefined) => appPid !== undefined && pid === appPid;
  const ownName = (name: string | undefined) => !!name && (name === pkg || name.startsWith(pkg + ':'));
  const pkgToken = new RegExp(`(?:^|[\\s>(\\[,])${escapeRe(pkg)}(?::[\\w.]+)?(?=$|[\\s<),\\]/])`);

  // 1. Java/Kotlin uncaught exception: AndroidRuntime "FATAL EXCEPTION" followed by "Process: <pkg>, PID: <n>".
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.tag !== 'AndroidRuntime' && l.tag !== '') continue;
    if (!/FATAL EXCEPTION/.test(l.msg)) continue;
    const block = [l];
    for (let j = i + 1; j < lines.length && block.length < 8; j++) {
      if (lines[j].tag === l.tag && lines[j].pid === l.pid) block.push(lines[j]);
    }
    const proc = block.map(b => /Process:\s*([\w.:]+),\s*PID:\s*(\d+)/.exec(b.msg)).find(Boolean);
    const owned = proc ? ownName(proc[1]) || ownPid(proc[2]) : ownPid(l.pid);
    if (!owned) continue;
    const exc = block.map(b => /^\s*((?:[a-zA-Z_$][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error|Throwable)\w*)/.exec(b.msg)).find(Boolean);
    const thread = /FATAL EXCEPTION:\s*(.+)$/.exec(l.msg)?.[1]?.trim();
    return verdict('java-crash', `Uncaught ${exc?.[1] ?? 'JVM exception'}${thread ? ` on thread ${thread}` : ''}`, block);
  }

  // 2. Native crash: libc "Fatal signal N (SIGxxx) ... pid P (name)" or debuggerd tombstone ">>> <pkg> <<<".
  const nativeHits: LogLine[] = [];
  let signalName: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fatal = /Fatal signal \d+ \((SIG\w+)\).*?\bpid (\d+) \(([^)]*)\)/.exec(l.msg);
    if (fatal && (ownPid(fatal[2]) || ownName(fatal[3]))) {
      signalName ??= fatal[1];
      nativeHits.push(l);
      continue;
    }
    const tomb = /\bpid:\s*(\d+),\s*tid:\s*\d+,\s*name:.*>>>\s*(\S+)\s*<<</.exec(l.msg);
    if (tomb && (ownPid(tomb[1]) || ownName(tomb[2]))) {
      nativeHits.push(l);
      // The signal and abort message follow the tombstone header from the same crash_dump pid.
      for (let j = i + 1; j < lines.length && j < i + 12; j++) {
        if (lines[j].pid !== l.pid) continue;
        const sig = /\bsignal \d+ \((SIG\w+)\)/.exec(lines[j].msg);
        if (sig) { signalName ??= sig[1]; nativeHits.push(lines[j]); }
        else if (/Abort message:/.test(lines[j].msg)) nativeHits.push(lines[j]);
      }
    }
  }
  if (nativeHits.length) return verdict('native-crash', `Native crash (${signalName ?? 'fatal signal'})`, nativeHits);

  // 3. ANR: ActivityManager "ANR in <pkg>" (system_server pid), am_anr event, or the app's own SIGQUIT dump.
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const anr = /\bANR in ([\w.:]+)/.exec(l.msg);
    if (anr) {
      if (!ownName(anr[1])) continue;
      const block = [l];
      for (let j = i + 1; j < lines.length && block.length < 4; j++) {
        if (lines[j].pid === l.pid && lines[j].tag === l.tag && /^\s*(PID|Reason):/.test(lines[j].msg)) block.push(lines[j]);
      }
      const why = block.map(b => /^\s*Reason:\s*(.*)$/.exec(b.msg)?.[1]).find(Boolean);
      const kindOfAnr = why ? /^(Input dispatching timed out|executing service|Broadcast of|ContentProvider not responding|bg anr|Application is not responding)/i.exec(why)?.[1] : undefined;
      return verdict('anr', `Application Not Responding${kindOfAnr ? ` (${kindOfAnr})` : ''}`, block);
    }
    if (l.tag === 'am_anr' && pkgToken.test(l.msg)) return verdict('anr', 'Application Not Responding (am_anr event)', [l]);
  }
  const sigquit = lines.filter(l => ownPid(l.pid) && /reacting to signal 3\b|Wrote stack traces to tombstoned/i.test(l.msg));
  if (sigquit.length) return verdict('anr', 'Application Not Responding (app dumped stack traces on SIGQUIT)', sigquit);

  // 4. Dart unhandled exception from the app's own Flutter engine. Debug, profile and release builds all print it through
  //    the engine log (tag `flutter`, error level): `[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled
  //    Exception: Bad state: …`, one logcat line per message line. Charged to the app by pid only.
  for (const l of lines) {
    if (!ownPid(l.pid) || !/Unhandled Exception/.test(l.msg)) continue;
    // The error's type: `FormatException`, or a short `toString()` prefix such as `Bad state` (StateError).
    const type = /Unhandled Exception:\s*([A-Za-z_$][\w$<>]*(?: [a-z][\w]*){0,3})(?=:)/.exec(l.msg)?.[1]
      ?? /Unhandled Exception:\s*([A-Za-z_$][\w$<>]*)/.exec(l.msg)?.[1];
    return verdict('flutter-unhandled', `Dart unhandled exception${type ? ` (${type})` : ''}`, [l]);
  }

  if (input.processDied) {
    return {kind: 'process-death-unknown', reason: 'App process exited without a crash, native signal or ANR in logcat', excerpt: []};
  }
  return {kind: 'none', reason: 'No crash evidence for the app in logcat', excerpt: []};
}

function verdict(kind: CrashKind, reason: string, hits: LogLine[]): CrashVerdict {
  const excerpt: string[] = [];
  let bytes = 0;
  for (const h of hits) {
    if (excerpt.length >= EXCERPT_MAX_LINES) break;
    const line = h.raw.length > LINE_MAX_CHARS ? h.raw.slice(0, LINE_MAX_CHARS - 1) + '…' : h.raw;
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + size > EXCERPT_MAX_BYTES) break;
    excerpt.push(line);
    bytes += size;
  }
  return {kind, reason: reason.replace(/\s+/g, ' ').slice(0, 200), excerpt};
}

/** Crash kinds that keep the existing `app-crash` defect behaviour. */
export const isAppCrashKind = (k: CrashKind) => k === 'java-crash' || k === 'native-crash' || k === 'flutter-unhandled';
