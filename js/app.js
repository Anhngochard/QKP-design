import { DB } from './lib/db.js';
import { STATUS_FLOW } from './lib/seed.js';
import { route, startRouter, navigate, refresh, linkTo } from './lib/router.js';
import { renderDashboard } from './views/dashboard.js';
import { renderDesignList } from './views/designList.js';
import { renderDesignDetail } from './views/designDetail.js';
import { renderColors } from './views/colors.js';
import { renderPeople } from './views/people.js';
import { renderAccounts } from './views/accounts.js';
import { renderOrganizeDrive } from './views/organizeDrive.js';
import { renderDriveLibrary } from './views/driveLibrary.js';
import { openUploadDesignModal } from './views/uploadDesign.js';
import { renderLogin } from './views/login.js';
import { getSessionAndProfile, signOut } from './lib/auth.js';
import { setCurrentProfile, getCurrentProfile, roleLabel } from './lib/session.js';
import { escapeHtml, initials } from './lib/utils.js';
import { isApiConfigured } from './lib/apiConfig.js';

let routerStarted = false;

async function updateSidebarCounts() {
  const designs = await DB.getAll('designs');
  const counts = {};
  STATUS_FLOW.forEach((s) => { counts[s.key] = 0; });
  designs.forEach((d) => { counts[d.status] = (counts[d.status] || 0) + 1; });
  document.querySelectorAll('[data-count]').forEach((el) => {
    el.textContent = counts[el.dataset.count] || 0;
  });
}

function updateSidebarActive() {
  const hash = window.location.hash.replace(/^#/, '') || '/dashboard';
  document.querySelectorAll('.nav-item[data-route]').forEach((el) => {
    const target = el.dataset.route;
    const isDesignDetail = hash.startsWith('/design/') && target === '/designs';
    const isLibraryFolder = hash.startsWith('/drive-library/') && target === '/drive-library';
    el.classList.toggle('active', hash === target || isDesignDetail || isLibraryFolder);
  });
}

function renderUserFooter() {
  const profile = getCurrentProfile();
  const el = document.getElementById('user-footer');
  if (!profile) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <div class="avatar">${initials(profile.name || profile.email)}</div>
    <div class="who" style="flex:1">
      <div class="user-footer-name">${escapeHtml(profile.name || profile.email)}</div>
      <div class="user-footer-role">${roleLabel(profile.role)}</div>
      <button class="logout-link" id="btn-logout" type="button">Đăng xuất</button>
    </div>
  `;
  document.getElementById('btn-logout').addEventListener('click', handleLogout);
}

async function handleLogout() {
  await signOut();
  setCurrentProfile(null);
  DB.invalidate();
  document.getElementById('app-shell').style.display = 'none';
  showLogin();
}

function showLogin(lockedMessage) {
  renderLogin({ lockedMessage, onSuccess: boot });
}

function wireStaticUi() {
  document.getElementById('btn-upload-new').addEventListener('click', () => openUploadDesignModal());
  window.addEventListener('open-upload-modal', () => openUploadDesignModal());
  document.querySelectorAll('.nav-item[data-route]').forEach((el) => {
    linkTo(el, el.dataset.route);
  });
  window.addEventListener('designs-changed', updateSidebarCounts);
  window.addEventListener('hashchange', updateSidebarActive);
  // Server báo phiên hết hạn hoặc tài khoản vừa bị khoá.
  window.addEventListener('session-ended', (e) => {
    setCurrentProfile(null);
    DB.invalidate();
    showLogin(e.detail?.locked ? '🔒 Tài khoản của bạn đã bị khoá. Vui lòng liên hệ Admin.' : 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.');
  });
}

function registerRoutes() {
  route('/dashboard', async () => { await renderDashboard(); updateSidebarActive(); });
  route('/designs', async (params, query) => { await renderDesignList(query); updateSidebarActive(); });
  route('/storage', async () => { await renderDesignList({}, { isStorage: true }); updateSidebarActive(); });
  route('/design/:id', async ({ id }) => { await renderDesignDetail(id); updateSidebarActive(); });
  route('/colors', async () => { await renderColors(); updateSidebarActive(); });
  route('/sellers', async () => { await renderPeople('sellers'); updateSidebarActive(); });
  route('/designers', async () => { await renderPeople('designers'); updateSidebarActive(); });
  route('/accounts', async () => { await renderAccounts(); updateSidebarActive(); });
  route('/drive-library', async () => { await renderDriveLibrary(); updateSidebarActive(); });
  route('/drive-library/:id', async ({ id }) => { await renderDriveLibrary(id); updateSidebarActive(); });
  route('/organize-drive', async () => { await renderOrganizeDrive(); updateSidebarActive(); });
}

async function boot() {
  if (!isApiConfigured) {
    showLogin();
    return;
  }
  let session, profile;
  try {
    ({ session, profile } = await getSessionAndProfile());
  } catch (err) {
    showLogin(err.message);
    return;
  }
  if (!session || !profile) {
    showLogin();
    return;
  }
  if (!profile.is_active) {
    await signOut();
    showLogin('🔒 Tài khoản của bạn đã bị khoá. Vui lòng liên hệ Admin.');
    return;
  }

  setCurrentProfile(profile);
  document.getElementById('auth-screen').style.display = 'none';
  document.getElementById('app-shell').style.display = 'grid';
  document.getElementById('nav-accounts').style.display = profile.role === 'admin' ? '' : 'none';
  document.getElementById('nav-organize-drive').style.display = profile.role === 'admin' ? '' : 'none';
  renderUserFooter();

  await updateSidebarCounts();

  if (!routerStarted) {
    routerStarted = true;
    startRouter();
  } else {
    await refresh();
  }
}

// Trang này mở cả ngày không tải lại, nên bản cập nhật mới đẩy lên sẽ không tới
// người dùng. GitHub Pages đặt Last-Modified của index.html bằng giờ triển khai,
// nên giờ đó đổi nghĩa là có bản mới: hiện thanh báo kèm nút tải lại.
function watchForUpdates() {
  // Mốc thời gian của bản mà tab này đang chạy (GitHub Pages gắn cùng một mốc cho mọi
  // file của một lần cập nhật). Hiện ở cuối menu để nhìn là biết tab đang ở bản nào.
  const docTime = Date.parse(document.lastModified) || 0;
  const two = (n) => String(n).padStart(2, '0');
  const label = document.getElementById('app-version');
  if (label && docTime) {
    const d = new Date(docTime);
    label.textContent = `Bản ${two(d.getHours())}:${two(d.getMinutes())} ${two(d.getDate())}/${two(d.getMonth() + 1)}`;
  }
  let loadedVersion = null;
  let lastCheck = 0;
  const check = async () => {
    if (document.hidden || Date.now() - lastCheck < 60_000 || document.getElementById('update-banner')) return;
    lastCheck = Date.now();
    try {
      const res = await fetch(`index.html?v=${Date.now()}`, { method: 'HEAD', cache: 'no-store' });
      const version = res.ok && res.headers.get('last-modified');
      if (!version) return;
      if (!loadedVersion) {
        loadedVersion = version;
        // Ngay lúc mở: nếu trang được giao là bản cũ hơn bản đang có trên máy chủ thì báo luôn.
        if (!(docTime && Date.parse(version) - docTime > 2000)) return;
      } else if (version === loadedVersion) return;
      const banner = document.createElement('div');
      banner.id = 'update-banner';
      banner.innerHTML = 'App vừa có bản cập nhật. <button type="button" class="btn btn-primary">Tải lại</button>';
      banner.querySelector('button').addEventListener('click', () => window.location.reload());
      document.body.appendChild(banner);
    } catch { /* mất mạng thì lần sau kiểm tra lại */ }
  };
  check();
  setInterval(check, 5 * 60_000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('hashchange', check);
}

async function main() {
  watchForUpdates();
  wireStaticUi();
  registerRoutes();
  await boot();
}

main();
