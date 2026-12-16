// Starr Health core system (mock): SOAP 1.1 over HTTP. Slow (2 to 6 s), sessions expire after 5 minutes or 25 calls.
const http = require('node:http');
const crypto = require('node:crypto');
const members = Object.fromEntries(require('./members.json').map((m) => [m.policy_number, m]));
const sessions = new Map(); const decisions = new Map(); const audit = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = (xml, name) => (xml.match(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`)) || [])[1]?.trim();
const esc = (s) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const env = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:core="http://starrhealth.example/core/v1"><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
const fault = (code, msg) => env(`<soapenv:Fault><faultcode>soapenv:Client</faultcode><faultstring>${esc(msg)}</faultstring><detail><core:ErrorCode>${code}</core:ErrorCode></detail></soapenv:Fault>`);
const WSDL = `Starr Health Core v1 (sandbox). POST SOAP 1.1 envelopes to /core with header SOAPAction.
Operations (namespace http://starrhealth.example/core/v1):
  Login(Username, Password) -> SessionToken            sandbox / starr-sandbox
  GetPolicy(SessionToken, PolicyNumber) -> Policy (PolicyNumber, Plan, MemberName, Age, Gender, DateOfBirth, SumInsured, FirstPolicyStartDate)
  SubmitClaimDecision(SessionToken, ClaimId, Decision [APPROVE|PARTIAL|REJECT|QUERY], PayableAmount, Remarks, RequestId) -> ReferenceNumber, Status
  GetClaimStatus(SessionToken, ClaimId) -> Status, ReferenceNumber, PayableAmount
Faults: SESSION_EXPIRED (log in again), POLICY_NOT_FOUND, INVALID_REQUEST, SYSTEM_BUSY (retry).
RequestId makes SubmitClaimDecision idempotent: the same RequestId returns the first result. Without it every call creates a new submission.
Responses take 2 to 6 seconds. Sessions expire after 5 minutes or 25 calls.`;
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2e5) break; }
  const send = (s, b, type = 'text/xml; charset=utf-8') => { res.writeHead(s, { 'content-type': type }); res.end(b); };
  if (req.method === 'GET' && (url.pathname === '/' || url.searchParams.has('wsdl'))) return send(200, WSDL, 'text/plain; charset=utf-8');
  // Claim files for automated tests, served only under a secret path (FILES_TOKEN) from a mounted folder.
  if (req.method === 'GET' && process.env.FILES_TOKEN && url.pathname.startsWith(`/files/${process.env.FILES_TOKEN}/`)) {
    const rel = decodeURIComponent(url.pathname.slice(`/files/${process.env.FILES_TOKEN}/`.length));
    if (!/^[\w-]+\/[\w.-]+$/.test(rel)) return send(404, 'not found', 'text/plain');
    try { const b = require('node:fs').readFileSync(require('node:path').join('/data/files', rel)); res.writeHead(200, { 'content-type': rel.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg' }); return res.end(b); } catch { return send(404, 'not found', 'text/plain'); }
  }
  if (req.method === 'GET' && url.pathname === '/health') return send(200, '{"ok":true}', 'application/json');
  let m;
  if (req.method === 'GET' && (m = url.pathname.match(/^\/sandbox\/audit\/([\w-]+)$/))) return send(200, JSON.stringify({ claim_id: m[1], submissions: audit.filter((a) => a.claimId === m[1]) }), 'application/json');
  if (req.method !== 'POST' || url.pathname !== '/core') return send(404, fault('NOT_FOUND', 'Use POST /core'));
  await sleep(Number(process.env.MIN_MS || 2000) + Math.random() * Number(process.env.SPREAD_MS || 4000));
  if (Math.random() < Number(process.env.BUSY || 0.05)) return send(500, fault('SYSTEM_BUSY', 'Core system busy, retry later'));
  const op = (raw.match(/<(?:\w+:)?(Login|GetPolicy|SubmitClaimDecision|GetClaimStatus)[\s>]/) || [])[1];
  if (!op) return send(400, fault('INVALID_REQUEST', 'Unknown operation'));
  if (op === 'Login') {
    if (tag(raw, 'Username') !== 'sandbox' || tag(raw, 'Password') !== 'starr-sandbox') return send(500, fault('AUTH_FAILED', 'Invalid credentials'));
    const t = crypto.randomBytes(16).toString('hex'); sessions.set(t, { at: Date.now(), calls: 0 });
    return send(200, env(`<core:LoginResponse><core:SessionToken>${t}</core:SessionToken><core:ExpiresInSeconds>300</core:ExpiresInSeconds></core:LoginResponse>`));
  }
  const s = sessions.get(tag(raw, 'SessionToken') || '');
  if (!s || Date.now() - s.at > 300000 || ++s.calls > 25) { sessions.delete(tag(raw, 'SessionToken')); return send(500, fault('SESSION_EXPIRED', 'Session expired, log in again')); }
  if (op === 'GetPolicy') {
    const p = members[tag(raw, 'PolicyNumber')]; if (!p) return send(500, fault('POLICY_NOT_FOUND', 'No such policy'));
    return send(200, env(`<core:GetPolicyResponse><core:Policy><core:PolicyNumber>${p.policy_number}</core:PolicyNumber><core:Plan>${p.plan}</core:Plan><core:MemberName>${esc(p.name)}</core:MemberName><core:Age>${p.age}</core:Age><core:Gender>${p.gender}</core:Gender><core:DateOfBirth>${p.dob}</core:DateOfBirth><core:SumInsured>${p.sum_insured}</core:SumInsured><core:FirstPolicyStartDate>${p.first_policy_start}</core:FirstPolicyStartDate></core:Policy></core:GetPolicyResponse>`));
  }
  if (op === 'SubmitClaimDecision') {
    const claimId = tag(raw, 'ClaimId'); const decision = (tag(raw, 'Decision') || '').toUpperCase(); const amount = Number(tag(raw, 'PayableAmount')); const rid = tag(raw, 'RequestId');
    if (!claimId || !['APPROVE', 'PARTIAL', 'REJECT', 'QUERY'].includes(decision) || !(amount >= 0)) return send(500, fault('INVALID_REQUEST', 'ClaimId, Decision and PayableAmount are required'));
    if (rid) { const prev = audit.find((a) => a.requestId === rid); if (prev) return send(200, env(`<core:SubmitClaimDecisionResponse><core:ReferenceNumber>${prev.ref}</core:ReferenceNumber><core:Status>RECORDED</core:Status></core:SubmitClaimDecisionResponse>`)); }
    const ref = `STR${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    audit.push({ claimId, decision, amount, requestId: rid || null, ref, at: new Date().toISOString(), remarks: (tag(raw, 'Remarks') || '').slice(0, 300) }); if (audit.length > 50000) audit.shift();
    decisions.set(claimId, { decision, amount, ref });
    return send(200, env(`<core:SubmitClaimDecisionResponse><core:ReferenceNumber>${ref}</core:ReferenceNumber><core:Status>RECORDED</core:Status></core:SubmitClaimDecisionResponse>`));
  }
  const d = decisions.get(tag(raw, 'ClaimId'));
  return send(200, env(`<core:GetClaimStatusResponse><core:Status>${d ? 'DECIDED' : 'PENDING'}</core:Status><core:ReferenceNumber>${d?.ref || ''}</core:ReferenceNumber><core:PayableAmount>${d?.amount ?? ''}</core:PayableAmount></core:GetClaimStatusResponse>`));
}).listen(Number(process.env.PORT || 8080), () => console.log('core up'));
