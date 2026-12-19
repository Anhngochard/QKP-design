import { api } from '../lib/api.js';
import { getCurrentProfile } from '../lib/session.js';
import { linkTo } from '../lib/router.js';
import { escapeHtml, fmtBytes, fmtDate, toast } from '../lib/utils.js';
import { progressRow } from '../lib/googleDrive.js';

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// Gửi thẳng file lên phiên tải lên mà máy chủ vừa mở với Google. Dùng
// XMLHttpRequest vì fetch không báo được đã gửi bao nhiêu phần trăm.
function putWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(new Error(`Google Drive từ chối file (lỗi ${xhr.status}).`)));
    xhr.onerror = () => reject(new Error('Mất kết nối khi đang tải file lên Drive.'));
    xhr.send(file);
  });
}

async function uploadToLibrary(file, folderId) {
  if (!file.size) throw new Error('File trống.');
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('File lớn hơn 500 MB.');
  const progress = progressRow(file);
  progress.set(0);
  try {
    const { uploadUrl } = await api('/api/drive-library/upload', {
      method: 'POST',
      body: { folder: folderId || undefined, name: file.name, mimeType: file.type || undefined, size: file.size },
    });
    await putWithProgress(uploadUrl, file, (fraction) => progress.set(fraction));
  } finally {
    progress.done();
  }
}

// Trang "Thư viện Drive": duyệt thư mục "Design Files" trên Google Drive ngay trong
// app. Mỗi lần mở thư mục là đọc thẳng từ Drive nên luôn khớp với Drive.
// Máy chủ giữ quyền đọc; trình duyệt chỉ nhận danh sách (xem worker/src/index.js).

const FILE_ICONS = [
  [/photoshop|\.psd$/i, '🎨'], [/illustrator|postscript|\.ai$|\.eps$/i, '✒️'], [/pdf/i, '📕'],
  [/zip|rar|compressed/i, '🗜️'], [/video/i, '🎬'], [/svg/i, '🖼️'],
];
function fileIcon(file) {
  const key = `${file.mimeType} ${file.name}`;
  return FILE_ICONS.find(([pattern]) => pattern.test(key))?.[1] || '📄';
}

// Ảnh xem trước của Drive mặc định rất nhỏ (220px); xin bản 400px.
const biggerThumb = (url) => url.replace(/=s\d+$/, '=s400');

function fileCardHtml(file) {
  const meta = [
    file.width && file.height ? `${file.width} x ${file.height}` : '',
    file.size ? fmtBytes(file.size) : '',
    file.modifiedTime ? fmtDate(file.modifiedTime) : '',
  ].filter(Boolean).join(' · ');
  const icon = fileIcon(file);
  return `
    <a class="lib-file" href="${escapeHtml(file.viewUrl)}" target="_blank" rel="noopener noreferrer" title="Mở trên Google Drive" data-name="${escapeHtml(file.name.toLowerCase())}">
      <div class="lib-thumb">
        ${file.thumbnail
          ? `<img src="${escapeHtml(biggerThumb(file.thumbnail))}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'), { className: 'lib-icon', textContent: '${icon}' }))" />`
          : `<span class="lib-icon">${icon}</span>`}
      </div>
      <div class="lib-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
      <div class="lib-meta">${escapeHtml(meta)}</div>
    </a>`;
}

function notConnectedHtml(message) {
  const isAdmin = getCurrentProfile()?.role === 'admin';
  return `
    <div class="card" style="padding:20px;max-width:640px">
      <p style="margin-top:0"><b>${escapeHtml(message)}</b></p>
      ${isAdmin
        ? `<p>Bấm nút dưới đây rồi đăng nhập bằng tài khoản Google đang giữ thư mục "QKP Design Files", và tích ô cho phép xem và sửa file Google Drive.</p>
           <p class="muted">Quyền này chỉ nằm trên máy chủ. Người dùng app chỉ xem và tải file lên được bên trong thư mục "Design Files".</p>
           <button class="btn btn-primary" id="lib-connect" type="button">Kết nối Google Drive</button>`
        : '<p class="muted">Nhờ Admin mở trang này và bấm "Kết nối Google Drive" một lần.</p>'}
    </div>`;
}

export async function renderDriveLibrary(folderId) {
  const root = document.getElementById('view-root');
  // Nút Tải lên luôn hiện với Admin và Designer. Nếu thư viện chưa có quyền ghi thì
  // bấm vào sẽ được hướng dẫn cấp quyền, thay vì không thấy nút đâu.
  const role = getCurrentProfile()?.role;
  const mayUpload = ['admin', 'designer', 'seller'].includes(role);
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h2>Thư viện Drive</h2>
        <div class="breadcrumb" id="lib-path">Đang tải…</div>
      </div>
    </div>
    <div class="filters">
      <input type="text" id="lib-q" placeholder="Tìm theo tên trong thư mục này…" />
      <button class="btn" id="lib-refresh" type="button">Làm mới</button>
      ${mayUpload ? '<button class="btn btn-primary" id="lib-upload" type="button">⬆️ Tải lên</button>' : ''}
      ${mayUpload ? '<button class="btn" id="lib-new-folder" type="button">📁 Tạo thư mục</button>' : ''}
      <input type="file" id="lib-file-input" multiple style="display:none" />
      <span class="muted" id="lib-count"></span>
    </div>
    <div id="lib-body"><div class="empty-state">Đang tải từ Google Drive…</div></div>
  `;
  const body = root.querySelector('#lib-body');
  const pathEl = root.querySelector('#lib-path');
  const countEl = root.querySelector('#lib-count');
  const searchEl = root.querySelector('#lib-q');
  // Người dùng đã chuyển sang trang khác trong lúc chờ thì bỏ kết quả này.
  const stillHere = () => document.body.contains(body);

  const uploadBtn = root.querySelector('#lib-upload');
  const fileInput = root.querySelector('#lib-file-input');

  const folders = [];
  const files = [];
  let nextPageToken = null;
  let canUpload = false;
  let loaded = false;

  // Đưa Admin sang trang cấp quyền của Google.
  async function connect(button) {
    button.disabled = true;
    try {
      const { url } = await api('/api/drive-library/connect', {
        method: 'POST', body: { returnTo: `${window.location.origin}${window.location.pathname}` },
      });
      window.location.href = url;
    } catch (err) {
      button.disabled = false;
      toast(err.message);
    }
  }

  async function uploadFiles(list) {
    const picked = [...list];
    if (!picked.length || !canUpload) return;
    if (uploadBtn) uploadBtn.disabled = true;
    let done = 0;
    const failed = [];
    for (const file of picked) {
      try {
        await uploadToLibrary(file, folderId);
        done++;
      } catch (err) {
        failed.push(`${file.name}: ${err.message}`);
      }
    }
    if (!stillHere()) return;
    if (uploadBtn) uploadBtn.disabled = false;
    toast(failed.length ? `Đã tải lên ${done}/${picked.length} file. Lỗi: ${failed.join('; ')}` : `Đã tải lên ${done} file.`);
    if (done) load();
  }

  const fetchPage = (pageToken) => {
    const query = new URLSearchParams();
    if (folderId) query.set('folder', folderId);
    if (pageToken) query.set('pageToken', pageToken);
    return api(`/api/drive-library${query.size ? `?${query}` : ''}`);
  };

  function draw() {
    const q = searchEl.value.trim().toLowerCase();
    const shownFolders = folders.filter((f) => f.name.toLowerCase().includes(q));
    const shownFiles = files.filter((f) => f.name.toLowerCase().includes(q));
    countEl.textContent = `${shownFolders.length} thư mục · ${shownFiles.length} file${nextPageToken ? ' (còn nữa)' : ''}`;
    if (!shownFolders.length && !shownFiles.length) {
      body.innerHTML = `<div class="empty-state"><div class="icon">📂</div>${q ? 'Không có gì khớp với từ khoá.' : 'Thư mục này đang trống.'}</div>`;
    } else {
      body.innerHTML = `
        ${shownFolders.length ? `<div class="lib-folders">${shownFolders.map((f) => `
          <a class="lib-folder" data-folder="${escapeHtml(f.id)}" title="${escapeHtml(f.name)}"><span class="icon">📁</span><span class="lib-folder-name">${escapeHtml(f.name)}</span>${mayUpload ? '<button type="button" class="lib-folder-del" title="Xoá thư mục" aria-label="Xoá thư mục">🗑️</button>' : ''}</a>`).join('')}</div>` : ''}
        ${shownFiles.length ? `<div class="lib-files">${shownFiles.map(fileCardHtml).join('')}</div>` : ''}
        ${nextPageToken ? '<div style="margin-top:16px"><button class="btn" id="lib-more" type="button">Tải thêm</button></div>' : ''}
      `;
      body.querySelectorAll('[data-folder]').forEach((el) => linkTo(el, `/drive-library/${el.dataset.folder}`));
      if (mayUpload) {
        body.querySelectorAll('[data-folder]').forEach((el) => {
          const folder = folders.find((f) => f.id === el.dataset.folder);
          el.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            openFolderMenu(e.clientX, e.clientY, folder);
          });
          // Nút thùng rác trên thẻ: bấm vào thì xoá, không mở thư mục.
          el.querySelector('.lib-folder-del')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (folder) deleteFolder(folder);
          });
        });
      }
      body.querySelector('#lib-more')?.addEventListener('click', loadMore);
    }
  }

  async function loadMore(e) {
    e.target.disabled = true;
    try {
      const page = await fetchPage(nextPageToken);
      if (!stillHere()) return;
      folders.push(...page.folders);
      files.push(...page.files);
      nextPageToken = page.nextPageToken;
      draw();
    } catch (err) {
      e.target.disabled = false;
      toast(err.message);
    }
  }

  async function load() {
    try {
      const page = await fetchPage();
      if (!stillHere()) return;
      folders.splice(0, folders.length, ...page.folders);
      files.splice(0, files.length, ...page.files);
      nextPageToken = page.nextPageToken;
      canUpload = !!page.canUpload;
      loaded = true;
      root.querySelector('.filters').style.display = '';
      pathEl.innerHTML = page.breadcrumb.map((crumb, i) => (i === page.breadcrumb.length - 1
        ? `<b>${escapeHtml(crumb.name)}</b>`
        : `<a class="lib-crumb" data-crumb="${i === 0 ? '' : escapeHtml(crumb.id)}">${escapeHtml(crumb.name)}</a>`)).join(' › ');
      pathEl.querySelectorAll('[data-crumb]').forEach((el) => linkTo(el, el.dataset.crumb ? `/drive-library/${el.dataset.crumb}` : '/drive-library'));
      draw();
    } catch (err) {
      if (!stillHere()) return;
      pathEl.textContent = '';
      countEl.textContent = '';
      if (err.code === 'DRIVE_NOT_CONNECTED') {
        root.querySelector('.filters').style.display = 'none'; // chưa có gì để tìm hay làm mới
        body.innerHTML = notConnectedHtml(err.message);
        body.querySelector('#lib-connect')?.addEventListener('click', (e) => connect(e.target));
      } else {
        body.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div>${escapeHtml(err.message)}${folderId ? '<div style="margin-top:12px"><a class="lib-crumb" id="lib-home">Về thư mục gốc của thư viện</a></div>' : ''}</div>`;
        const home = body.querySelector('#lib-home');
        if (home) linkTo(home, '/drive-library');
      }
    }
  }

  uploadBtn?.addEventListener('click', () => {
    if (!loaded) return;
    if (canUpload) { fileInput.click(); return; }
    if (role !== 'admin') { toast('Thư viện chưa được cấp quyền tải lên. Nhờ Admin mở trang này và bấm "Tải lên" một lần.'); return; }
    if (confirm('Thư viện mới chỉ có quyền đọc Google Drive.\n\nBấm OK để sang trang Google cấp thêm quyền tải lên: chọn đúng tài khoản như lần trước và tích ô cho phép xem và sửa file Google Drive.')) connect(uploadBtn);
  });
  // Chuột phải vào một thư mục: menu nhỏ có mục Xoá.
  function closeFolderMenu() { document.getElementById('lib-menu')?.remove(); }
  function openFolderMenu(x, y, folder) {
    closeFolderMenu();
    if (!folder) return;
    const menu = document.createElement('div');
    menu.id = 'lib-menu';
    menu.className = 'lib-menu';
    menu.innerHTML = '<button type="button" class="danger">🗑️ Xoá thư mục</button>';
    document.body.appendChild(menu);
    menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 8)}px`;
    menu.querySelector('button').addEventListener('click', () => { closeFolderMenu(); deleteFolder(folder); });
    // Bấm ra ngoài, cuộn, hoặc nhấn Esc thì đóng menu.
    setTimeout(() => {
      const close = (e) => {
        if (e.type === 'keydown' && e.key !== 'Escape') return;
        if (e.type === 'mousedown' && menu.contains(e.target)) return;
        closeFolderMenu();
        ['mousedown', 'keydown', 'scroll', 'hashchange'].forEach((t) => window.removeEventListener(t, close, true));
      };
      ['mousedown', 'keydown', 'scroll', 'hashchange'].forEach((t) => window.addEventListener(t, close, true));
    }, 0);
  }
  async function deleteFolder(folder) {
    if (!canUpload) { uploadBtn.click(); return; } // cùng hướng dẫn cấp quyền như nút Tải lên
    if (!confirm(`Xoá thư mục "${folder.name}"?\n\nThư mục sẽ vào thùng rác của Google Drive và khôi phục được trong 30 ngày.`)) return;
    try {
      const gone = await api('/api/drive-library/folder/delete', { method: 'POST', body: { id: folder.id } });
      toast(`Đã xoá thư mục "${gone.name}".`);
      await load();
    } catch (err) {
      toast(err.message || 'Không xoá được thư mục.');
    }
  }

  // Tạo thư mục con ngay trong thư mục đang mở.
  const newFolderBtn = root.querySelector('#lib-new-folder');
  newFolderBtn?.addEventListener('click', async () => {
    if (!loaded) return;
    if (!canUpload) { uploadBtn.click(); return; } // cùng hướng dẫn cấp quyền như nút Tải lên
    const name = (prompt('Tên thư mục mới:') || '').trim();
    if (!name) return;
    newFolderBtn.disabled = true;
    try {
      const made = await api('/api/drive-library/folder', { method: 'POST', body: { folder: folderId || undefined, name } });
      toast(`Đã tạo thư mục "${made.name}".`);
      await load();
    } catch (err) {
      toast(err.message || 'Không tạo được thư mục.');
    } finally {
      newFolderBtn.disabled = false;
    }
  });
  fileInput.addEventListener('change', () => { uploadFiles(fileInput.files); fileInput.value = ''; });
  // Kéo file từ máy thả vào trang cũng tải lên thư mục đang mở.
  body.addEventListener('dragover', (e) => { if (canUpload) e.preventDefault(); });
  body.addEventListener('drop', (e) => {
    if (!canUpload || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    uploadFiles(e.dataTransfer.files);
  });
  searchEl.addEventListener('input', () => { if (folders.length || files.length) draw(); });
  root.querySelector('#lib-refresh').addEventListener('click', () => {
    body.innerHTML = '<div class="empty-state">Đang tải từ Google Drive…</div>';
    load();
  });
  await load();
}
