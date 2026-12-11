import { getCurrentProfile } from '../lib/session.js';
import { DB } from '../lib/db.js';
import { listFilesInRootFolder, moveFilesToSubfolders } from '../lib/googleDrive.js';

// ID file trên Drive nằm ở "path"; bản ghi cũ hơn thì lấy từ link xem file.
function driveId(file) {
  if (!file || file.provider !== 'drive') return null;
  if (file.path) return file.path;
  return /\/d\/([\w-]+)/.exec(file.viewUrl || '')?.[1] || null;
}

// Gom mọi file Drive mà các design đang dùng thành Map id -> 'mockup' | 'design'.
// File vừa là mockup vừa là file thiết kế (hiếm) thì tính là file thiết kế.
export function classifyDriveFiles(designs) {
  const kinds = new Map();
  const add = (file, kind) => {
    const id = driveId(file);
    if (id && (kind === 'design' || !kinds.has(id))) kinds.set(id, kind);
  };
  for (const d of designs) {
    [d.mockupFront, d.mockupBack, ...(d.mockupExtra || [])].forEach((file) => add(file, 'mockup'));
    [d.designFileFront, d.designFileBack, ...(d.designFilesExtra || [])].forEach((file) => add(file, 'design'));
  }
  return kinds;
}

export async function renderOrganizeDrive() {
  const root = document.getElementById('view-root');
  if (getCurrentProfile()?.role !== 'admin') {
    root.innerHTML = `<div class="empty-state"><div class="icon">🚫</div>Chỉ Admin mới xem được trang này.</div>`;
    return;
  }

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h2>Sắp xếp Drive</h2>
        <div class="breadcrumb">Chuyển file cũ ở thư mục gốc vào hai thư mục "Mockup" và "Design Files"</div>
      </div>
    </div>
    <div class="card" style="padding:20px;max-width:640px">
      <p style="margin-top:0">Chỉ đổi thư mục chứa file. Link và ảnh trong app giữ nguyên. File không gắn với design nào được để yên ở thư mục gốc.</p>
      <p class="muted">Giữ tab này mở trong lúc chạy. Dừng giữa chừng thì lần sau bấm lại, app chỉ chuyển phần còn lại.</p>
      <div style="display:flex;gap:8px">
        <button class="btn btn-primary" id="organize-start">Quét và chuyển file</button>
        <button class="btn" id="organize-stop" style="display:none">Dừng</button>
      </div>
      <div id="organize-status" style="margin-top:16px;white-space:pre-line"></div>
    </div>
  `;

  const startBtn = root.querySelector('#organize-start');
  const stopBtn = root.querySelector('#organize-stop');
  const status = root.querySelector('#organize-status');
  const say = (text) => { status.textContent = text; };
  let stopped = false;
  stopBtn.addEventListener('click', () => { stopped = true; stopBtn.disabled = true; });

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    stopped = false;
    try {
      say('Đang đọc danh sách design…');
      const kinds = classifyDriveFiles(await DB.getAll('designs'));
      const inRoot = await listFilesInRootFolder((n) => say(`Đang quét thư mục gốc trên Drive… ${n} file`));
      const files = [...kinds].filter(([id]) => inRoot.has(id)).map(([id, kind]) => ({ id, kind }));
      const mockups = files.filter((file) => file.kind === 'mockup').length;
      const summary = `Thư mục gốc có ${inRoot.size} file.\n`
        + `Cần chuyển: ${mockups} mockup, ${files.length - mockups} file thiết kế.\n`
        + `Để yên: ${inRoot.size - files.length} file không gắn với design nào.`;
      say(summary);
      if (!files.length) return;
      if (!confirm(`Chuyển ${files.length} file vào hai thư mục con?`)) return;

      stopBtn.style.display = '';
      stopBtn.disabled = false;
      const result = await moveFilesToSubfolders(files, {
        shouldStop: () => stopped,
        onProgress: (r) => say(`${summary}\n\nĐã chuyển ${r.moved}/${files.length}` + (r.failed.length ? `, lỗi ${r.failed.length}` : '')),
      });
      const done = result.moved + result.failed.length;
      say(`${summary}\n\n${stopped && done < files.length ? 'Đã dừng' : 'Xong'}: chuyển được ${result.moved}/${files.length} file.`
        + (result.failed.length
          ? `\nLỗi ${result.failed.length} file, ví dụ: ${result.failed[0].error}\nBấm lại nút để thử lại phần lỗi.`
          : ''));
    } catch (err) {
      say(`Lỗi: ${err.message}`);
    } finally {
      startBtn.disabled = false;
      stopBtn.style.display = 'none';
    }
  });
}
