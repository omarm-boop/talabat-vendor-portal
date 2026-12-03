// Talabat team accounts live in the "Team" tab of the tracking sheet: Email | Password | Name | Role (Employee / Monitor).
// Rows in "Credentials" with Chain ID 0 (the old place for team accounts) still work until they are moved to Team.
const SHEET_ID  = '1MlxEtSPmPcc4Usq13w9CWedvNMws0Un2XD6QNaazSiQ';
const TEAM_TAB  = 'Team';
const CREDS_TAB = 'Credentials';

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
// The sheet says "Monitor" or "Employee". Internally an employee is the 'agent' role (older rows, blanks and "agent" still work).
const normRole = s => (norm(s) === 'monitor' ? 'monitor' : 'agent');
// "On Leave" column of the Team tab. Empty = at work. "yes" (or any note such as "holiday") = on leave until it is cleared.
// "2026-12-05 to 2026-12-12" = on leave on those days (Cairo days, both included). One date = that day only.
const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
function isOnLeave(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  if (/^(no|n|false|0|off|-)$/.test(t)) return false;
  const dates = t.match(/\d{4}-\d{2}-\d{2}/g);
  const today = cairoToday();
  if (dates && dates.length >= 2) return today >= dates[0] && today <= dates[1];
  if (dates && dates.length === 1) return today === dates[0];
  return true;
}
const colLetter = i => { let s = ''; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

// Returns [{ email, password, name, role, rowNum, tab, passCol, legacy }]. The Team tab wins if an email is in both places.
async function loadTeamMembers(sheets) {
  const members = [];
  const seen = new Set();

  try {
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${TEAM_TAB}!A:Z` });
    const rows = resp.data.values || [];
    const headers = (rows[0] || []).map(norm);
    const find = (...names) => { for (const n of names) { const i = headers.indexOf(n); if (i >= 0) return i; } return -1; };
    const cEmail = find('email', 'e-mail'), cPass = find('password'), cName = find('name'), cRole = find('role'), cLeave = find('on leave', 'leave');
    if (cEmail >= 0 && cPass >= 0) {
      rows.slice(1).forEach((r, i) => {
        const email = String(r[cEmail] || '').toLowerCase().trim();
        if (!email || seen.has(email)) return;
        seen.add(email);
        members.push({
          email, password: String(r[cPass] || ''), name: cName >= 0 ? String(r[cName] || '').trim() : '',
          role: normRole(cRole >= 0 ? r[cRole] : ''),
          rowNum: i + 2, tab: TEAM_TAB, passCol: colLetter(cPass), legacy: false,
          leaveText: cLeave >= 0 ? String(r[cLeave] || '').trim() : '',
          onLeave: cLeave >= 0 ? isOnLeave(r[cLeave]) : false,
        });
      });
    }
  } catch (e) { console.warn('team tab unavailable:', e.message); }

  try {
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${CREDS_TAB}!A:F` });
    (resp.data.values || []).forEach((r, i) => {
      if (i === 0 || String(r[2] || '').trim() !== '0') return;
      const email = String(r[0] || '').toLowerCase().trim();
      if (!email || seen.has(email)) return;
      seen.add(email);
      const name = String(r[3] || '').trim();
      members.push({
        email, password: String(r[1] || ''), name: name && name !== 'Talabat' ? name : '',
        role: normRole(r[4]),
        rowNum: i + 1, tab: CREDS_TAB, passCol: 'B', legacy: true, leaveText: '', onLeave: false,
      });
    });
  } catch (e) { console.warn('credentials team rows unavailable:', e.message); }

  return members;
}

// Writes the "On Leave" cell of a team member in the Team tab (creates the column the first time). text '' = back at work.
// Needs a sheets client with write access. Throws a readable message when the person cannot be found in the Team tab.
async function setLeave(sheets, email, text) {
  const key = String(email || '').toLowerCase().trim();
  const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${TEAM_TAB}!A:Z` });
  const rows = resp.data.values || [];
  const headers = (rows[0] || []).map(norm);
  const cEmail = headers.findIndex(h => h === 'email' || h === 'e-mail');
  if (cEmail < 0) throw new Error('The Team tab has no Email column');
  const rowIdx = rows.findIndex((r, i) => i > 0 && String(r[cEmail] || '').toLowerCase().trim() === key);
  if (rowIdx < 0) throw new Error('This person is not in the Team tab (an older account must be moved there first)');
  let cLeave = headers.findIndex(h => h === 'on leave' || h === 'leave');
  const data = [];
  if (cLeave < 0) {   // first time: add the column header
    cLeave = Math.max(headers.length, 5);
    data.push({ range: `${TEAM_TAB}!${colLetter(cLeave)}1`, values: [['On Leave']] });
  }
  data.push({ range: `${TEAM_TAB}!${colLetter(cLeave)}${rowIdx + 1}`, values: [[String(text || '')]] });
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  return true;
}

module.exports = { loadTeamMembers, normRole, isOnLeave, setLeave };
