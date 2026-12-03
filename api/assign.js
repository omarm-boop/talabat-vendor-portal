const { google } = require('googleapis');
const { verifyRequest } = require('../lib/verify');
const { setCors } = require('../lib/cors');
const { loadTeamMembers, setLeave } = require('../lib/team');
const { notifyAndRecord, ticketsFromRows } = require('../lib/notify-team');
const { Redis } = require('@upstash/redis');

let redis = null;
function getRedis() {
  if (!redis) redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return redis;
}

const SHEET_ID = '1MlxEtSPmPcc4Usq13w9CWedvNMws0Un2XD6QNaazSiQ';
const TAB      = 'Sheet1';

module.exports = async function handler(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' });
  const sess = await verifyRequest(req);
  if (!sess) return res.status(401).json({ error: 'Unauthorized' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e) {} }

  // Team leave: set / clear a person's leave, and move their open requests to the people who are at work (monitors only)
  if (body && (body.action === 'leave' || body.action === 'reassign-open')) return handleTeamAction(req, res, sess, body);

  const { rowIndex, assignee, priority } = body || {};
  if (!rowIndex) return res.status(400).json({ error: 'rowIndex is required' });

  // ── SET PRIORITY (monitor-only) ───────────────────────────────────────────
  if (priority !== undefined) {
    if (sess.role !== 'monitor') return res.status(403).json({ error: 'Monitor access required' });
    try {
      const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT);
      const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
      const sheets = google.sheets({ version: 'v4', auth });
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${TAB}!X${rowIndex}`,
        valueInputOption: 'RAW',
        requestBody: { values: [[priority ? 'high' : '']] },
      });
      return res.json({ success: true });
    } catch (err) {
      console.error('set-priority error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── ASSIGN (monitor-only) ─────────────────────────────────────────────────
  if (sess.role !== 'monitor') return res.status(403).json({ error: 'Monitor access required' });

  try {
    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    const sheets = google.sheets({ version: 'v4', auth });
    const now = new Date().toISOString();

    // Resolve assignee email → display name from the Team tab (or older Credentials rows with Chain ID 0)
    let displayAssignee = assignee || '';
    if (assignee) {
      try {
        const member = (await loadTeamMembers(sheets)).find(m => m.email === assignee.toLowerCase().trim());
        if (member && member.name) displayAssignee = member.name;
      } catch (_) {}
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: [
          { range: `${TAB}!U${rowIndex}`, values: [[displayAssignee]] },
          { range: `${TAB}!W${rowIndex}`, values: [[assignee ? now : '']] },
          { range: `${TAB}!Y${rowIndex}`, values: [[`${sess.email} → Assigned:${displayAssignee||'(unassigned)'} at ${now}`]] },
        ],
      },
    });

    if (process.env.UPSTASH_REDIS_REST_URL) getRedis().del('sheet:v1:all').catch(() => {});
    // tell the new assignee by email (not when the monitor assigns it to themselves)
    if (assignee) await notifyAndRecord(sheets, SHEET_ID, TAB, assignee, await ticketsFromRows(sheets, SHEET_ID, TAB, [rowIndex]), sess.email);
    return res.json({ success: true });
  } catch (err) {
    console.error('assign.js error:', err.message);
    return res.status(500).json({ error: 'Server error. Please try again.' });
  }
};


const OPEN = st => { const x = String(st || '').trim().toLowerCase(); return x === 'pending' || x.includes('progress') || x.includes('regional'); };

async function handleTeamAction(req, res, sess, body) {
  if (sess.role !== 'monitor') return res.status(403).json({ error: 'Monitor access required' });
  try {
    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT);
    const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    const sheets = google.sheets({ version: 'v4', auth });

    // ── LEAVE: text '' = back at work, 'yes' = on leave, or '2026-12-05 to 2026-12-12' ──
    if (body.action === 'leave') {
      const text = String(body.text || '').trim();
      if (text && text.toLowerCase() !== 'yes' && !/^\d{4}-\d{2}-\d{2}( to \d{4}-\d{2}-\d{2})?$/.test(text))
        return res.status(400).json({ error: 'Write the leave as yes, or like 2026-12-05 to 2026-12-12' });
      await setLeave(sheets, body.email, text);
      return res.json({ success: true });
    }

    // ── REASSIGN OPEN REQUESTS of a person (usually one on leave) to the people who are at work ──
    const members = [];
    const seen = new Set();
    const add = (name, email, role, onLeave) => { const e = String(email || '').toLowerCase().trim(); if (!e || seen.has(e)) return; seen.add(e); members.push({ name: String(name || '').trim() || e, email: e, role, onLeave: !!onLeave }); };
    try { for (const m of JSON.parse(process.env.TEAM_CREDENTIALS || '[]')) add(m.name, m.email, m.role, false); } catch (_) {}
    for (const m of await loadTeamMembers(sheets)) add(m.name, m.email, m.role, m.onLeave);

    const who = String(body.from || '').toLowerCase().trim();
    const from = members.find(m => m.name.toLowerCase() === who || m.email === who);
    if (!from) return res.status(404).json({ error: 'Team member not found' });
    const fromKeys = new Set([from.name.toLowerCase(), from.email]);
    const targets = members.filter(m => !m.onLeave && m.email !== from.email);
    if (!targets.length) return res.status(400).json({ error: 'Nobody is at work to take these requests' });

    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${TAB}!A:U` });
    const all = (resp.data.values || []).slice(1);
    const load = new Map(targets.map(t => [t.email, 0]));          // open requests each available person already has
    const mine = [];                                                  // [{ row, at }] open requests of the person leaving
    all.forEach((r, i) => {
      if (!OPEN(r[19])) return;
      const a = String(r[20] || '').trim().toLowerCase();
      if (fromKeys.has(a)) { mine.push({ row: i + 2, at: new Date(r[0] || 0).getTime() || 0 }); return; }
      const t = targets.find(x => x.name.toLowerCase() === a || x.email === a);
      if (t) load.set(t.email, load.get(t.email) + 1);
    });
    mine.sort((a, b) => a.at - b.at);                                 // the oldest first

    const plan = new Map(targets.map(t => [t.email, []]));
    for (const m of mine) {                                           // each request goes to whoever has the fewest open ones
      let best = targets[0];
      for (const t of targets) if (load.get(t.email) < load.get(best.email)) best = t;
      plan.get(best.email).push(m.row);
      load.set(best.email, load.get(best.email) + 1);
    }
    const summary = targets.map(t => ({ name: t.name, count: plan.get(t.email).length })).filter(x => x.count);
    if (body.dryRun === true || !mine.length) return res.json({ success: true, total: mine.length, plan: summary, dryRun: true });

    const now = new Date().toISOString();
    const data = [];
    for (const t of targets) for (const row of plan.get(t.email)) {
      data.push({ range: `${TAB}!U${row}`, values: [[t.name]] });
      data.push({ range: `${TAB}!Y${row}`, values: [[`${sess.email} → Reassigned from ${from.name} (on leave) to ${t.name} at ${now}`]] });
    }
    for (let i = 0; i < data.length; i += 400) {                      // the assigned-at time is kept, so the SLA clock is not reset
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data: data.slice(i, i + 400) } });
    }
    if (process.env.UPSTASH_REDIS_REST_URL) getRedis().del('sheet:v1:all').catch(() => {});

    for (const t of targets) {                                        // each person who received requests gets one email
      const rows = plan.get(t.email);
      if (rows.length) await notifyAndRecord(sheets, SHEET_ID, TAB, t.name, await ticketsFromRows(sheets, SHEET_ID, TAB, rows), sess.email);
    }
    return res.json({ success: true, total: mine.length, plan: summary });
  } catch (err) {
    console.error('team action error:', err.message);
    return res.status(500).json({ error: err.message || 'Server error. Please try again.' });
  }
}
