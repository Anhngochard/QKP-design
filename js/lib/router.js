const routes = [];

export function route(pattern, handler) {
  const paramNames = [];
  const regex = new RegExp(
    '^' + pattern.replace(/:[a-zA-Z]+/g, (m) => { paramNames.push(m.slice(1)); return '([^/]+)'; }) + '$'
  );
  routes.push({ regex, paramNames, handler });
}

export function navigate(path) {
  window.location.hash = path;
}

// Gắn vào một dòng/thẻ bấm được: bấm thường thì mở tại chỗ; giữ Command (Mac),
// Ctrl (Windows) hoặc Shift khi bấm, hoặc bấm chuột giữa, thì mở ở tab mới.
export function linkTo(el, path) {
  const open = (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) {
      e.preventDefault();
      window.getSelection()?.removeAllRanges(); // Shift+bấm hay bôi đen chữ
      // Mở sau khi cú bấm kết thúc: nếu mở ngay, trình duyệt nhìn phím đang giữ rồi
      // tự quyết (Shift thành cửa sổ riêng, Command thành tab ẩn phía sau). Mở trễ
      // một nhịp thì luôn ra một tab mới ngay cạnh tab đang dùng và chuyển sang đó.
      const url = `${window.location.pathname}${window.location.search}#${path}`;
      setTimeout(() => window.open(url, '_blank'), 0);
    } else {
      navigate(path);
    }
  };
  el.addEventListener('click', open);
  el.addEventListener('auxclick', (e) => { if (e.button === 1 && !e.target.closest('a, select, button, input')) open(e); });
  // Chặn chế độ cuộn tự động của chuột giữa trên Windows.
  el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
}

async function resolve() {
  const hash = window.location.hash.replace(/^#/, '') || '/dashboard';
  const [pathPart, queryPart] = hash.split('?');
  const query = Object.fromEntries(new URLSearchParams(queryPart || ''));

  for (const r of routes) {
    const m = pathPart.match(r.regex);
    if (m) {
      const params = {};
      r.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(m[i + 1]); });
      await r.handler(params, query);
      return;
    }
  }
  navigate('/dashboard');
}

export function startRouter() {
  window.addEventListener('hashchange', resolve);
  resolve();
}

export function refresh() {
  return resolve();
}
