// Team Tasks – Cloudflare Worker API (static files are served by Workers Assets)
// Storage: Cloudflare D1 (SQLite). No external dependencies.

import { DurableObject } from 'cloudflare:workers';

const SESSION_DAYS = 14;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;
const enc = new TextEncoder();

/* ---------- small helpers ---------- */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });

const fail = (status, message) => json({ error: message }, status);

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// PBKDF2-SHA256. 100,000 iterations is the maximum Workers allows.
async function hashPassword(password, saltB64) {
  const salt = saltB64 ? fromB64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 },
    key,
    256
  );
  return { hash: toB64(bits), salt: toB64(salt) };
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

const sessionCookie = (token, maxAge, secure) =>
  `sid=${token}; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Strict; Path=/; Max-Age=${maxAge}`;

async function createSession(env, userId) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const expires = Date.now() + SESSION_DAYS * 864e5;
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(token), userId, expires)
    .run();
  return token;
}

async function getUser(request, env) {
  const token = getCookie(request, 'sid');
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.username, u.name, u.team, u.role,
            (SELECT updated_at FROM avatars a WHERE a.user_id = u.id) AS avatar_v
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`
  )
    .bind(await sha256Hex(token), Date.now())
    .first();
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

function parseDeadline(value) {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d.toISOString() };
}

// Two deadlines (ISO strings or null) count as the same if they fall in the same minute.
function sameMinute(a, b) {
  if (!a || !b) return !a && !b;
  return Math.floor(new Date(a).getTime() / 60000) === Math.floor(new Date(b).getTime() / 60000);
}

// Priority levels: 0 = none, 1 = 1st priority (ASAP), 2 = 2nd, 3 = 3rd.
const PRIORITY_LABEL = { 1: '1st priority', 2: '2nd priority', 3: '3rd priority' };
function normPriority(v) {
  if (v === true) return 1; // older clients sent a plain true/false
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 3 ? n : 0;
}

// Saved links must be web links. A missing "https://" is added for convenience.
function normUrl(value) {
  let raw = String(value ?? '').trim();
  if (!raw || raw.length > 2000) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = 'https://' + raw;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

// Repeating tasks follow one organisation-wide time zone (set TIMEZONE in wrangler.jsonc).
function tzOf(env) {
  const tz = env.TIMEZONE || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
}
function tzParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}
const localDate = (tz) => tzParts(Date.now(), tz).date;
const dowOf = (dateStr) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
};
// "2026-10-23" + "10:30" in the given zone -> UTC milliseconds
function localToUtcMs(dateStr, hhmm, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const p = tzParts(guess, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return guess - (asUtc - guess);
}

// WhatsApp numbers are stored as digits only, country code included (e.g. 919876543210).
function parsePhone(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: true, value: '' };
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return { ok: false };
  return { ok: true, value: digits };
}

/* ---------- live updates (Durable Object + WebSockets) ---------- */

const STATUS_LABEL = { pending: 'To do', in_progress: 'In progress', done: 'Done' };
const q = (t) => `\u201c${t.length > 60 ? t.slice(0, 57) + '\u2026' : t}\u201d`;

function realtimeStub(env) {
  return env.REALTIME.get(env.REALTIME.idFromName('main'));
}

// Tell connected browsers that something changed. Live updates must never break the API,
// so every failure here is swallowed.
//   ev = { by, users: [ids], admins: bool, userText, adminText }
async function emit(env, ev) {
  if (!env.REALTIME) return;
  try {
    await realtimeStub(env).publish(ev);
  } catch (e) {
    console.error('live publish failed', e);
  }
}

// Close open connections for these people (after deactivation, role change, password reset, delete).
async function kick(env, ids) {
  if (!env.REALTIME) return;
  try {
    await realtimeStub(env).kick(ids);
  } catch (e) {
    console.error('live kick failed', e);
  }
}

async function live(request, env, user) {
  if (request.headers.get('Upgrade') !== 'websocket') return fail(426, 'Expected a WebSocket connection.');
  const origin = request.headers.get('Origin');
  let host = '';
  try { host = new URL(origin).host; } catch { /* missing or invalid */ }
  if (host !== new URL(request.url).host) return fail(403, 'Cross-site connection blocked.');
  if (!env.REALTIME) return fail(503, 'Live updates are not configured.');

  const req = new Request(request);
  req.headers.set('X-Live-User', String(user.id));
  req.headers.set('X-Live-Role', user.role);
  return realtimeStub(env).fetch(req);
}

/* ---------- auth routes ---------- */

async function me(env, user) {
  if (user) return json({ user, tz: tzOf(env) });
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  return json({ user: null, needsSetup: row.n === 0 });
}

async function setup(request, env) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (row.n > 0) return fail(403, 'Setup is already done.');
  if (!env.SETUP_KEY) return fail(500, 'SETUP_KEY secret is not configured.');

  const body = await readJson(request);
  if (!safeEqual(String(body.key || ''), String(env.SETUP_KEY))) return fail(403, 'Wrong setup key.');

  const username = clean(body.username, 32).toLowerCase();
  const name = clean(body.name, 80);
  const password = String(body.password || '');
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return fail(400, 'Username must be 3–32 characters: letters, numbers, dot, dash or underscore.');
  if (!name) return fail(400, 'Enter your name.');
  if (password.length < 8) return fail(400, 'Password must be at least 8 characters.');

  const { hash, salt } = await hashPassword(password);
  await env.DB.prepare(
    `INSERT INTO users (username, name, team, role, password_hash, salt, active, created_at)
     VALUES (?, ?, '', 'admin', ?, ?, 1, ?)`
  )
    .bind(username, name, hash, salt, Date.now())
    .run();
  return json({ ok: true });
}

async function login(request, env, secure) {
  const body = await readJson(request);
  const username = clean(body.username, 32).toLowerCase();
  const password = String(body.password || '');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `${username}|${ip}`;
  const now = Date.now();

  const rec = await env.DB.prepare('SELECT count, first_at FROM login_attempts WHERE key = ?').bind(key).first();
  const inWindow = rec && now - rec.first_at < LOGIN_WINDOW_MS;
  if (inWindow && rec.count >= LOGIN_MAX_ATTEMPTS) {
    return fail(429, 'Too many failed attempts. Try again in 15 minutes.');
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE username = ? AND active = 1').bind(username).first();
  let ok = false;
  if (user) {
    const { hash } = await hashPassword(password, user.salt);
    ok = safeEqual(hash, user.password_hash);
  } else {
    await hashPassword(password); // keep timing similar for unknown usernames
  }

  if (!ok) {
    if (inWindow) {
      await env.DB.prepare('UPDATE login_attempts SET count = count + 1 WHERE key = ?').bind(key).run();
    } else {
      await env.DB.prepare('INSERT OR REPLACE INTO login_attempts (key, count, first_at) VALUES (?, 1, ?)')
        .bind(key, now)
        .run();
    }
    return fail(401, 'Wrong username or password.');
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
  ]);
  const token = await createSession(env, user.id);
  const av = await env.DB.prepare('SELECT updated_at FROM avatars WHERE user_id = ?').bind(user.id).first();
  return json(
    { user: { id: user.id, username: user.username, name: user.name, team: user.team, role: user.role, avatar_v: av ? av.updated_at : null }, tz: tzOf(env) },
    200,
    { 'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400, secure) }
  );
}

async function logout(request, env, secure) {
  const token = getCookie(request, 'sid');
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, secure) });
}

async function changeOwnPassword(request, env, user) {
  const body = await readJson(request);
  const current = String(body.current || '');
  const next = String(body.next || '');
  if (next.length < 8) return fail(400, 'New password must be at least 8 characters.');

  const row = await env.DB.prepare('SELECT password_hash, salt FROM users WHERE id = ?').bind(user.id).first();
  const { hash } = await hashPassword(current, row.salt);
  if (!safeEqual(hash, row.password_hash)) return fail(400, 'Current password is wrong.');

  const fresh = await hashPassword(next);
  const keep = await sha256Hex(getCookie(request, 'sid'));
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(fresh.hash, fresh.salt, user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(user.id, keep),
  ]);
  await kick(env, [user.id]); // other devices are signed out; this one reconnects on its own
  return json({ ok: true });
}

/* ---------- tasks ---------- */

const TASK_SELECT = `
  SELECT t.id, t.title, t.description, t.deadline, t.status, t.priority, t.completed_at, t.created_at,
         t.assignee_id, t.assigned_by, t.recurring_id, r.repeat AS repeat, u.name AS assignee_name, u.team AS assignee_team
    FROM tasks t JOIN users u ON u.id = t.assignee_id
    LEFT JOIN recurring_tasks r ON r.id = t.recurring_id`;

// Admins never belong to a team and are not assignable. Tasks an admin writes for
// themselves are private to that admin and never appear in "All tasks".
async function listTasks(env, user, url) {
  // Safety net in case the scheduled job has not run yet: create today's repeating tasks now.
  try { await generateDue(env); } catch (e) { console.error('repeat generation failed', e); }
  const mineOnly = user.role !== 'admin' || url.searchParams.get('mine') === '1';
  const where = mineOnly ? ' WHERE t.assignee_id = ?' : " WHERE u.role = 'member'";
  const taskStmt = env.DB.prepare(TASK_SELECT + where + ' ORDER BY t.deadline IS NULL, t.deadline ASC, t.id DESC LIMIT 1000');
  // Open blockers for the same set of tasks (a single IN (...) list would exceed D1's 100-parameter limit).
  const blockerStmt = env.DB.prepare(
    `SELECT b.id, b.task_id, b.body, b.created_at, a.name AS author_name
       FROM task_blockers b
       JOIN tasks t ON t.id = b.task_id
       JOIN users u ON u.id = t.assignee_id
       JOIN users a ON a.id = b.author_id` +
      where +
      ' AND b.resolved_at IS NULL ORDER BY b.created_at ASC'
  );
  const [taskRes, blockerRes] = await env.DB.batch([
    mineOnly ? taskStmt.bind(user.id) : taskStmt,
    mineOnly ? blockerStmt.bind(user.id) : blockerStmt,
  ]);

  const byTask = new Map();
  for (const b of blockerRes.results) {
    if (!byTask.has(b.task_id)) byTask.set(b.task_id, []);
    byTask.get(b.task_id).push({ id: b.id, body: b.body, created_at: b.created_at, author_name: b.author_name });
  }
  const tasks = taskRes.results.map(({ assigned_by, ...t }) => ({
    ...t,
    priority: Number(t.priority) || 0,
    self_added: assigned_by === t.assignee_id, // the person added this task for themselves
    blockers: byTask.get(t.id) || [],
  }));
  return json({ tasks });
}

// One task opened from a shared link (/#task/<id>). Any signed-in person can view a member's task,
// so it can be passed around the team. An admin's private to-do stays visible only to that admin,
// and blocker notes are shown only to the assignee and admins.
async function getTask(env, user, id) {
  const t = await env.DB.prepare(
    `SELECT t.id, t.title, t.description, t.deadline, t.status, t.priority, t.completed_at, t.created_at,
            t.assignee_id, t.assigned_by, t.recurring_id, r.repeat AS repeat,
            u.name AS assignee_name, u.team AS assignee_team, u.role AS assignee_role, b.name AS assigned_by_name
       FROM tasks t JOIN users u ON u.id = t.assignee_id
       LEFT JOIN users b ON b.id = t.assigned_by
       LEFT JOIN recurring_tasks r ON r.id = t.recurring_id
      WHERE t.id = ?`
  ).bind(id).first();
  // Same answer for "missing" and "private" so links cannot be used to probe for private tasks.
  if (!t || (t.assignee_role === 'admin' && t.assignee_id !== user.id)) return fail(404, 'This task does not exist or is not shared with you.');

  let blockers = [];
  if (user.role === 'admin' || t.assignee_id === user.id) {
    const { results } = await env.DB.prepare(
      `SELECT b.id, b.body, b.created_at, a.name AS author_name
         FROM task_blockers b JOIN users a ON a.id = b.author_id
        WHERE b.task_id = ? AND b.resolved_at IS NULL ORDER BY b.created_at ASC`
    ).bind(id).all();
    blockers = results;
  }
  const { assigned_by, assignee_role, ...rest } = t;
  return json({
    task: {
      ...rest,
      priority: Number(t.priority) || 0,
      self_added: assigned_by === t.assignee_id,
      personal: assignee_role === 'admin',
      blockers,
    },
  });
}

async function createTasks(request, env, user) {
  const body = await readJson(request);
  const title = clean(body.title, 200);
  const description = clean(body.description, 2000);
  const dl = parseDeadline(body.deadline);
  const ids = [...new Set((Array.isArray(body.assignee_ids) ? body.assignee_ids : []).map(Number))].filter(Number.isInteger);

  if (!title) return fail(400, 'Give the task a title.');
  if (!dl.ok) return fail(400, 'That deadline is not a valid date.');
  if (!ids.length) return fail(400, 'Pick at least one person.');
  if (ids.length > 100) return fail(400, 'Too many people selected.');

  const marks = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT id FROM users WHERE active = 1 AND role = 'member' AND id IN (${marks})`
  ).bind(...ids).all();
  if (results.length !== ids.length) return fail(400, 'Tasks can only be assigned to active members.');

  const now = Date.now();
  await env.DB.batch(
    ids.map((id) =>
      env.DB.prepare(
        `INSERT INTO tasks (title, description, assignee_id, assigned_by, deadline, priority, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      ).bind(title, description, id, user.id, dl.value, normPriority(body.priority), now)
    )
  );
  await emit(env, {
    by: user.id,
    users: ids,
    admins: true,
    userText: normPriority(body.priority) ? `New ${PRIORITY_LABEL[normPriority(body.priority)]} task: ${q(title)}` : `New task: ${q(title)}`,
  });
  return json({ ok: true, created: ids.length }, 201);
}

const MEMBER_OPEN_SELF_TASKS = 100;
const MEMBER_SELF_SCHEDULES = 30;

async function countOwnSchedules(env, user) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM recurring_tasks WHERE assignee_id = ? AND assigned_by = ? AND active = 1'
  ).bind(user.id, user.id).first();
  return row.n;
}

// A member sets up a repeating task for themselves (same schedules as the admin panel, no priority).
async function createOwnRecurring(env, user, title, description, body) {
  const sched = parseSchedule(body);
  if (sched.error) return fail(400, sched.error);
  if ((await countOwnSchedules(env, user)) >= MEMBER_SELF_SCHEDULES) {
    return fail(400, `You already have ${MEMBER_SELF_SCHEDULES} active repeating tasks. Pause or delete some first.`);
  }
  const res = await env.DB.prepare(
    `INSERT INTO recurring_tasks (title, description, assignee_id, assigned_by, priority, repeat, weekday, due_time, active, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1, ?)`
  ).bind(title, description, user.id, user.id, sched.repeat, sched.weekday, sched.due_time, Date.now()).run();
  const r = { id: res.meta.last_row_id, title, description, assignee_id: user.id, assigned_by: user.id, priority: 0, ...sched };
  const today = await materialize(env, r, tzOf(env), { skipIfPast: true });
  // For 'added' entries old_value is otherwise unused; here it carries the schedule so the log can say how often.
  await logEvent(env, user, 'added', { id: null, title }, scheduleLabel(sched), null);
  await emit(env, { by: user.id, users: [user.id], admins: true, adminText: `${user.name} added a repeating task: ${q(title)}` });
  return json({ ok: true, repeating: true, today }, 201);
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function scheduleLabel(s) {
  const base = s.repeat === 'daily' ? 'Every day' : s.repeat === 'weekdays' ? 'Every weekday' : `Every ${DAY_NAMES[s.weekday]}`;
  return s.due_time ? `${base} by ${s.due_time}` : base;
}

// A person's own to-do item. For an admin it is private. For a member it is a normal task
// that admins can see in All tasks, and adding it is written to the activity log.
// Only admins set priority, so a member's task always starts with none.
// Members may also make it repeat (body.repeat = daily | weekdays | weekly).
async function createOwnTask(request, env, user) {
  const body = await readJson(request);
  const title = clean(body.title, 200);
  const description = clean(body.description, 2000);
  const dl = parseDeadline(body.deadline);
  const isMember = user.role !== 'admin';
  if (!title) return fail(400, 'Give the task a title.');
  if (isMember && body.repeat) return createOwnRecurring(env, user, title, description, body);
  if (!dl.ok) return fail(400, 'That deadline is not a valid date.');

  if (isMember) {
    const open = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM tasks WHERE assignee_id = ? AND assigned_by = ? AND status != 'done'"
    ).bind(user.id, user.id).first();
    if (open.n >= MEMBER_OPEN_SELF_TASKS) return fail(400, `You already have ${MEMBER_OPEN_SELF_TASKS} open tasks you added yourself. Finish some first.`);
  }

  const res = await env.DB.prepare(
    `INSERT INTO tasks (title, description, assignee_id, assigned_by, deadline, priority, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(title, description, user.id, user.id, dl.value, isMember ? 0 : normPriority(body.priority), Date.now())
    .run();

  if (isMember) {
    await logEvent(env, user, 'added', { id: res.meta.last_row_id, title }, null, dl.value);
    await emit(env, { by: user.id, users: [user.id], admins: true, adminText: `${user.name} added a task: ${q(title)}` });
  } else {
    await emit(env, { by: user.id, users: [user.id], admins: false }); // private: only this admin's other devices
  }
  return json({ ok: true }, 201);
}

async function fetchTask(env, id) {
  return env.DB.prepare(
    'SELECT t.*, u.role AS assignee_role FROM tasks t JOIN users u ON u.id = t.assignee_id WHERE t.id = ?'
  ).bind(id).first();
}

function taskPermissions(user, task) {
  const personal = task.assignee_role === 'admin'; // an admin's private to-do
  const canManage = personal ? task.assignee_id === user.id : user.role === 'admin';
  // A member may edit (but not re-prioritise) a task they added for themselves, and delete any task on their own list.
  const ownAdded = !personal && user.role === 'member' && task.assignee_id === user.id && task.assigned_by === user.id;
  const onOwnList = task.assignee_id === user.id;
  return { personal, canManage, canEdit: canManage || ownAdded, canTick: canManage || onOwnList, canDelete: canManage || onOwnList };
}

async function updateTask(request, env, user, id) {
  const task = await fetchTask(env, id);
  if (!task) return fail(404, 'Task not found.');
  const perm = taskPermissions(user, task);
  const body = await readJson(request);

  // Status: the assignee, or an admin for member tasks.
  if (request.method === 'PATCH') {
    if (!perm.canTick) return fail(403, 'This task is not assigned to you.');
    if (!['pending', 'in_progress', 'done'].includes(body.status)) return fail(400, 'Invalid status.');
    const completedAt = body.status === 'done' ? Date.now() : null;
    await env.DB.prepare('UPDATE tasks SET status = ?, completed_at = ? WHERE id = ?')
      .bind(body.status, completedAt, id)
      .run();
    const byAssignee = task.assignee_id === user.id;
    // Log only the moment an employee finishes a task (not every progress change, and not re-ticks).
    if (body.status === 'done' && task.status !== 'done' && byAssignee && user.role === 'member') {
      await logEvent(env, user, 'done', task, null, null);
    }
    await emit(env, {
      by: user.id,
      users: [task.assignee_id],
      admins: !perm.personal,
      userText: byAssignee ? null : `An admin set ${q(task.title)} to ${STATUS_LABEL[body.status]}`,
      adminText: byAssignee ? `${user.name} moved ${q(task.title)} to ${STATUS_LABEL[body.status]}` : null,
    });
    return json({ task: { id, status: body.status, completed_at: completedAt } });
  }

  // Full edit.
  if (!perm.canEdit) return fail(403, 'You cannot edit this task.');
  const memberEdit = !perm.canManage; // a member editing a task they added themselves
  const title = clean(body.title, 200);
  const description = clean(body.description, 2000);
  const dl = parseDeadline(body.deadline);
  if (!title) return fail(400, 'Give the task a title.');
  if (!dl.ok) return fail(400, 'That deadline is not a valid date.');

  let assignee = task.assignee_id;
  if (!perm.personal && !memberEdit && Number(body.assignee_id) !== task.assignee_id) {
    assignee = Number(body.assignee_id);
    const person = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND active = 1 AND role = 'member'")
      .bind(assignee)
      .first();
    if (!person) return fail(400, 'Pick an active member.');
  }

  const priority = memberEdit ? Number(task.priority) || 0 : normPriority(body.priority);
  await env.DB.prepare('UPDATE tasks SET title = ?, description = ?, deadline = ?, assignee_id = ?, priority = ? WHERE id = ?')
    .bind(title, description, dl.value, assignee, priority, id)
    .run();

  const timeChanged = !sameMinute(task.deadline, dl.value);
  if (memberEdit && timeChanged) await logEvent(env, user, 'rescheduled', { id, title }, task.deadline, dl.value);

  if (assignee !== task.assignee_id) {
    await emit(env, { by: user.id, users: [assignee], admins: true, userText: `New task: ${q(title)}` });
    await emit(env, { by: user.id, users: [task.assignee_id], admins: false, userText: `${q(task.title)} was reassigned` });
  } else {
    await emit(env, {
      by: user.id,
      users: [assignee],
      admins: !perm.personal,
      userText:
        priority && priority !== task.priority
          ? `${q(title)} is now ${PRIORITY_LABEL[priority]}`
          : `${q(title)} was updated`,
      adminText: memberEdit ? `${user.name} ${timeChanged ? 'changed the deadline of' : 'edited'} ${q(title)}` : null,
    });
  }
  return json({ ok: true });
}

async function deleteTask(env, user, id) {
  const task = await fetchTask(env, id);
  if (!task) return fail(404, 'Task not found.');
  const perm = taskPermissions(user, task);
  if (!perm.canDelete) return fail(403, 'You cannot delete this task.');

  const byMember = !perm.canManage; // an employee deleting a task from their own list
  const statements = [];
  if (byMember) {
    // The task is gone for good afterwards, so the log keeps a copy of what it said. Unlike other log entries
    // this one is written in the same transaction: a task can never be deleted without leaving a record.
    // Selecting from the task itself means two quick taps cannot log the same deletion twice.
    statements.push(
      env.DB.prepare(
        `INSERT INTO activity_log (actor_id, actor_name, kind, task_id, task_title, details, created_at)
         SELECT ?, ?, 'deleted', t.id, t.title,
                json_object('description', t.description, 'status', t.status, 'deadline', t.deadline, 'priority', t.priority,
                            'repeat', r.repeat, 'self_added', t.assigned_by IS t.assignee_id, 'assigned_by', b.name),
                ?
           FROM tasks t
           LEFT JOIN users b ON b.id = t.assigned_by
           LEFT JOIN recurring_tasks r ON r.id = t.recurring_id
          WHERE t.id = ?`
      ).bind(user.id, user.name, Date.now(), id)
    );
  }
  statements.push(
    env.DB.prepare('DELETE FROM task_blockers WHERE task_id = ?').bind(id),
    env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(id)
  );
  await env.DB.batch(statements);
  await emit(env, {
    by: user.id,
    users: [task.assignee_id],
    admins: !perm.personal,
    userText: `${q(task.title)} was removed`,
    adminText: byMember ? `${user.name} deleted a task: ${q(task.title)}` : null,
  });
  return json({ ok: true });
}

/* ---------- repeating tasks ---------- */

function occursOn(r, dateStr) {
  const dow = dowOf(dateStr);
  if (r.repeat === 'daily') return true;
  if (r.repeat === 'weekdays') return dow >= 1 && dow <= 5;
  return dow === r.weekday; // weekly
}

// Creates today's copy of one repeating task, at most once per day. Returns true if a task was created.
async function materialize(env, r, tz, { skipIfPast = false } = {}) {
  const today = localDate(tz);
  // Claim today first so two overlapping runs can never create duplicates.
  const claim = await env.DB.prepare(
    'UPDATE recurring_tasks SET last_generated = ? WHERE id = ? AND (last_generated IS NULL OR last_generated < ?)'
  ).bind(today, r.id, today).run();
  if (!claim.meta.changes) return false;
  if (!occursOn(r, today)) return false;

  let deadline = null;
  if (r.due_time) {
    const ms = localToUtcMs(today, r.due_time, tz);
    if (skipIfPast && ms < Date.now()) return false; // created after today's due time: start tomorrow
    deadline = new Date(ms).toISOString();
  }
  await env.DB.prepare(
    `INSERT INTO tasks (title, description, assignee_id, assigned_by, deadline, priority, status, created_at, recurring_id)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(r.title, r.description, r.assignee_id, r.assigned_by, deadline, r.priority, Date.now(), r.id).run();
  return true;
}

// Runs from the scheduled trigger (every 30 minutes) and as a safety net when tasks are listed.
async function generateDue(env) {
  const tz = tzOf(env);
  const today = localDate(tz);
  const { results } = await env.DB.prepare(
    `SELECT r.* FROM recurring_tasks r JOIN users u ON u.id = r.assignee_id
      WHERE r.active = 1 AND u.active = 1 AND u.role = 'member'
        AND (r.last_generated IS NULL OR r.last_generated < ?)`
  ).bind(today).all();

  const people = new Set();
  for (const r of results) {
    if (await materialize(env, r, tz)) people.add(r.assignee_id);
  }
  if (people.size) {
    await emit(env, { by: null, users: [...people], admins: true, userText: 'Your repeating tasks for today are ready' });
  }
  return people.size;
}

function parseSchedule(body, base = {}) {
  const repeat = body.repeat !== undefined ? body.repeat : base.repeat;
  if (!['daily', 'weekdays', 'weekly'].includes(repeat)) return { error: 'Pick how often it repeats.' };
  const weekday = body.weekday !== undefined ? Number(body.weekday) : base.weekday ?? 1;
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { error: 'Pick a valid day of the week.' };
  let due = body.due_time !== undefined ? body.due_time : base.due_time ?? null;
  if (due === '') due = null;
  if (due !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(due))) return { error: 'Enter the due time like 17:30.' };
  return { repeat, weekday, due_time: due };
}

// Admins see every schedule. A member sees the schedules that create tasks for them;
// `self_made` marks the ones they set up themselves (the only ones they can change).
async function listRecurring(env, user) {
  const admin = user.role === 'admin';
  const stmt = env.DB.prepare(
    `SELECT r.id, r.title, r.description, r.assignee_id, r.assigned_by, r.priority, r.repeat, r.weekday, r.due_time, r.active,
            u.name AS assignee_name, u.team AS assignee_team
       FROM recurring_tasks r JOIN users u ON u.id = r.assignee_id` +
      (admin ? '' : ' WHERE r.assignee_id = ?') +
      ' ORDER BY r.active DESC, r.title COLLATE NOCASE'
  );
  const { results } = await (admin ? stmt : stmt.bind(user.id)).all();
  return json({ recurring: results.map(({ assigned_by, ...r }) => ({ ...r, self_made: assigned_by === r.assignee_id })) });
}

// A member may change only schedules they made for themselves.
const ownSchedule = (user, r) => user.role === 'admin' || (r.assignee_id === user.id && r.assigned_by === user.id);

async function createRecurring(request, env, user) {
  const body = await readJson(request);
  const title = clean(body.title, 200);
  const description = clean(body.description, 2000);
  const ids = [...new Set((Array.isArray(body.assignee_ids) ? body.assignee_ids : []).map(Number))].filter(Number.isInteger);
  const sched = parseSchedule(body);
  if (!title) return fail(400, 'Give the task a title.');
  if (sched.error) return fail(400, sched.error);
  if (!ids.length) return fail(400, 'Pick at least one person.');
  if (ids.length > 100) return fail(400, 'Too many people selected.');

  const marks = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT id FROM users WHERE active = 1 AND role = 'member' AND id IN (${marks})`).bind(...ids).all();
  if (results.length !== ids.length) return fail(400, 'Tasks can only be scheduled for active members.');

  const tz = tzOf(env);
  const priority = normPriority(body.priority);
  const got = [];
  for (const id of ids) {
    const res = await env.DB.prepare(
      `INSERT INTO recurring_tasks (title, description, assignee_id, assigned_by, priority, repeat, weekday, due_time, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).bind(title, description, id, user.id, priority, sched.repeat, sched.weekday, sched.due_time, Date.now()).run();
    const r = { id: res.meta.last_row_id, title, description, assignee_id: id, assigned_by: user.id, priority, ...sched };
    if (await materialize(env, r, tz, { skipIfPast: true })) got.push(id);
  }
  await emit(env, { by: user.id, users: ids, admins: true, userText: `New repeating task: ${q(title)}` });
  return json({ ok: true, created: ids.length, today: got.length }, 201);
}

async function updateRecurring(request, env, user, id) {
  const r = await env.DB.prepare('SELECT * FROM recurring_tasks WHERE id = ?').bind(id).first();
  if (!r || !ownSchedule(user, r)) return fail(404, 'Repeating task not found.');
  const isMember = user.role !== 'admin';
  const body = await readJson(request);

  const title = body.title !== undefined ? clean(body.title, 200) : r.title;
  const description = body.description !== undefined ? clean(body.description, 2000) : r.description;
  // Members cannot set priority or move a schedule to someone else.
  const priority = !isMember && body.priority !== undefined ? normPriority(body.priority) : r.priority;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : r.active;
  const sched = parseSchedule(body, r);
  if (!title) return fail(400, 'Give the task a title.');
  if (sched.error) return fail(400, sched.error);
  if (isMember && active && !r.active && (await countOwnSchedules(env, user)) >= MEMBER_SELF_SCHEDULES) {
    return fail(400, `You already have ${MEMBER_SELF_SCHEDULES} active repeating tasks. Pause or delete some first.`);
  }

  let assignee = r.assignee_id;
  if (!isMember && body.assignee_id !== undefined && Number(body.assignee_id) !== r.assignee_id) {
    assignee = Number(body.assignee_id);
    const person = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND active = 1 AND role = 'member'").bind(assignee).first();
    if (!person) return fail(400, 'Pick an active member.');
  }
  await env.DB.prepare(
    `UPDATE recurring_tasks SET title = ?, description = ?, priority = ?, repeat = ?, weekday = ?, due_time = ?, active = ?, assignee_id = ? WHERE id = ?`
  ).bind(title, description, priority, sched.repeat, sched.weekday, sched.due_time, active, assignee, id).run();
  if (isMember) await emit(env, { by: user.id, users: [user.id], admins: true });
  return json({ ok: true });
}

// Past copies stay in the task list; only the schedule is removed.
async function deleteRecurring(env, user, id) {
  const r = await env.DB.prepare('SELECT * FROM recurring_tasks WHERE id = ?').bind(id).first();
  if (!r || !ownSchedule(user, r)) return fail(404, 'Repeating task not found.');
  await env.DB.batch([
    env.DB.prepare('UPDATE tasks SET recurring_id = NULL WHERE recurring_id = ?').bind(id),
    env.DB.prepare('DELETE FROM recurring_tasks WHERE id = ?').bind(id),
  ]);
  if (user.role !== 'admin') await emit(env, { by: user.id, users: [user.id], admins: true });
  return json({ ok: true });
}

/* ---------- saved sheets and materials (private to each person) ---------- */

const RESOURCE_LIMIT = 200;

async function listResources(env, user) {
  const { results } = await env.DB.prepare(
    'SELECT id, title, url, category, note, pinned, created_at FROM resources WHERE user_id = ? ORDER BY pinned DESC, created_at DESC LIMIT 500'
  ).bind(user.id).all();
  return json({ resources: results.map((r) => ({ ...r, pinned: !!r.pinned })) });
}

async function createResource(request, env, user) {
  const body = await readJson(request);
  const url = normUrl(body.url);
  if (!url) return fail(400, 'Paste a web link that starts with http:// or https://.');
  const host = new URL(url).hostname.replace(/^www\./, '');
  const title = clean(body.title, 120) || host;

  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM resources WHERE user_id = ?').bind(user.id).first();
  if (count.n >= RESOURCE_LIMIT) return fail(400, `You can save up to ${RESOURCE_LIMIT} links. Remove some first.`);

  await env.DB.prepare('INSERT INTO resources (user_id, title, url, category, note, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(user.id, title, url, clean(body.category, 40), clean(body.note, 300), body.pinned ? 1 : 0, Date.now())
    .run();
  await emit(env, { by: user.id, users: [user.id], admins: false }); // keeps your other devices in sync
  return json({ ok: true }, 201);
}

async function updateResource(request, env, user, id) {
  const r = await env.DB.prepare('SELECT * FROM resources WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!r) return fail(404, 'Link not found.');
  const body = await readJson(request);

  let url = r.url;
  if (body.url !== undefined) {
    url = normUrl(body.url);
    if (!url) return fail(400, 'Paste a web link that starts with http:// or https://.');
  }
  const host = new URL(url).hostname.replace(/^www\./, '');
  const title = body.title !== undefined ? clean(body.title, 120) || host : r.title;
  const category = body.category !== undefined ? clean(body.category, 40) : r.category;
  const note = body.note !== undefined ? clean(body.note, 300) : r.note;
  const pinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : r.pinned;

  await env.DB.prepare('UPDATE resources SET title = ?, url = ?, category = ?, note = ?, pinned = ? WHERE id = ?')
    .bind(title, url, category, note, pinned, id)
    .run();
  await emit(env, { by: user.id, users: [user.id], admins: false });
  return json({ ok: true });
}

async function deleteResource(env, user, id) {
  const res = await env.DB.prepare('DELETE FROM resources WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!res.meta.changes) return fail(404, 'Link not found.');
  await emit(env, { by: user.id, users: [user.id], admins: false });
  return json({ ok: true });
}

/* ---------- notes ("what to do next" and meeting notes) ---------- */

// A note is private to its author unless shared, in which case everyone signed in can read it.
// The author can change or delete their notes; admins can also change or delete shared ones.
const NOTE_KINDS = ['next', 'meeting', 'general'];
const NOTE_LIMIT = 300;

const canChangeNote = (user, n) => n.author_id === user.id || (user.role === 'admin' && !!n.shared);

function noteFields(body, base = {}) {
  const pick = (k, fn) => (body[k] !== undefined ? fn(body[k]) : base[k]);
  const kind = pick('kind', (v) => String(v));
  if (!NOTE_KINDS.includes(kind)) return { error: 'Pick a note type.' };
  const title = pick('title', (v) => clean(v, 150)) ?? '';
  const text = pick('body', (v) => clean(v, 5000)) ?? '';
  if (!title && !text) return { error: 'Write something in the note.' };
  let date = pick('meeting_date', (v) => (v ? String(v) : null)) ?? null;
  if (kind !== 'meeting') date = null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Enter the meeting date like 2026-12-06.' };
  return {
    kind, title, body: text, meeting_date: date,
    shared: pick('shared', (v) => (v ? 1 : 0)) ?? 0,
    pinned: pick('pinned', (v) => (v ? 1 : 0)) ?? 0,
  };
}

async function listNotes(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT n.id, n.author_id, n.kind, n.title, n.body, n.meeting_date, n.shared, n.pinned, n.created_at, n.updated_at,
            u.name AS author_name
       FROM notes n JOIN users u ON u.id = n.author_id
      WHERE n.author_id = ? OR n.shared = 1
      ORDER BY n.pinned DESC, n.updated_at DESC LIMIT 1000`
  ).bind(user.id).all();
  return json({
    notes: results.map((n) => ({ ...n, shared: !!n.shared, pinned: !!n.pinned, mine: n.author_id === user.id, can_edit: canChangeNote(user, n) })),
  });
}

// Shared notes change what everyone sees; private ones only this person's other devices.
const noteEmit = (env, user, shared, text) =>
  emit(env, shared ? { by: user.id, everyone: true, userText: text } : { by: user.id, users: [user.id], admins: false });

async function createNote(request, env, user) {
  const f = noteFields(await readJson(request), { kind: 'next' });
  if (f.error) return fail(400, f.error);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE author_id = ?').bind(user.id).first();
  if (count.n >= NOTE_LIMIT) return fail(400, `You can keep up to ${NOTE_LIMIT} notes. Delete some first.`);
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO notes (author_id, kind, title, body, meeting_date, shared, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(user.id, f.kind, f.title, f.body, f.meeting_date, f.shared, f.pinned, now, now).run();
  await noteEmit(env, user, f.shared, `${user.name} shared a note: ${q(f.title || f.body)}`);
  return json({ ok: true }, 201);
}

async function updateNote(request, env, user, id) {
  const n = await env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first();
  if (!n || !(n.author_id === user.id || n.shared)) return fail(404, 'Note not found.');
  if (!canChangeNote(user, n)) return fail(403, 'Only the person who wrote this note can change it.');
  const body = await readJson(request);
  // Only the author decides whether their note is shared.
  if (n.author_id !== user.id) delete body.shared;
  const f = noteFields(body, n);
  if (f.error) return fail(400, f.error);
  await env.DB.prepare('UPDATE notes SET kind = ?, title = ?, body = ?, meeting_date = ?, shared = ?, pinned = ?, updated_at = ? WHERE id = ?')
    .bind(f.kind, f.title, f.body, f.meeting_date, f.shared, f.pinned, Date.now(), id)
    .run();
  // Un-sharing must also refresh everyone, so the note disappears from their screens.
  await noteEmit(env, user, f.shared || n.shared, null);
  return json({ ok: true });
}

async function deleteNote(env, user, id) {
  const n = await env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first();
  if (!n || !(n.author_id === user.id || n.shared)) return fail(404, 'Note not found.');
  if (!canChangeNote(user, n)) return fail(403, 'Only the person who wrote this note can delete it.');
  await env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(id).run();
  await noteEmit(env, user, n.shared, null);
  return json({ ok: true });
}

/* ---------- profile photos ---------- */

// The page shrinks every photo to a small square JPEG before upload; the server re-checks size and type.
async function setAvatar(request, env, user) {
  const buf = await request.arrayBuffer();
  if (buf.byteLength < 4 || buf.byteLength > 150 * 1024) return fail(400, 'That photo is too large. Try a smaller picture.');
  const b = new Uint8Array(buf);
  if (!(b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)) return fail(400, 'The photo must be a JPEG image.');
  const v = Date.now();
  await env.DB.prepare(
    'INSERT INTO avatars (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
  ).bind(user.id, bytesToBase64(b), v).run();
  await emit(env, { by: user.id, users: [user.id], admins: true });
  return json({ ok: true, v });
}

async function getAvatar(env, user, id) {
  if (id !== user.id && user.role !== 'admin') return fail(403, 'Not allowed.');
  const row = await env.DB.prepare('SELECT data FROM avatars WHERE user_id = ?').bind(id).first();
  if (!row) return fail(404, 'No photo.');
  const bytes = Uint8Array.from(atob(row.data), (c) => c.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=31536000, immutable', // the page adds ?v=<version>, so a new photo is a new URL
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function removeAvatar(env, user, id) {
  if (id !== user.id && user.role !== 'admin') return fail(403, 'Not allowed.');
  await env.DB.prepare('DELETE FROM avatars WHERE user_id = ?').bind(id).run();
  await emit(env, { by: user.id, users: [id], admins: true });
  return json({ ok: true });
}

/* ---------- blockers ---------- */

// The person doing a task can report what is holding it up; admins see it and can resolve it.
async function addBlocker(request, env, user, taskId) {
  const task = await fetchTask(env, taskId);
  if (!task) return fail(404, 'Task not found.');
  if (task.assignee_id !== user.id) return fail(403, 'Only the person assigned to this task can report a blocker.');
  if (task.status === 'done') return fail(400, 'This task is already done.');

  const body = clean((await readJson(request)).body, 500);
  if (!body) return fail(400, 'Describe what is holding the task up.');

  const open = await env.DB.prepare('SELECT COUNT(*) AS n FROM task_blockers WHERE task_id = ? AND resolved_at IS NULL')
    .bind(taskId)
    .first();
  if (open.n >= 10) return fail(400, 'This task already has 10 open blockers. Resolve some first.');

  await env.DB.prepare('INSERT INTO task_blockers (task_id, author_id, body, created_at) VALUES (?, ?, ?, ?)')
    .bind(taskId, user.id, body, Date.now())
    .run();
  await emit(env, { by: user.id, users: [user.id], admins: true, adminText: `${user.name} reported a blocker on ${q(task.title)}` });
  return json({ ok: true }, 201);
}

async function resolveBlocker(env, user, id) {
  const row = await env.DB.prepare(
    `SELECT b.id, b.resolved_at, t.title, t.assignee_id, u.role AS assignee_role
       FROM task_blockers b JOIN tasks t ON t.id = b.task_id JOIN users u ON u.id = t.assignee_id
      WHERE b.id = ?`
  ).bind(id).first();
  if (!row) return fail(404, 'Blocker not found.');
  if (!taskPermissions(user, row).canTick) return fail(403, 'You cannot resolve this blocker.');
  if (!row.resolved_at) {
    await env.DB.prepare('UPDATE task_blockers SET resolved_at = ?, resolved_by = ? WHERE id = ?')
      .bind(Date.now(), user.id, id)
      .run();
    await emit(env, {
      by: user.id,
      users: [row.assignee_id],
      admins: row.assignee_role !== 'admin',
      userText: row.assignee_id === user.id ? null : `Your blocker on ${q(row.title)} was marked resolved`,
    });
  }
  return json({ ok: true });
}

/* ---------- activity log (admin) ---------- */

// What gets logged: an employee adding a task for themselves ('added'), finishing a task
// ('done'), changing the deadline of a task they added ('rescheduled') and deleting a task
// from their list ('deleted', written by deleteTask together with a copy of the task).
// Progress changes (To do / In progress) are deliberately not logged.
// A failed log write never blocks the action itself.
async function logEvent(env, user, kind, task, oldValue, newValue) {
  try {
    await env.DB.prepare(
      'INSERT INTO activity_log (actor_id, actor_name, kind, task_id, task_title, old_value, new_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(user.id, user.name, kind, task.id ?? null, task.title, oldValue ?? null, newValue ?? null, Date.now())
      .run();
  } catch (e) {
    console.error('activity log failed', e);
  }
}

const LOG_KEEP_DAYS = 90;

async function pruneLog(env) {
  try {
    await env.DB.prepare('DELETE FROM activity_log WHERE created_at < ?').bind(Date.now() - LOG_KEEP_DAYS * 864e5).run();
  } catch (e) {
    console.error('log cleanup failed', e);
  }
}

async function unreadCount(env, user) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM activity_log WHERE id > (SELECT log_seen_id FROM users WHERE id = ?)'
  ).bind(user.id).first();
  return row.n;
}

function logEntry({ details, ...e }) {
  let parsed = null;
  try { parsed = details ? JSON.parse(details) : null; } catch { /* unreadable: show the entry without details */ }
  return { ...e, details: parsed };
}

// Newest first. `deleted` is fetched on its own so that busy days cannot push deletions out of the Deleted view.
// `seen_id` is how far this admin had read before now, so the page can mark what is new.
async function listLog(env, user) {
  const [rows, deleted, me] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT 200'),
    env.DB.prepare("SELECT * FROM activity_log WHERE kind = 'deleted' ORDER BY id DESC LIMIT 500"),
    env.DB.prepare('SELECT log_seen_id FROM users WHERE id = ?').bind(user.id),
  ]);
  return json({ entries: rows.results.map(logEntry), deleted: deleted.results.map(logEntry), seen_id: me.results[0] ? me.results[0].log_seen_id : 0, unread: await unreadCount(env, user) });
}

async function markLogSeen(request, env, user) {
  const upto = Number((await readJson(request)).upto);
  if (!Number.isInteger(upto) || upto < 0) return fail(400, 'Invalid log position.');
  await env.DB.prepare('UPDATE users SET log_seen_id = MAX(log_seen_id, ?) WHERE id = ?').bind(upto, user.id).run();
  return json({ ok: true });
}

/* ---------- teams (admin) ---------- */

async function findTeam(env, name) {
  const row = await env.DB.prepare('SELECT name FROM teams WHERE name = ? COLLATE NOCASE').bind(name).first();
  return row ? row.name : null;
}

async function listTeams(env) {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.name,
            (SELECT COUNT(*) FROM users u WHERE u.team = t.name COLLATE NOCASE AND u.role = 'member') AS members
       FROM teams t
      ORDER BY t.name COLLATE NOCASE`
  ).all();
  return json({ teams: results });
}

async function createTeam(request, env) {
  const body = await readJson(request);
  const name = clean(body.name, 40);
  if (!name) return fail(400, 'Enter a team name.');
  if (await findTeam(env, name)) return fail(409, 'A team with that name already exists.');
  await env.DB.prepare('INSERT INTO teams (name) VALUES (?)').bind(name).run();
  return json({ ok: true }, 201);
}

async function renameTeam(request, env, id) {
  const team = await env.DB.prepare('SELECT id, name FROM teams WHERE id = ?').bind(id).first();
  if (!team) return fail(404, 'Team not found.');
  const body = await readJson(request);
  const name = clean(body.name, 40);
  if (!name) return fail(400, 'Enter a team name.');

  const clash = await env.DB.prepare('SELECT id FROM teams WHERE name = ? COLLATE NOCASE AND id != ?').bind(name, id).first();
  if (clash) return fail(409, 'A team with that name already exists.');

  await env.DB.batch([
    env.DB.prepare('UPDATE teams SET name = ? WHERE id = ?').bind(name, id),
    env.DB.prepare('UPDATE users SET team = ? WHERE team = ? COLLATE NOCASE').bind(name, team.name),
  ]);
  return json({ ok: true });
}

async function deleteTeam(env, id) {
  const team = await env.DB.prepare('SELECT id, name FROM teams WHERE id = ?').bind(id).first();
  if (!team) return fail(404, 'Team not found.');
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE team = ? COLLATE NOCASE').bind(team.name).first();
  if (row.n > 0) {
    return fail(400, `${team.name} still has ${row.n} ${row.n === 1 ? 'member' : 'members'}. Move them to another team first.`);
  }
  await env.DB.prepare('DELETE FROM teams WHERE id = ?').bind(id).run();
  return json({ ok: true });
}

/* ---------- users (admin) ---------- */

async function listUsers(env) {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.username, u.name, u.team, u.role, u.active, u.phone,
            (SELECT updated_at FROM avatars a WHERE a.user_id = u.id) AS avatar_v,
            (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = u.id AND t.status = 'pending') AS todo_tasks,
            (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = u.id AND t.status = 'in_progress') AS progress_tasks
       FROM users u
      ORDER BY u.role DESC, u.active DESC, u.team, u.name`
  ).all();
  return json({ users: results });
}

async function createUser(request, env) {
  const body = await readJson(request);
  const username = clean(body.username, 32).toLowerCase();
  const name = clean(body.name, 80);
  const role = body.role === 'admin' ? 'admin' : 'member';
  const password = String(body.password || '');
  let team = role === 'admin' ? '' : clean(body.team, 40);
  const ph = role === 'admin' ? { ok: true, value: '' } : parsePhone(body.phone);

  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return fail(400, 'Username must be 3–32 characters: letters, numbers, dot, dash or underscore.');
  if (!name) return fail(400, 'Enter a name.');
  if (!ph.ok) return fail(400, 'Enter the WhatsApp number with its country code (8–15 digits).');
  if (password.length < 8) return fail(400, 'Password must be at least 8 characters.');

  if (team) {
    const found = await findTeam(env, team);
    if (!found) return fail(400, 'Pick a team from the list, or add it under Teams first.');
    team = found;
  }

  const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (exists) return fail(409, 'That username is taken.');

  const { hash, salt } = await hashPassword(password);
  await env.DB.prepare(
    `INSERT INTO users (username, name, team, role, phone, password_hash, salt, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
  )
    .bind(username, name, team, role, ph.value, hash, salt, Date.now())
    .run();
  return json({ ok: true }, 201);
}

async function updateUser(request, env, admin, id) {
  const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!target) return fail(404, 'Person not found.');
  const body = await readJson(request);

  const name = body.name !== undefined ? clean(body.name, 80) : target.name;
  const role = body.role !== undefined ? (body.role === 'admin' ? 'admin' : 'member') : target.role;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : target.active;
  if (!name) return fail(400, 'Enter a name.');

  if (target.id === admin.id && (role !== 'admin' || !active)) {
    return fail(400, 'You cannot remove your own admin access or deactivate yourself.');
  }

  let phone = target.phone || '';
  if (role === 'admin') {
    phone = '';
  } else if (body.phone !== undefined) {
    const ph = parsePhone(body.phone);
    if (!ph.ok) return fail(400, 'Enter the WhatsApp number with its country code (8–15 digits).');
    phone = ph.value;
  }

  let team = body.team !== undefined ? clean(body.team, 40) : target.team;
  if (role === 'admin') {
    team = ''; // admins do not belong to a team
  } else if (body.team !== undefined && team) {
    const found = await findTeam(env, team);
    if (!found) return fail(400, 'Pick a team from the list, or add it under Teams first.');
    team = found;
  }

  let hash = target.password_hash;
  let salt = target.salt;
  const resetPassword = body.password !== undefined && body.password !== '';
  if (resetPassword) {
    if (String(body.password).length < 8) return fail(400, 'Password must be at least 8 characters.');
    ({ hash, salt } = await hashPassword(String(body.password)));
  }

  const statements = [
    env.DB.prepare('UPDATE users SET name = ?, team = ?, role = ?, phone = ?, active = ?, password_hash = ?, salt = ? WHERE id = ?').bind(
      name, team, role, phone, active, hash, salt, id
    ),
  ];
  if (resetPassword || !active) {
    statements.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id));
  }
  await env.DB.batch(statements);
  if (resetPassword || !active || role !== target.role) await kick(env, [id]);
  return json({ ok: true });
}

// Permanently removes the account and every task assigned to it.
async function deleteUser(env, admin, id) {
  if (id === admin.id) return fail(400, 'You cannot delete your own account.');
  const target = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first();
  if (!target) return fail(404, 'Person not found.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM task_blockers WHERE task_id IN (SELECT id FROM tasks WHERE assignee_id = ?)').bind(id),
    env.DB.prepare('DELETE FROM task_blockers WHERE author_id = ?').bind(id),
    env.DB.prepare('UPDATE tasks SET assigned_by = NULL WHERE assigned_by = ?').bind(id),
    env.DB.prepare('DELETE FROM tasks WHERE assignee_id = ?').bind(id),
    env.DB.prepare('UPDATE recurring_tasks SET assigned_by = NULL WHERE assigned_by = ?').bind(id),
    env.DB.prepare('DELETE FROM recurring_tasks WHERE assignee_id = ?').bind(id),
    env.DB.prepare('DELETE FROM resources WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM notes WHERE author_id = ?').bind(id),
    env.DB.prepare('DELETE FROM avatars WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ]);
  await kick(env, [id]);
  return json({ ok: true });
}

/* ---------- router ---------- */

export default {
  // Cron trigger (see wrangler.jsonc): creates each day's copies of repeating tasks.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(Promise.all([generateDue(env), pruneLog(env)]));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method;
    const secure = url.protocol === 'https:';

    if (!path.startsWith('/api/')) return fail(404, 'Not found.');

    // CSRF defence in depth (cookie is also SameSite=Strict)
    if (!['GET', 'HEAD'].includes(method)) {
      const origin = request.headers.get('Origin');
      if (origin) {
        let host = '';
        try { host = new URL(origin).host; } catch { /* ignore */ }
        if (host !== url.host) return fail(403, 'Cross-site request blocked.');
      }
    }

    try {
      // Public routes
      if (path === '/api/login' && method === 'POST') return await login(request, env, secure);
      if (path === '/api/setup' && method === 'POST') return await setup(request, env);

      const user = await getUser(request, env);
      if (path === '/api/me' && method === 'GET') return await me(env, user);
      if (path === '/api/logout' && method === 'POST') return await logout(request, env, secure);

      if (!user) return fail(401, 'Please sign in.');

      if (path === '/api/live' && method === 'GET') return await live(request, env, user);
      if (path === '/api/password' && method === 'POST') return await changeOwnPassword(request, env, user);
      if (path === '/api/tasks' && method === 'GET') return await listTasks(env, user, url);
      if (path === '/api/tasks/mine' && method === 'POST') return await createOwnTask(request, env, user);

      // Per-task routes: permissions are checked inside each handler
      const taskMatch = path.match(/^\/api\/tasks\/(\d+)$/);
      if (taskMatch) {
        const id = Number(taskMatch[1]);
        if (method === 'GET') return await getTask(env, user, id);
        if (method === 'PATCH' || method === 'PUT') return await updateTask(request, env, user, id);
        if (method === 'DELETE') return await deleteTask(env, user, id);
      }
      const blockerAdd = path.match(/^\/api\/tasks\/(\d+)\/blockers$/);
      if (blockerAdd && method === 'POST') return await addBlocker(request, env, user, Number(blockerAdd[1]));
      const blockerResolve = path.match(/^\/api\/blockers\/(\d+)\/resolve$/);
      if (blockerResolve && method === 'POST') return await resolveBlocker(env, user, Number(blockerResolve[1]));

      // Saved sheets and profile photos: every signed-in person, for their own account
      if (path === '/api/resources' && method === 'GET') return await listResources(env, user);
      if (path === '/api/resources' && method === 'POST') return await createResource(request, env, user);
      const resMatch = path.match(/^\/api\/resources\/(\d+)$/);
      if (resMatch && (method === 'PATCH' || method === 'PUT')) return await updateResource(request, env, user, Number(resMatch[1]));
      if (resMatch && method === 'DELETE') return await deleteResource(env, user, Number(resMatch[1]));

      // Notes: every signed-in person (permissions checked in the handlers)
      if (path === '/api/notes' && method === 'GET') return await listNotes(env, user);
      if (path === '/api/notes' && method === 'POST') return await createNote(request, env, user);
      const noteMatch = path.match(/^\/api\/notes\/(\d+)$/);
      if (noteMatch && (method === 'PATCH' || method === 'PUT')) return await updateNote(request, env, user, Number(noteMatch[1]));
      if (noteMatch && method === 'DELETE') return await deleteNote(env, user, Number(noteMatch[1]));

      if (path === '/api/avatar' && method === 'POST') return await setAvatar(request, env, user);
      if (path === '/api/avatar' && method === 'DELETE') return await removeAvatar(env, user, user.id);
      const avMatch = path.match(/^\/api\/avatar\/(\d+)$/);
      if (avMatch && method === 'GET') return await getAvatar(env, user, Number(avMatch[1]));
      if (avMatch && method === 'DELETE') return await removeAvatar(env, user, Number(avMatch[1]));

      // Repeating schedules: members list theirs and change the ones they made (checked in the handlers)
      const recMatch = path.match(/^\/api\/recurring\/(\d+)$/);
      if (user.role !== 'admin') {
        if (path === '/api/recurring' && method === 'GET') return await listRecurring(env, user);
        if (recMatch && method === 'PATCH') return await updateRecurring(request, env, user, Number(recMatch[1]));
        if (recMatch && method === 'DELETE') return await deleteRecurring(env, user, Number(recMatch[1]));
      }

      // Everything below is admin only
      // (/api/tasks/mine is open to members too: they add tasks for themselves, including repeating ones)
      const adminOnly =
        (path === '/api/tasks' && method === 'POST') ||
        /^\/api\/log(\/|$)/.test(path) ||
        path === '/api/users' ||
        /^\/api\/users\/\d+$/.test(path) ||
        path === '/api/teams' ||
        /^\/api\/teams\/\d+$/.test(path) ||
        path === '/api/recurring' ||
        /^\/api\/recurring\/\d+$/.test(path);
      if (adminOnly && user.role !== 'admin') return fail(403, 'Admins only.');

      if (path === '/api/tasks' && method === 'POST') return await createTasks(request, env, user);

      if (path === '/api/log' && method === 'GET') return await listLog(env, user);
      if (path === '/api/log/unread' && method === 'GET') return json({ unread: await unreadCount(env, user) });
      if (path === '/api/log/seen' && method === 'POST') return await markLogSeen(request, env, user);

      if (path === '/api/users' && method === 'GET') return await listUsers(env);
      // People and team changes: refresh every admin screen after a successful change
      const refreshAdmins = async (fn) => {
        const res = await fn();
        if (res.ok) await emit(env, { by: user.id, admins: true });
        return res;
      };
      if (path === '/api/users' && method === 'POST') return await refreshAdmins(() => createUser(request, env));
      const userMatch = path.match(/^\/api\/users\/(\d+)$/);
      if (userMatch && method === 'PATCH') return await refreshAdmins(() => updateUser(request, env, user, Number(userMatch[1])));
      if (userMatch && method === 'DELETE') return await refreshAdmins(() => deleteUser(env, user, Number(userMatch[1])));

      if (path === '/api/recurring' && method === 'GET') return await listRecurring(env, user);
      if (path === '/api/recurring' && method === 'POST') return await createRecurring(request, env, user);
      if (recMatch && method === 'PATCH') return await refreshAdmins(() => updateRecurring(request, env, user, Number(recMatch[1])));
      if (recMatch && method === 'DELETE') return await refreshAdmins(() => deleteRecurring(env, user, Number(recMatch[1])));

      if (path === '/api/teams' && method === 'GET') return await listTeams(env);
      if (path === '/api/teams' && method === 'POST') return await refreshAdmins(() => createTeam(request, env));
      const teamMatch = path.match(/^\/api\/teams\/(\d+)$/);
      if (teamMatch && method === 'PATCH') return await refreshAdmins(() => renameTeam(request, env, Number(teamMatch[1])));
      if (teamMatch && method === 'DELETE') return await refreshAdmins(() => deleteTeam(env, Number(teamMatch[1])));

      return fail(404, 'Not found.');
    } catch (e) {
      console.error(e);
      return fail(500, 'Something went wrong on the server.');
    }
  },
};

/* ---------- Durable Object: one hub that keeps every browser connected ---------- */

// Uses the WebSocket Hibernation API: connections stay open while the object sleeps,
// so nothing is billed for compute while the team is idle. Per-connection details live
// in the socket "attachment", which survives hibernation (plain memory does not).
export class Realtime extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Browsers send "ping" every ~40s to keep the connection alive. Cloudflare answers
    // "pong" without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket.', { status: 426 });

    const userId = Number(request.headers.get('X-Live-User'));
    const role = request.headers.get('X-Live-Role') === 'admin' ? 'admin' : 'member';
    if (!Number.isInteger(userId)) return new Response('Bad request.', { status: 400 });

    const mine = this.ctx.getWebSockets().filter((ws) => (ws.deserializeAttachment() || {}).userId === userId);
    if (mine.length >= 20) return new Response('Too many open connections.', { status: 429 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ userId, role });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Browsers never need to send anything except the auto-answered ping.
  async webSocketMessage() {}
  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, 'closing'); } catch { /* already closed */ } }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch { /* already closed */ } }

  // Called by the Worker (RPC). Sends only a tiny "something changed" signal plus an optional
  // short message; each browser then re-fetches its own data through the normal, permission-checked API.
  async publish(ev) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a) continue;
      let hit = false;
      let text = null;
      if (ev.everyone) { // e.g. a shared note: every signed-in person
        hit = true;
        text = ev.userText ?? null;
      }
      if (Array.isArray(ev.users) && ev.users.includes(a.userId)) {
        hit = true;
        text = ev.userText ?? null;
      }
      if (ev.admins && a.role === 'admin') {
        if (!hit) text = ev.adminText ?? null;
        hit = true;
      }
      if (!hit) continue;
      try {
        ws.send(JSON.stringify({ type: 'changed', by: ev.by ?? null, text }));
      } catch { /* socket already gone */ }
    }
  }

  async kick(ids) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && ids.includes(a.userId)) {
        // Tell the page first so it can re-check its session right away, then close.
        try { ws.send(JSON.stringify({ type: 'bye' })); } catch { /* socket already gone */ }
        try { ws.close(4001, 'session changed'); } catch { /* already closed */ }
      }
    }
  }
}
