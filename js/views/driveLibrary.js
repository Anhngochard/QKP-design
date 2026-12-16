import { api } from '../lib/api.js';
import { getCurrentProfile } from '../lib/session.js';
import { linkTo } from '../lib/router.js';
import { escapeHtml, fmtBytes, fmtDate, toast } from '../lib/utils.js';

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
        ? `<p>Bấm nút dưới đây rồi đăng nhập bằng tài khoản Google đang giữ thư mục "QKP Design Files", và tích ô cho phép xem file Google Drive.</p>
           <p class="muted">Quyền này chỉ để đọc và chỉ nằm trên máy chủ. Người dùng app chỉ xem được những gì nằm trong thư mục "Design Files".</p>
           <button class="btn btn-primary" id="lib-connect" type="button">Kết nối Google Drive</button>`
        : '<p class="muted">Nhờ Admin mở trang này và bấm "Kết nối Google Drive" một lần.</p>'}
    </div>`;
}

export async function renderDriveLibrary(folderId) {
  const root = document.getElementById('view-root');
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

  const folders = [];
  const files = [];
  let nextPageToken = null;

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
          <a class="lib-folder" data-folder="${escapeHtml(f.id)}" title="${escapeHtml(f.name)}"><span class="icon">📁</span><span class="lib-folder-name">${escapeHtml(f.name)}</span></a>`).join('')}</div>` : ''}
        ${shownFiles.length ? `<div class="lib-files">${shownFiles.map(fileCardHtml).join('')}</div>` : ''}
        ${nextPageToken ? '<div style="margin-top:16px"><button class="btn" id="lib-more" type="button">Tải thêm</button></div>' : ''}
      `;
      body.querySelectorAll('[data-folder]').forEach((el) => linkTo(el, `/drive-library/${el.dataset.folder}`));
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
        body.querySelector('#lib-connect')?.addEventListener('click', async (e) => {
          e.target.disabled = true;
          try {
            const { url } = await api('/api/drive-library/connect', {
              method: 'POST', body: { returnTo: `${window.location.origin}${window.location.pathname}` },
            });
            window.location.href = url;
          } catch (connectErr) {
            e.target.disabled = false;
            toast(connectErr.message);
          }
        });
      } else {
        body.innerHTML = `<div class="empty-state"><div class="icon">⚠️</div>${escapeHtml(err.message)}${folderId ? '<div style="margin-top:12px"><a class="lib-crumb" id="lib-home">Về thư mục gốc của thư viện</a></div>' : ''}</div>`;
        const home = body.querySelector('#lib-home');
        if (home) linkTo(home, '/drive-library');
      }
    }
  }

  searchEl.addEventListener('input', () => { if (folders.length || files.length) draw(); });
  root.querySelector('#lib-refresh').addEventListener('click', () => {
    body.innerHTML = '<div class="empty-state">Đang tải từ Google Drive…</div>';
    load();
  });
  await load();
}
