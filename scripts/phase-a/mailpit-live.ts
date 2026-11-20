// Live B5 exercise for the Mailpit helper. Evidence records outcomes only: OTP values and link tokens are never written.
// 1. TestingAgent's own `mail-test` Mailpit: SMTP send -> waitForMessage -> extract -> clear.
// 2. Local NepoLive (isolated nepolive-ta stack): forgot-password for the throwaway synthetic account lands in its
//    Mailpit; the extracted code is checked with the verify endpoint (password is NOT reset); only that message is deleted.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {Agent, fetch as undiciFetch} from 'undici';
import {Mailpit, extractOtpOrLink} from '../../packages/worker/src/shared/mailpit.ts';
import {state} from '../../packages/worker/src/runtime.ts';

const own = {api: process.env.TA_MAILPIT ?? 'http://127.0.0.1:18025', smtpPort: Number(process.env.TA_MAILPIT_SMTP ?? 11025)};
const target = {origin: process.env.TA_TARGET_ORIGIN ?? 'https://localhost:8443', mailpit: process.env.TA_TARGET_MAILPIT ?? 'http://127.0.0.1:18035', account: process.env.TA_TARGET_ACCOUNT ?? 'ta-bruteforce@testingagent.invalid'};
const report: any = {time: new Date().toISOString()};

function smtpSend(port: number, from: string, to: string, subject: string, body: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const script = [`EHLO testingagent.local`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, 'DATA', `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\n${body}\r\n.`, 'QUIT'];
    let step = 0;
    socket.setTimeout(10_000, () => socket.destroy(Error('SMTP timeout')));
    socket.on('data', d => {
      const code = Number(d.toString().slice(0, 3));
      if (code >= 400) return socket.destroy(Error('SMTP error ' + code));
      if (step < script.length) socket.write(script[step++] + '\r\n');
    });
    socket.on('close', () => (step >= script.length ? resolve() : reject(Error('SMTP closed early'))));
    socket.on('error', reject);
  });
}

// 1. Own Mailpit round trip.
try {
  const mp = new Mailpit(own.api);
  const since = new Date();
  const code = String(100000 + Math.floor(Math.random() * 899999));
  await smtpSend(own.smtpPort, 'noreply@testingagent.invalid', 'otp-check@testingagent.invalid', 'Your verification code',
    `Hello,\r\nYour verification code is ${code}. It expires in 10 minutes.\r\nOr open https://localhost:8443/reset?token=synthetic-${code}\r\n`);
  const msg = await mp.waitForMessage({to: 'otp-check@testingagent.invalid', since, timeoutMs: 15_000});
  const found = extractOtpOrLink(msg, {digits: 6, linkHost: 'localhost'});
  await mp.clear([msg.ID]);
  const after = await mp.search('to:"otp-check@testingagent.invalid"');
  report.ownMailpit = {version: (await mp.info()).Version, delivered: true, otpMatched: found.otp === code, linkFound: found.links.length === 1, clearedMessage: after.length === 0};
} catch (e) {
  report.ownMailpit = {error: String(e)};
}

// 2. Real local NepoLive email flow.
try {
  const mp = new Mailpit(target.mailpit);
  const dispatcher = new Agent({connect: {rejectUnauthorized: false}});
  const post = (p: string, body: unknown) => undiciFetch(target.origin + p, {method: 'POST', dispatcher, headers: {'content-type': 'application/json', 'x-testingagent-run': 'b5-mailpit-live'}, body: JSON.stringify(body)});
  const since = new Date();
  const forgot = await post('/api/v1/usermanagement/auth/forgot-password/', {email_or_phone: target.account});
  report.nepolive = {forgotPasswordStatus: forgot.status};
  const msg = await mp.waitForMessage({to: target.account, since, timeoutMs: 45_000});
  const found = extractOtpOrLink(msg, {digits: 6});
  report.nepolive.subject = msg.Subject;
  report.nepolive.otpExtracted = !!found.otp;
  report.nepolive.linkHosts = [...new Set(found.links.map(l => new URL(l).hostname))];
  if (found.otp) {
    const verify = await post('/api/v1/usermanagement/auth/verify-reset-code/', {email_or_phone: target.account, code: found.otp});
    report.nepolive.verifyResetCodeStatus = verify.status;
    const wrong = await post('/api/v1/usermanagement/auth/verify-reset-code/', {email_or_phone: target.account, code: found.otp === '000000' ? '111111' : '000000'});
    report.nepolive.wrongCodeStatus = wrong.status;
  }
  await mp.clear([msg.ID]);
  report.nepolive.deletedOnlyThisMessage = true;
  report.nepolive.passwordReset = false;
  await dispatcher.close();
} catch (e) {
  report.nepolive = {...(report.nepolive ?? {}), error: String(e)};
}

const out = path.join(state, 'reports/phase-a/wave-1/mailpit-live.json');
fs.mkdirSync(path.dirname(out), {recursive: true});
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
