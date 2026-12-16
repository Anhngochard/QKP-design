import { api } from './api.js';
import { setLocalPreview } from './imageTransform.js';

// ID thư mục "QKP Design Files" trên Drive cá nhân của người dùng đã Authorize
// qua OAuth (xem driveToken trong worker/src/index.js). Không phải thông tin bí mật —
// chỉ là nơi file sẽ được lưu vào.
const DRIVE_FOLDER_ID = '1-G0dGt0B9YFCkSFTrMJxV1FeGFFIZV31';

// File được chia vào hai thư mục con của thư mục trên: mockup do seller up lên
// và file thiết kế do designer up lên.
const SUBFOLDERS = { mockup: 'Mockup', design: 'Design Files' };
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FOLDER_CACHE_KEY = 'qkp_drive_folders';
const folderPromises = {};

function readFolderCache() {
  try { return JSON.parse(localStorage.getItem(FOLDER_CACHE_KEY)) || {}; } catch { return {}; }
}
function writeFolderCache(kind, id) {
  try {
    const cache = readFolderCache();
    if (id) cache[kind] = id; else delete cache[kind];
    localStorage.setItem(FOLDER_CACHE_KEY, JSON.stringify(cache));
  } catch { /* không lưu được thì lần sau tìm lại */ }
}

// Tìm thư mục con theo tên; chưa có thì tạo. Nếu hai người cùng tạo một lúc thành
// hai thư mục trùng tên, ai cũng chọn cái được tạo sớm nhất nên vẫn dồn về một chỗ.
async function findOrCreateFolder(kind, accessToken) {
  const name = SUBFOLDERS[kind];
  const headers = { Authorization: `Bearer ${accessToken}` };
  const find = async () => {
    const q = `'${DRIVE_FOLDER_ID}' in parents and name = '${name}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime&pageSize=1&fields=files(id)`,
      { headers },
    );
    if (!res.ok) throw new Error(`Lỗi tìm thư mục "${name}" trên Drive: ${await res.text()}`);
    return (await res.json()).files?.[0]?.id || null;
  };
  const existing = await find();
  if (existing) return existing;
  const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [DRIVE_FOLDER_ID] }),
  });
  if (!res.ok) throw new Error(`Lỗi tạo thư mục "${name}" trên Drive: ${await res.text()}`);
  const created = (await res.json()).id;
  return (await find()) || created;
}

function getFolderId(kind, accessToken) {
  const cached = readFolderCache()[kind];
  if (cached) return Promise.resolve(cached);
  if (!folderPromises[kind]) {
    folderPromises[kind] = findOrCreateFolder(kind, accessToken)
      .then((id) => { writeFolderCache(kind, id); return id; })
      .finally(() => { delete folderPromises[kind]; });
  }
  return folderPromises[kind];
}

let cachedToken = null;
let cachedExpiry = 0;

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && now < cachedExpiry - 60_000) return cachedToken;
  const data = await api('/api/drive-token', { method: 'POST' });
  if (!data?.access_token) throw new Error('Không lấy được quyền truy cập Google Drive.');
  cachedToken = data.access_token;
  cachedExpiry = now + (data.expires_in || 3600) * 1000;
  return cachedToken;
}

// ---- Khung tiến độ upload (góc dưới bên phải) ----
// Trước đây lúc upload màn hình không hiện gì nên trông như app bị đơ.

export function progressRow(file) {
  let panel = document.getElementById('upload-progress');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'upload-progress';
    document.body.appendChild(panel);
  }
  const row = document.createElement('div');
  row.className = 'upload-row';
  row.innerHTML = '<div class="upload-name"></div><div class="upload-bar"><div></div></div><div class="upload-state"></div>';
  row.querySelector('.upload-name').textContent = file.name;
  panel.appendChild(row);
  const state = row.querySelector('.upload-state');
  const bar = row.querySelector('.upload-bar > div');
  return {
    set(fraction) {
      const percent = Math.round(fraction * 100);
      bar.style.width = `${percent}%`;
      state.textContent = percent >= 100 ? 'Đang hoàn tất…' : `Đang tải lên… ${percent}%`;
    },
    done() {
      row.remove();
      if (!panel.children.length) panel.remove();
    },
  };
}

// Gửi file bằng XMLHttpRequest vì fetch không báo được đã gửi bao nhiêu phần trăm.
function sendWithProgress(url, accessToken, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new Error('Mất kết nối khi đang tải file lên Drive.'));
    xhr.send(form);
  });
}

// Uploads a File straight to the Google Drive subfolder for its kind
// ('mockup' or 'design'), then makes it viewable by anyone with the link so the
// rest of the app can keep treating the result as just "a URL".
export async function uploadFileToDrive(file, kind) {
  if (!SUBFOLDERS[kind]) throw new Error(`Loại file không hợp lệ: ${kind}`);
  const progress = progressRow(file);
  progress.set(0);
  try {
    const accessToken = await getAccessToken();

    const send = async () => {
      const metadata = { name: file.name, parents: [await getFolderId(kind, accessToken)] };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', file);
      return sendWithProgress(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
        accessToken, form, (fraction) => progress.set(fraction),
      );
    };

    let uploadRes = await send();
    if (uploadRes.status === 404) {
      // Thư mục đã nhớ bị xoá trên Drive: quên nó đi, tìm/tạo lại rồi thử lần nữa.
      writeFolderCache(kind, null);
      uploadRes = await send();
    }
    if (!uploadRes.ok) throw new Error(`Lỗi upload lên Drive: ${uploadRes.text}`);
    const uploaded = JSON.parse(uploadRes.text);
    progress.set(1);

    const permRes = await fetch(`https://www.googleapis.com/drive/v3/files/${uploaded.id}/permissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    });
    if (!permRes.ok) throw new Error(`Lỗi chia sẻ file trên Drive: ${await permRes.text()}`);

    // Dùng cho <img src>: "uc?export=view" bị Google chặn/redirect thất thường khi
    // hotlink (ảnh không hiện, hoặc ra trang cảnh báo virus-scan). "thumbnail" là
    // endpoint Google dùng để nhúng ảnh (Google Sites/Classroom...), ổn định hơn nhiều.
    const url = `https://drive.google.com/thumbnail?id=${uploaded.id}&sz=w1000`;
    // Drive cần vài giây mới tạo xong ảnh xem trước cho file vừa up, nên trong lúc
    // đó ảnh hiện trắng. Tab này đã có sẵn file, cho nó hiện luôn từ máy.
    await setLocalPreview(url, file);

    return {
      id: uploaded.id,
      name: uploaded.name,
      url,
      // Trang xem trước chuẩn của Drive — có nút Download riêng, luôn đúng tên file gốc.
      viewUrl: uploaded.webViewLink,
      provider: 'drive',
    };
  } finally {
    progress.done();
  }
}

// ---- Sắp xếp file cũ (trang Admin "Sắp xếp Drive") ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Gọi Drive, tự thử lại khi bị giới hạn tốc độ hoặc Google lỗi tạm thời.
async function driveFetch(url, options = {}) {
  for (let attempt = 0; ; attempt++) {
    const accessToken = await getAccessToken();
    const res = await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${accessToken}` } });
    if (res.ok) return res;
    const text = await res.text();
    const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit/i.test(text));
    if (!retryable || attempt >= 5) {
      const error = new Error(`Drive trả lỗi ${res.status}: ${text.slice(0, 200)}`);
      error.status = res.status;
      throw error;
    }
    await sleep(1000 * 2 ** attempt + Math.random() * 500);
  }
}

// ID của mọi file (không tính thư mục) đang nằm trực tiếp trong thư mục gốc.
export async function listFilesInRootFolder(onProgress) {
  const ids = new Set();
  let pageToken = '';
  do {
    const q = `'${DRIVE_FOLDER_ID}' in parents and mimeType != '${FOLDER_MIME}' and trashed = false`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000&fields=nextPageToken,files(id)`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const data = await (await driveFetch(url)).json();
    for (const file of data.files || []) ids.add(file.id);
    pageToken = data.nextPageToken || '';
    onProgress?.(ids.size);
  } while (pageToken);
  return ids;
}

// Chuyển từng file { id, kind } từ thư mục gốc sang thư mục con của loại đó.
// Chỉ đổi thư mục chứa file: ID và link của file giữ nguyên.
export async function moveFilesToSubfolders(files, { onProgress, shouldStop } = {}) {
  const accessToken = await getAccessToken();
  const folders = {};
  for (const kind of new Set(files.map((file) => file.kind))) folders[kind] = await getFolderId(kind, accessToken);

  const result = { moved: 0, failed: [] };
  let next = 0;
  const worker = async () => {
    while (next < files.length && !shouldStop?.()) {
      const file = files[next++];
      try {
        await driveFetch(
          `https://www.googleapis.com/drive/v3/files/${file.id}?addParents=${folders[file.kind]}&removeParents=${DRIVE_FOLDER_ID}&fields=id`,
          { method: 'PATCH' },
        );
        result.moved++;
      } catch (err) {
        result.failed.push({ ...file, error: err.message });
      }
      onProgress?.(result);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}
