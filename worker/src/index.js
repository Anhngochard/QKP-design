// QKP DESIGN API — Cloudflare Worker + D1.
// Thay cho Supabase: đăng nhập và phân quyền, dữ liệu (sellers, designers, colors,
// designs), tạo tài khoản, cấp token Google Drive, link rút gọn.
//
// Bí mật (đặt bằng `wrangler secret put`, không nằm trong code):
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REFRESH_TOKEN
//   SETUP_TOKEN — chỉ cần trong lúc thiết lập: cho phép nhập dữ liệu và đặt mật
//                 khẩu khi chưa ai đăng nhập được. Xong thì xoá secret này đi.

const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100_000; // mức tối đa Workers cho phép
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60_000;
const ROLES = ['admin', 'seller', 'designer'];

const TABLES = {
  sellers: { cols: ['name', 'email', 'phone'], required: ['name'] },
  designers: { cols: ['name', 'email'], required: ['name'] },
  colors: { cols: ['name', 'hex'], required: ['name', 'hex'] },
  designs: {
    cols: [
      'name', 'product', 'gender', 'size', 'color_name', 'seller_id', 'designer_id', 'status', 'priority',
      'due_date', 'seller_notes', 'designer_notes', 'color_refs', 'mockup_front', 'mockup_back', 'mockup_extra',
      'design_file_front', 'design_file_back', 'design_files_extra', 'reused_from_id', 'history',
    ],
    required: ['name'],
    json: ['color_refs', 'mockup_front', 'mockup_back', 'mockup_extra', 'design_file_front', 'design_file_back', 'design_files_extra', 'history'],
    defaults: {
      product: '—', gender: '—', size: '—', color_name: '—', status: 'waiting_design', priority: 'Normal',
      seller_notes: '', designer_notes: '', color_refs: [], mockup_extra: [], design_files_extra: [], history: [],
    },
    enums: {
      status: ['waiting_design', 'check_design', 'fix_design', 'support_customer', 'done'],
      priority: ['Low', 'Normal', 'High', 'Urgent'],
    },
  },
};

const USER_FIELDS = 'id, email, name, role, is_active, seller_id, designer_id, created_at';

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- tiện ích ----------

const nowIso = () => new Date().toISOString();
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sha256(text) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// So sánh không lộ thời gian: băm hai bên rồi mới so.
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

async function verifyPassword(password, stored) {
  const [scheme, iterations, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'pbkdf2' || !hash) return false;
  return safeEqual(b64(await pbkdf2(password, unb64(salt), Number(iterations))), hash);
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, 'Mật khẩu cần tối thiểu 6 ký tự.');
  if (password.length > 200) throw new HttpError(400, 'Mật khẩu quá dài.');
}

const publicUser = (row) => row && { ...row, is_active: !!row.is_active };

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-setup-token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (isLocal || allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

async function readJson(request) {
  try {
    return (await request.json()) || {};
  } catch {
    throw new HttpError(400, 'Dữ liệu gửi lên không hợp lệ.');
  }
}

// ---------- đăng nhập ----------

async function currentUser(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Chưa đăng nhập.', 'NO_SESSION');
  const tokenHash = await sha256(token);
  const user = await env.DB.prepare(
    `select ${USER_FIELDS.split(', ').map((f) => 'u.' + f).join(', ')}
     from sessions s join users u on u.id = s.user_id
     where s.token_hash = ? and s.expires_at > ?`,
  ).bind(tokenHash, Date.now()).first();
  if (!user) throw new HttpError(401, 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.', 'NO_SESSION');
  return { user: publicUser(user), tokenHash };
}

async function requireActive(request, env) {
  const { user } = await currentUser(request, env);
  if (!user.is_active) throw new HttpError(403, 'Tài khoản đã bị khoá.', 'LOCKED');
  return user;
}

async function requireAdmin(request, env) {
  const user = await requireActive(request, env);
  if (user.role !== 'admin') throw new HttpError(403, 'Chỉ Admin mới làm được việc này.');
  return user;
}

async function requireSetupToken(request, env, given) {
  if (!env.SETUP_TOKEN) throw new HttpError(403, 'Chế độ thiết lập đang tắt (chưa đặt SETUP_TOKEN).');
  const token = given ?? request.headers.get('X-Setup-Token') ?? '';
  if (!(await safeEqual(token, env.SETUP_TOKEN))) throw new HttpError(403, 'Mã thiết lập không đúng.');
}

async function assertNotLocked(env, key) {
  const row = await env.DB.prepare('select locked_until from login_attempts where email = ?').bind(key).first();
  if (row && row.locked_until > Date.now()) {
    const minutes = Math.ceil((row.locked_until - Date.now()) / 60_000);
    throw new HttpError(429, `Thử sai quá nhiều lần. Hãy thử lại sau ${minutes} phút.`);
  }
}

async function recordFail(env, key) {
  await env.DB.prepare(
    `insert into login_attempts (email, fails, locked_until) values (?1, 1, 0)
     on conflict (email) do update set
       fails = case when fails + 1 >= ?2 then 0 else fails + 1 end,
       locked_until = case when fails + 1 >= ?2 then ?3 else locked_until end`,
  ).bind(key, MAX_FAILS, Date.now() + LOCK_MS).run();
}

const clearFails = (env, key) => env.DB.prepare('delete from login_attempts where email = ?').bind(key).run();

async function login(request, env) {
  const { email, password } = await readJson(request);
  const key = String(email || '').trim().toLowerCase();
  if (!key || !password) throw new HttpError(400, 'Hãy nhập email và mật khẩu.');
  await assertNotLocked(env, key);

  const row = await env.DB.prepare(`select ${USER_FIELDS}, password_hash from users where email = ?`).bind(key).first();
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    await recordFail(env, key);
    throw new HttpError(401, 'Sai email hoặc mật khẩu.');
  }
  await clearFails(env, key);
  if (!row.is_active) throw new HttpError(403, '🔒 Tài khoản của bạn đã bị khoá. Vui lòng liên hệ Admin.', 'LOCKED');

  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('delete from sessions where expires_at < ?').bind(now),
    env.DB.prepare('insert into sessions (token_hash, user_id, expires_at, created_at) values (?, ?, ?, ?)')
      .bind(await sha256(token), row.id, now + SESSION_DAYS * 86_400_000, now),
  ]);
  const { password_hash: _hidden, ...profile } = row;
  return { token, profile: publicUser(profile) };
}

// Đặt mật khẩu bằng mã thiết lập — dùng khi chưa ai đăng nhập được (vừa chuyển
// dữ liệu sang, hoặc Admin quên mật khẩu).
async function setupPassword(request, env) {
  const { email, password, setup_token: setupToken } = await readJson(request);
  const key = String(email || '').trim().toLowerCase();
  if (!key) throw new HttpError(400, 'Hãy nhập email.');
  await assertNotLocked(env, 'setup:' + key);
  try {
    await requireSetupToken(request, env, setupToken || '');
  } catch (err) {
    await recordFail(env, 'setup:' + key);
    throw err;
  }
  checkPassword(password);
  const user = await env.DB.prepare('select id from users where email = ?').bind(key).first();
  if (!user) throw new HttpError(404, 'Không có tài khoản nào dùng email này.');
  await setPassword(env, user.id, password);
  return { ok: true };
}

// Đổi mật khẩu thì mọi phiên đăng nhập cũ của tài khoản đó bị huỷ.
async function setPassword(env, userId, password) {
  await env.DB.batch([
    env.DB.prepare('update users set password_hash = ? where id = ?').bind(await hashPassword(password), userId),
    env.DB.prepare('delete from sessions where user_id = ?').bind(userId),
  ]);
}

// ---------- tài khoản (Admin) ----------

async function listProfiles(env) {
  const { results } = await env.DB.prepare(`select ${USER_FIELDS} from users order by created_at`).all();
  return results.map(publicUser);
}

async function updateProfile(request, env, admin, id) {
  const body = await readJson(request);
  const sets = [];
  const values = [];
  if ('role' in body) {
    if (!ROLES.includes(body.role)) throw new HttpError(400, 'Vai trò không hợp lệ.');
    if (id === admin.id) throw new HttpError(400, 'Không thể tự đổi vai trò của chính mình.');
    sets.push('role = ?'); values.push(body.role);
  }
  if ('is_active' in body) {
    if (id === admin.id) throw new HttpError(400, 'Không thể tự khoá chính mình.');
    sets.push('is_active = ?'); values.push(body.is_active ? 1 : 0);
  }
  if ('name' in body) { sets.push('name = ?'); values.push(String(body.name || '').slice(0, 200)); }
  for (const field of ['seller_id', 'designer_id']) {
    if (field in body) { sets.push(`${field} = ?`); values.push(body[field] || null); }
  }
  if (!sets.length) throw new HttpError(400, 'Không có gì để cập nhật.');
  const statements = [env.DB.prepare(`update users set ${sets.join(', ')} where id = ?`).bind(...values, id)];
  // Khoá tài khoản thì đăng xuất luôn mọi thiết bị của tài khoản đó.
  if (body.is_active === false) statements.push(env.DB.prepare('delete from sessions where user_id = ?').bind(id));
  const [result] = await env.DB.batch(statements);
  if (!result.meta.changes) throw new HttpError(404, 'Không tìm thấy tài khoản.');
  return { ok: true };
}

async function createAccount(request, env) {
  const { email, password, name, role } = await readJson(request);
  const key = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) throw new HttpError(400, 'Email không hợp lệ.');
  checkPassword(password);
  if (!ROLES.includes(role)) throw new HttpError(400, 'Vai trò không hợp lệ.');
  if (await env.DB.prepare('select 1 from users where email = ?').bind(key).first()) {
    throw new HttpError(409, 'Email này đã có tài khoản.');
  }

  const id = crypto.randomUUID();
  const finalName = String(name || '').trim() || key.split('@')[0];
  const createdAt = nowIso();
  // Seller/Designer mới được tạo luôn hồ sơ tương ứng và liên kết vào tài khoản.
  const linkedId = role === 'admin' ? null : crypto.randomUUID();
  const statements = [];
  if (role === 'seller') {
    statements.push(
      env.DB.prepare('insert into sellers (id, name, email, created_at) values (?, ?, ?, ?)').bind(linkedId, finalName, key, createdAt),
      bump(env, 'sellers'),
    );
  } else if (role === 'designer') {
    statements.push(
      env.DB.prepare('insert into designers (id, name, email, created_at) values (?, ?, ?, ?)').bind(linkedId, finalName, key, createdAt),
      bump(env, 'designers'),
    );
  }
  statements.push(
    env.DB.prepare(
      `insert into users (id, email, name, role, is_active, seller_id, designer_id, password_hash, created_at)
       values (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    ).bind(id, key, finalName, role, role === 'seller' ? linkedId : null, role === 'designer' ? linkedId : null, await hashPassword(password), createdAt),
  );
  await env.DB.batch(statements);
  return { ok: true, id };
}

// ---------- dữ liệu ----------

const bump = (env, table) => env.DB.prepare('update table_versions set version = version + 1 where name = ?').bind(table);

async function tableVersion(env, table) {
  const row = await env.DB.prepare('select version from table_versions where name = ?').bind(table).first();
  return row ? row.version : 0;
}

function fromRow(table, row) {
  const out = { ...row };
  for (const col of TABLES[table].json || []) {
    try {
      out[col] = row[col] == null ? null : JSON.parse(row[col]);
    } catch {
      out[col] = null;
    }
  }
  return out;
}

// Chuẩn hoá một dòng gửi lên thành danh sách giá trị theo đúng thứ tự cột.
function toValues(table, id, body) {
  const spec = TABLES[table];
  const row = {};
  for (const col of spec.cols) {
    let value = body[col];
    if (value === undefined || value === null || value === '') value = spec.defaults?.[col] ?? (value === '' ? '' : null);
    row[col] = value;
  }
  for (const col of spec.required) {
    if (typeof row[col] !== 'string' || !row[col].trim()) throw new HttpError(400, `Thiếu trường "${col}".`);
  }
  for (const [col, allowed] of Object.entries(spec.enums || {})) {
    if (!allowed.includes(row[col])) throw new HttpError(400, `Giá trị "${col}" không hợp lệ.`);
  }
  if (row.due_date) {
    const due = new Date(row.due_date);
    if (Number.isNaN(due.getTime())) throw new HttpError(400, 'Hạn chót không hợp lệ.');
    row.due_date = due.toISOString();
  }
  for (const col of spec.json || []) row[col] = row[col] == null ? null : JSON.stringify(row[col]);
  for (const col of spec.cols) {
    if (row[col] != null && typeof row[col] !== 'string') row[col] = String(row[col]);
  }
  const created = body.created_at ? new Date(body.created_at) : null;
  const createdAt = created && !Number.isNaN(created.getTime()) ? created.toISOString() : nowIso();
  return [id, ...spec.cols.map((col) => row[col]), createdAt];
}

// Ghi đè cả dòng nếu đã có, giữ nguyên created_at ban đầu.
function upsertStatement(env, table, id, body) {
  const { cols } = TABLES[table];
  const names = ['id', ...cols, 'created_at'];
  return env.DB.prepare(
    `insert into ${table} (${names.join(', ')}) values (${names.map(() => '?').join(', ')})
     on conflict (id) do update set ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`,
  ).bind(...toValues(table, id, body));
}

async function listRows(env, table, url) {
  const version = await tableVersion(env, table);
  if (url.searchParams.get('v') === String(version)) return { version, unchanged: true };
  const { results } = await env.DB.prepare(`select * from ${table} order by created_at, id`).all();
  return { version, rows: results.map((row) => fromRow(table, row)) };
}

async function getRow(env, table, id) {
  const row = await env.DB.prepare(`select * from ${table} where id = ?`).bind(id).first();
  return row ? fromRow(table, row) : null;
}

async function putRow(request, env, table, id) {
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(id)) throw new HttpError(400, 'ID không hợp lệ.');
  const results = await env.DB.batch([
    upsertStatement(env, table, id, await readJson(request)),
    bump(env, table),
    env.DB.prepare('select version from table_versions where name = ?').bind(table),
  ]);
  return { version: results[2].results[0].version, row: await getRow(env, table, id) };
}

async function deleteRow(env, table, id) {
  const statements = [env.DB.prepare(`delete from ${table} where id = ?`).bind(id), bump(env, table)];
  // Thay cho "on delete set null" của Postgres.
  if (table === 'sellers' || table === 'designers') {
    const field = table === 'sellers' ? 'seller_id' : 'designer_id';
    statements.push(
      env.DB.prepare(`update designs set ${field} = null where ${field} = ?`).bind(id),
      env.DB.prepare(`update users set ${field} = null where ${field} = ?`).bind(id),
      bump(env, 'designs'),
    );
  }
  if (table === 'designs') {
    statements.push(env.DB.prepare('update designs set reused_from_id = null where reused_from_id = ?').bind(id));
  }
  await env.DB.batch(statements);
  return { ok: true };
}

// ---------- Google Drive ----------

async function driveToken(env) {
  const { GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret, GOOGLE_OAUTH_REFRESH_TOKEN: refreshToken } = env;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new HttpError(500, 'Chưa cấu hình đủ GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / GOOGLE_OAUTH_REFRESH_TOKEN.');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  if (!res.ok) throw new HttpError(502, 'Google từ chối cấp quyền Drive. Kiểm tra lại các secret GOOGLE_OAUTH_*.');
  const { access_token: accessToken, expires_in: expiresIn } = await res.json();
  return { access_token: accessToken, expires_in: expiresIn };
}

// ---------- thư viện Drive ----------
// Trang "Thư viện Drive" cần đọc và tải lên cả những thư mục được tạo tay trong
// Drive, mà quyền drive.file của token upload không thấy được. Admin cấp quyền
// Drive đầy đủ riêng một lần và nó chỉ nằm ở Worker: trình duyệt không bao giờ nhận
// token này. Worker chỉ dùng nó cho hai việc, đều giới hạn bên trong thư mục
// "Design Files": liệt kê nội dung, và mở một phiên tải lên cho đúng một file mới.

const DRIVE_ROOT_FOLDER_ID = '1-G0dGt0B9YFCkSFTrMJxV1FeGFFIZV31'; // "QKP Design Files"
const LIBRARY_FOLDER_NAME = 'Design Files';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly'; // lần kết nối đầu chỉ xin quyền này
const DRIVE_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive';
const LIBRARY_UPLOAD_ROLES = ['admin', 'designer', 'seller'];
const LIBRARY_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
const DRIVE_ID = /^[\w-]{10,100}$/;
const LIBRARY_MAX_DEPTH = 12;

async function getSetting(env, key) {
  return (await env.DB.prepare('select value from app_settings where key = ?').bind(key).first())?.value ?? null;
}
async function setSetting(env, key, value) {
  await env.DB.prepare(
    'insert into app_settings (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at',
  ).bind(key, value, nowIso()).run();
}

function appOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// Admin bấm "Kết nối": trả về link trang cấp quyền của Google.
async function driveReadConnect(request, env) {
  const { returnTo } = await readJson(request);
  let back;
  try { back = new URL(returnTo); } catch { throw new HttpError(400, 'Thiếu returnTo.'); }
  const isLocal = /^(localhost|127\.0\.0\.1)$/.test(back.hostname) && back.protocol === 'http:';
  if (!isLocal && !appOrigins(env).includes(back.origin)) throw new HttpError(400, 'returnTo không hợp lệ.');
  if (!env.GOOGLE_OAUTH_CLIENT_ID) throw new HttpError(500, 'Chưa cấu hình GOOGLE_OAUTH_CLIENT_ID.');

  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  await setSetting(env, 'drive_read_state', JSON.stringify({
    hash: await sha256(state), expires: Date.now() + 10 * 60_000, returnTo: `${back.origin}${back.pathname}`,
  }));
  const redirectUri = `${new URL(request.url).origin}/auth/drive-read/callback`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
    scope: DRIVE_WRITE_SCOPE, access_type: 'offline', prompt: 'consent', state,
  })}`;
  return { url, redirectUri };
}

const textPage = (message, status = 400) => new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// Google gọi lại sau khi Admin đồng ý. Không có phiên đăng nhập ở đây; "state" chứng
// minh yêu cầu này bắt đầu từ một Admin trong vòng 10 phút trước.
async function driveReadCallback(request, env) {
  const url = new URL(request.url);
  const saved = JSON.parse((await getSetting(env, 'drive_read_state')) || 'null');
  const state = url.searchParams.get('state') || '';
  if (!saved || saved.expires < Date.now() || !(await safeEqual(await sha256(state), saved.hash))) {
    return textPage('Yêu cầu kết nối đã hết hạn. Quay lại app và bấm "Kết nối Google Drive" lần nữa.');
  }
  await env.DB.prepare("delete from app_settings where key = 'drive_read_state'").run();
  const code = url.searchParams.get('code');
  if (!code) return textPage('Bạn chưa đồng ý cấp quyền nên chưa kết nối được. Quay lại app để thử lại.');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_OAUTH_CLIENT_ID, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      redirect_uri: `${url.origin}/auth/drive-read/callback`, grant_type: 'authorization_code',
    }),
  });
  const token = await res.json().catch(() => ({}));
  if (!res.ok || !token.refresh_token) return textPage('Google không cấp quyền. Quay lại app để thử lại.', 502);
  if (!String(token.scope || '').split(' ').includes(DRIVE_WRITE_SCOPE)) {
    return textPage('Bạn chưa tích ô cho phép xem và sửa file Google Drive. Quay lại app, kết nối lại và tích ô đó.');
  }
  // Phải đúng tài khoản Google đang giữ thư mục của app.
  const check = await fetch(`https://www.googleapis.com/drive/v3/files/${DRIVE_ROOT_FOLDER_ID}?fields=id`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });
  if (!check.ok) return textPage('Tài khoản Google vừa chọn không thấy thư mục "QKP Design Files". Hãy kết nối lại bằng tài khoản đang giữ thư mục đó.');

  await setSetting(env, 'drive_read_refresh_token', token.refresh_token);
  await setSetting(env, 'drive_library_scope', DRIVE_WRITE_SCOPE);
  driveReadCache = null;
  return new Response(null, { status: 302, headers: { Location: `${saved.returnTo}#/drive-library` } });
}

let driveReadCache = null; // { token, expires } — sống theo từng máy chủ Worker
let libraryRootId = null;

async function driveReadToken(env) {
  if (driveReadCache && driveReadCache.expires > Date.now() + 60_000) return driveReadCache.token;
  const refreshToken = await getSetting(env, 'drive_read_refresh_token');
  if (!refreshToken) throw new HttpError(409, 'Chưa kết nối quyền đọc Google Drive.', 'DRIVE_NOT_CONNECTED');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_OAUTH_CLIENT_ID, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: refreshToken, grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new HttpError(409, 'Quyền đọc Google Drive đã hết hạn hoặc bị thu hồi. Admin cần kết nối lại.', 'DRIVE_NOT_CONNECTED');
  const data = await res.json();
  driveReadCache = { token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return driveReadCache.token;
}

async function driveGet(env, path) {
  const res = await fetch(`https://www.googleapis.com/drive/v3/${path}`, { headers: { Authorization: `Bearer ${await driveReadToken(env)}` } });
  if (res.status === 404) throw new HttpError(404, 'Không tìm thấy thư mục này trên Drive.');
  if (!res.ok) {
    console.error('drive', res.status, (await res.text()).slice(0, 300));
    throw new HttpError(502, 'Google Drive đang lỗi. Thử lại sau.');
  }
  return res.json();
}

async function libraryRoot(env) {
  if (libraryRootId) return libraryRootId;
  const q = `'${DRIVE_ROOT_FOLDER_ID}' in parents and name = '${LIBRARY_FOLDER_NAME}' and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
  const data = await driveGet(env, `files?q=${encodeURIComponent(q)}&orderBy=createdTime&pageSize=1&fields=files(id)`);
  libraryRootId = data.files?.[0]?.id || null;
  if (!libraryRootId) throw new HttpError(404, `Chưa có thư mục "${LIBRARY_FOLDER_NAME}" trên Drive.`);
  return libraryRootId;
}

// Đường đi từ "Design Files" xuống thư mục được hỏi. Ném 403 nếu thư mục đó không
// nằm bên trong "Design Files": người dùng không được dùng API này để xem chỗ khác.
async function libraryPath(env, folderId, rootId) {
  const path = [];
  let id = folderId;
  for (let depth = 0; depth < LIBRARY_MAX_DEPTH; depth++) {
    if (id === rootId) return [{ id: rootId, name: LIBRARY_FOLDER_NAME }, ...path];
    const file = await driveGet(env, `files/${id}?fields=id,name,mimeType,parents,trashed`);
    if (file.mimeType !== DRIVE_FOLDER_MIME || file.trashed || !file.parents?.length) break;
    path.unshift({ id: file.id, name: file.name });
    [id] = file.parents;
  }
  throw new HttpError(403, 'Thư mục này không nằm trong thư viện.');
}

// Quyền ghi chỉ có sau khi Admin kết nối lại với quyền đầy đủ; lần kết nối đầu
// (chỉ đọc) không ghi lại dòng cài đặt này.
async function libraryCanWrite(env) {
  return (await getSetting(env, 'drive_library_scope')) === DRIVE_WRITE_SCOPE;
}

// Mở một phiên tải lên của Google cho đúng một file mới trong thư mục được chọn, rồi
// đưa địa chỉ phiên đó cho trình duyệt để nó gửi thẳng file lên Google. Địa chỉ này
// chỉ dùng được cho file đó, không đọc hay sửa được gì khác trong Drive.
async function libraryUploadStart(request, env, user) {
  if (!LIBRARY_UPLOAD_ROLES.includes(user.role)) throw new HttpError(403, 'Tài khoản này không được tải file lên thư viện.');
  if (!(await libraryCanWrite(env))) throw new HttpError(409, 'Chưa cấp quyền tải lên Google Drive.', 'DRIVE_WRITE_NOT_CONNECTED');
  const body = await readJson(request);
  const name = String(body.name || '').trim();
  const size = Number(body.size);
  const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(body.mimeType || '') ? body.mimeType : 'application/octet-stream';
  if (!name || name.length > 200 || /[\u0000-\u001f\/\\]/.test(name)) throw new HttpError(400, 'Tên file không hợp lệ.');
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'File trống hoặc thiếu dung lượng.');
  if (size > LIBRARY_UPLOAD_MAX_BYTES) throw new HttpError(400, 'File lớn hơn 500 MB.');

  const rootId = await libraryRoot(env);
  const folderId = body.folder || rootId;
  if (!DRIVE_ID.test(folderId)) throw new HttpError(400, 'Mã thư mục không hợp lệ.');
  await libraryPath(env, folderId, rootId);

  // Google chỉ cho trình duyệt gửi file tới phiên này nếu lúc mở phiên có ghi rõ
  // trang nào sẽ gửi (Origin).
  const origin = request.headers.get('Origin') || '';
  const start = async () => {
    const headers = {
      Authorization: `Bearer ${await driveReadToken(env)}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
    };
    if (origin) headers.Origin = origin;
    return fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name', {
      method: 'POST', headers, body: JSON.stringify({ name, parents: [folderId] }),
    });
  };
  let res = await start();
  // Máy chủ này có thể còn giữ mã truy cập cấp từ lúc thư viện mới chỉ có quyền đọc
  // (mỗi máy chủ Worker nhớ riêng). Bỏ mã cũ, xin mã mới rồi thử lại một lần.
  if (res.status === 401 || res.status === 403) {
    driveReadCache = null;
    res = await start();
  }
  const uploadUrl = res.headers.get('Location');
  if (!res.ok || !uploadUrl) {
    const text = (await res.text()).slice(0, 600);
    console.error('drive upload start', res.status, text);
    let reason = '';
    try { reason = JSON.parse(text).error?.errors?.[0]?.reason || ''; } catch { /* không phải JSON */ }
    if (reason === 'storageQuotaExceeded') throw new HttpError(409, 'Google Drive của tài khoản đã kết nối hết dung lượng.');
    if (res.status === 403) {
      throw new HttpError(409, `Google từ chối quyền tải lên (${reason || 'không rõ lý do'}). Admin cần kết nối lại Google Drive.`, 'DRIVE_WRITE_NOT_CONNECTED');
    }
    throw new HttpError(502, `Google Drive đang lỗi (${res.status}${reason ? ' ' + reason : ''}). Thử lại sau.`);
  }
  return { uploadUrl };
}

// Tạo một thư mục con bên trong thư viện (mọi vai trò được tải lên đều tạo được).
async function libraryCreateFolder(request, env, user) {
  if (!LIBRARY_UPLOAD_ROLES.includes(user.role)) throw new HttpError(403, 'Tài khoản này không được tạo thư mục trong thư viện.');
  if (!(await libraryCanWrite(env))) throw new HttpError(409, 'Chưa cấp quyền ghi Google Drive.', 'DRIVE_WRITE_NOT_CONNECTED');
  const body = await readJson(request);
  const name = String(body.name || '').trim();
  if (!name || name.length > 100 || /[\u0000-\u001f\/\\]/.test(name)) throw new HttpError(400, 'Tên thư mục không hợp lệ (tối đa 100 ký tự, không chứa / hoặc \\).');

  const rootId = await libraryRoot(env);
  const folderId = body.folder || rootId;
  if (!DRIVE_ID.test(folderId)) throw new HttpError(400, 'Mã thư mục không hợp lệ.');
  await libraryPath(env, folderId, rootId);

  // Drive cho phép hai thư mục trùng tên trong cùng một chỗ; ở đây thì không, để khỏi nhầm.
  const q = `'${folderId}' in parents and name = '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
  const existing = await driveGet(env, `files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`);
  if (existing.files?.length) throw new HttpError(409, 'Đã có thư mục tên này ở đây.');

  const create = async () => fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await driveReadToken(env)}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name, mimeType: DRIVE_FOLDER_MIME, parents: [folderId] }),
  });
  let res = await create();
  if (res.status === 401 || res.status === 403) { driveReadCache = null; res = await create(); }
  if (!res.ok) {
    const text = (await res.text()).slice(0, 600);
    console.error('drive create folder', res.status, text);
    let reason = '';
    try { reason = JSON.parse(text).error?.errors?.[0]?.reason || ''; } catch { /* không phải JSON */ }
    if (res.status === 403) throw new HttpError(409, `Google từ chối tạo thư mục (${reason || 'không rõ lý do'}).`);
    throw new HttpError(502, `Google Drive đang lỗi (${res.status}${reason ? ' ' + reason : ''}). Thử lại sau.`);
  }
  const made = await res.json();
  return { id: made.id, name: made.name };
}

// Xoá một thư mục con của thư viện: chuyển vào thùng rác của Google Drive (khôi phục
// được trong 30 ngày), không xoá vĩnh viễn. Thư mục trống thì ai được tải lên cũng xoá
// được; thư mục còn file hoặc thư mục con thì chỉ Admin, để một cú bấm nhầm không làm
// mất cả kho file.
async function libraryDeleteFolder(request, env, user) {
  if (!LIBRARY_UPLOAD_ROLES.includes(user.role)) throw new HttpError(403, 'Tài khoản này không được xoá thư mục trong thư viện.');
  if (!(await libraryCanWrite(env))) throw new HttpError(409, 'Chưa cấp quyền ghi Google Drive.', 'DRIVE_WRITE_NOT_CONNECTED');
  const body = await readJson(request);
  const folderId = String(body.id || '');
  if (!DRIVE_ID.test(folderId)) throw new HttpError(400, 'Mã thư mục không hợp lệ.');
  const rootId = await libraryRoot(env);
  if (folderId === rootId) throw new HttpError(403, 'Không xoá được thư mục gốc của thư viện.');
  const path = await libraryPath(env, folderId, rootId);
  const name = path[path.length - 1].name;

  const inside = await driveGet(env, `files?q=${encodeURIComponent(`'${folderId}' in parents and trashed = false`)}&fields=files(id)&pageSize=1`);
  if (inside.files?.length && user.role !== 'admin') {
    throw new HttpError(409, `Thư mục "${name}" còn file bên trong nên chỉ Admin xoá được.`, 'FOLDER_NOT_EMPTY');
  }

  const trash = async () => fetch(`https://www.googleapis.com/drive/v3/files/${folderId}?fields=id`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${await driveReadToken(env)}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ trashed: true }),
  });
  let res = await trash();
  if (res.status === 401 || res.status === 403) { driveReadCache = null; res = await trash(); }
  if (!res.ok) {
    const text = (await res.text()).slice(0, 600);
    console.error('drive trash folder', res.status, text);
    let reason = '';
    try { reason = JSON.parse(text).error?.errors?.[0]?.reason || ''; } catch { /* không phải JSON */ }
    if (res.status === 403) throw new HttpError(409, `Google từ chối xoá thư mục này (${reason || 'không rõ lý do'}). Thường là vì thư mục do tài khoản Google khác tạo.`);
    throw new HttpError(502, `Google Drive đang lỗi (${res.status}${reason ? ' ' + reason : ''}). Thử lại sau.`);
  }
  return { id: folderId, name, hadContent: Boolean(inside.files?.length) };
}

async function driveLibrary(env, url, user) {
  const rootId = await libraryRoot(env);
  const folderId = url.searchParams.get('folder') || rootId;
  if (!DRIVE_ID.test(folderId)) throw new HttpError(400, 'Mã thư mục không hợp lệ.');
  const breadcrumb = await libraryPath(env, folderId, rootId);

  const pageToken = url.searchParams.get('pageToken') || '';
  const query = new URLSearchParams({
    q: `'${folderId}' in parents and trashed = false`,
    orderBy: 'folder,name_natural',
    pageSize: '200',
    fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink,webViewLink,imageMediaMetadata(width,height))',
  });
  if (pageToken) query.set('pageToken', pageToken);
  const data = await driveGet(env, `files?${query}`);
  const folders = [];
  const files = [];
  for (const f of data.files || []) {
    if (f.mimeType === DRIVE_FOLDER_MIME) folders.push({ id: f.id, name: f.name, modifiedTime: f.modifiedTime });
    else {
      files.push({
        id: f.id, name: f.name, mimeType: f.mimeType, size: Number(f.size) || 0, modifiedTime: f.modifiedTime,
        thumbnail: f.thumbnailLink || null, viewUrl: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
        width: f.imageMediaMetadata?.width || null, height: f.imageMediaMetadata?.height || null,
      });
    }
  }
  const canWrite = await libraryCanWrite(env);
  return {
    breadcrumb, folders, files, nextPageToken: data.nextPageToken || null,
    canUpload: canWrite && LIBRARY_UPLOAD_ROLES.includes(user.role),
    // Admin thấy nút cấp thêm quyền khi thư viện mới chỉ có quyền đọc.
    needsWriteAccess: !canWrite && user.role === 'admin',
  };
}

// ---------- link rút gọn ----------

function randomCode(length = 7) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (n) => chars[n % chars.length]).join('');
}

async function createShortLink(request, env) {
  const { url: target } = await readJson(request);
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new HttpError(400, 'Thiếu url.');
  }
  if (parsed.protocol !== 'https:') throw new HttpError(400, 'Chỉ rút gọn được link https.');
  const existing = await env.DB.prepare('select code from short_links where target_url = ?').bind(target).first();
  if (existing) return { code: existing.code };
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    try {
      await env.DB.prepare('insert into short_links (code, target_url, created_at) values (?, ?, ?)').bind(code, target, nowIso()).run();
      return { code };
    } catch {
      // trùng mã (hoặc người khác vừa tạo cùng link): thử lại
      const again = await env.DB.prepare('select code from short_links where target_url = ?').bind(target).first();
      if (again) return { code: again.code };
    }
  }
  throw new HttpError(500, 'Không tạo được short link, thử lại.');
}

// ---------- nhập dữ liệu từ Supabase (chỉ khi có SETUP_TOKEN) ----------

async function importRows(request, env) {
  const { table, rows } = await readJson(request);
  if (!Array.isArray(rows) || rows.length > 200) throw new HttpError(400, 'Cần "rows" là mảng tối đa 200 dòng.');
  let statements;
  if (TABLES[table]) {
    statements = rows.map((row) => upsertStatement(env, table, String(row.id), row));
    statements.push(bump(env, table));
  } else if (table === 'profiles') {
    // Mật khẩu không chuyển sang được: mỗi tài khoản phải đặt mật khẩu mới.
    statements = rows.map((row) =>
      env.DB.prepare(
        `insert into users (id, email, name, role, is_active, seller_id, designer_id, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (id) do update set email = excluded.email, name = excluded.name, role = excluded.role,
           is_active = excluded.is_active, seller_id = excluded.seller_id, designer_id = excluded.designer_id`,
      ).bind(
        String(row.id), String(row.email).trim().toLowerCase(), row.name || '', ROLES.includes(row.role) ? row.role : 'seller',
        row.is_active === false ? 0 : 1, row.seller_id || null, row.designer_id || null,
        row.created_at ? new Date(row.created_at).toISOString() : nowIso(),
      ));
  } else if (table === 'short_links') {
    statements = rows.map((row) =>
      env.DB.prepare('insert or ignore into short_links (code, target_url, created_at) values (?, ?, ?)')
        .bind(String(row.code), String(row.target_url), row.created_at ? new Date(row.created_at).toISOString() : nowIso()));
  } else {
    throw new HttpError(400, 'Bảng không hợp lệ.');
  }
  if (statements.length) await env.DB.batch(statements);
  return { ok: true, count: rows.length };
}

// ---------- định tuyến ----------

async function handle(request, env) {
  const url = new URL(request.url);
  const { method } = request;
  const parts = url.pathname.split('/').filter(Boolean);
  const route = `${method} /${parts.join('/')}`;

  if (method === 'GET' && parts[0] === 's' && parts.length === 2) {
    const row = await env.DB.prepare('select target_url from short_links where code = ?').bind(parts[1]).first();
    if (!row) return new Response('Không tìm thấy link này.', { status: 404 });
    return new Response(null, { status: 302, headers: { Location: row.target_url } });
  }

  if (route === 'GET /') return { ok: true, service: 'qkp-design-api' };
  if (route === 'POST /auth/login') return login(request, env);
  if (route === 'POST /auth/setup-password') return setupPassword(request, env);
  if (route === 'GET /auth/me') return { profile: (await currentUser(request, env)).user };
  if (route === 'POST /auth/logout') {
    const { tokenHash } = await currentUser(request, env);
    await env.DB.prepare('delete from sessions where token_hash = ?').bind(tokenHash).run();
    return { ok: true };
  }
  if (route === 'POST /auth/password') {
    const { user } = await currentUser(request, env);
    const { current, password } = await readJson(request);
    const row = await env.DB.prepare('select password_hash from users where id = ?').bind(user.id).first();
    if (!(await verifyPassword(current || '', row.password_hash))) throw new HttpError(400, 'Mật khẩu hiện tại không đúng.');
    checkPassword(password);
    await setPassword(env, user.id, password);
    return { ok: true };
  }

  if (route === 'GET /auth/drive-read/callback') return driveReadCallback(request, env);

  if (route === 'POST /admin/import') {
    await requireSetupToken(request, env);
    return importRows(request, env);
  }

  if (parts[0] !== 'api') throw new HttpError(404, 'Không có đường dẫn này.');

  if (parts[1] === 'profiles') {
    const admin = await requireAdmin(request, env);
    if (method === 'GET' && parts.length === 2) return listProfiles(env);
    if (method === 'POST' && parts.length === 2) return createAccount(request, env);
    if (method === 'PATCH' && parts.length === 3) return updateProfile(request, env, admin, parts[2]);
    if (method === 'POST' && parts.length === 4 && parts[3] === 'password') {
      const { password } = await readJson(request);
      checkPassword(password);
      if (!(await env.DB.prepare('select 1 from users where id = ?').bind(parts[2]).first())) throw new HttpError(404, 'Không tìm thấy tài khoản.');
      await setPassword(env, parts[2], password);
      return { ok: true };
    }
    throw new HttpError(404, 'Không có đường dẫn này.');
  }

  if (route === 'POST /api/drive-library/connect') {
    await requireAdmin(request, env);
    return driveReadConnect(request, env);
  }

  const user = await requireActive(request, env);
  if (route === 'POST /api/drive-token') return driveToken(env);
  if (route === 'GET /api/drive-library') return driveLibrary(env, url, user);
  if (route === 'POST /api/drive-library/upload') return libraryUploadStart(request, env, user);
  if (route === 'POST /api/drive-library/folder') return libraryCreateFolder(request, env, user);
  if (route === 'POST /api/drive-library/folder/delete') return libraryDeleteFolder(request, env, user);
  if (route === 'POST /api/shortlink') return createShortLink(request, env);

  const table = parts[1];
  if (!TABLES[table]) throw new HttpError(404, 'Không có đường dẫn này.');
  if (method === 'GET' && parts.length === 2) return listRows(env, table, url);
  if (parts.length === 3) {
    if (method === 'GET') return { row: await getRow(env, table, parts[2]) };
    if (method === 'PUT') return putRow(request, env, table, parts[2]);
    if (method === 'DELETE') return deleteRow(env, table, parts[2]);
  }
  throw new HttpError(404, 'Không có đường dẫn này.');
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let response;
    try {
      const result = await handle(request, env);
      response = result instanceof Response ? result : Response.json(result);
    } catch (err) {
      if (err instanceof HttpError) {
        response = Response.json({ error: err.message, code: err.code }, { status: err.status });
      } else {
        console.error(err);
        response = Response.json({ error: 'Lỗi máy chủ. Thử lại sau.' }, { status: 500 });
      }
    }
    response = new Response(response.body, response);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
};
