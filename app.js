import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// ── Supabase config ──────────────────────────────────
// SUPABASE.md 의 5번 단계에서 복사한 두 값. anon key 는 RLS 로 보호되므로 공개돼도 안전.
const SUPABASE_URL  = 'https://cifhcndtytfgsnawdxnv.supabase.co';
const SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNpZmhjbmR0eXRmZ3NuYXdkeG52Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzkyNDI1NjUsImV4cCI6MjA5NDgxODU2NX0.Er13-G26Wx24K25hrGpL_SnKQzVkaXFYcecjoaLwP4A';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON, {
  auth: { persistSession: true, autoRefreshToken: true },
});

// ── DOM refs ─────────────────────────────────────────
const fab           = document.getElementById('fab');
const dialogOverlay = document.getElementById('dialog-overlay');
const input         = document.getElementById('todo-input');
const cancelBtn     = document.getElementById('cancel-btn');
const addBtn        = document.getElementById('add-btn');
const chipBtns      = document.querySelectorAll('#priority-chips .chip');
const list          = document.getElementById('todo-list');

// Account UI
const userLabel        = document.getElementById('user-label');
const accountBtn       = document.getElementById('account-btn');
const accountOverlay   = document.getElementById('account-overlay');
const accountForm      = document.getElementById('account-form');
const confirmPending   = document.getElementById('confirm-pending');
const confirmPendingBody = document.getElementById('confirm-pending-body');
const accountTabs      = document.querySelectorAll('#account-tabs .tab');
const accountEmail     = document.getElementById('account-email');
const accountPassword  = document.getElementById('account-password');
const accountError     = document.getElementById('account-error');
const accountSubmitBtn = document.getElementById('account-submit-btn');
const accountCancelBtn = document.getElementById('account-cancel-btn');
const oauthGoogleBtn   = document.getElementById('oauth-google');
const oauthGithubBtn   = document.getElementById('oauth-github');

// ── Constants ────────────────────────────────────────
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };
const PRIORITY_LABEL = { high: '높음', medium: '중간', low: '낮음' };
const MIGRATION_FLAG = 'todos:migrated';
const PENDING_OAUTH_KEY = 'todos:pending_oauth_migration';

// ── State ────────────────────────────────────────────
let todos = [];
let userId = null;
let userEmail = null;
let dragId = null;
let selectedPriority = 'medium';
let accountMode = 'login';    // 'login' | 'signup' — 디폴트는 로그인
let accountBusy = false;

// ── Boot ─────────────────────────────────────────────
(async function boot() {
  if (!SUPABASE_URL || !SUPABASE_ANON) {
    showFatal('Supabase 키가 비어 있습니다. SUPABASE.md 의 5~6번 단계를 따라 app.js 상단에 URL/anon key 를 입력하세요.');
    return;
  }

  try {
    const session = await ensureSomeSession();
    userId    = session.user.id;
    userEmail = session.user.email ?? null;
    updateUserUI(session.user);

    await migrateLocalStorageIfAny();
    await migratePendingOauthTodosIfAny();
    todos = await loadTodos();
    render();

    // 이후 세션 변화(로그인/로그아웃/메일확인 복귀)는 한 곳에서 흡수.
    supabase.auth.onAuthStateChange((event, newSession) => {
      const user = newSession?.user ?? null;
      userId    = user?.id ?? null;
      userEmail = user?.email ?? null;
      updateUserUI(user);
    });
  } catch (err) {
    console.error(err);
    showFatal(`초기화 실패: ${err.message ?? err}`);
  }
})();

async function ensureSomeSession() {
  const { data: { session } } = await supabase.auth.getSession();
  if (session?.user?.id) return session;

  const { data, error } = await supabase.auth.signInAnonymously();
  if (error) throw error;
  return data.session ?? { user: data.user };
}

async function ensureAnonSession() {
  // 호환용 — 익명 user_id 만 빠르게 필요할 때.
  const session = await ensureSomeSession();
  return session.user.id;
}

async function migrateLocalStorageIfAny() {
  if (localStorage.getItem(MIGRATION_FLAG)) return;

  let legacy = [];
  try { legacy = JSON.parse(localStorage.getItem('todos')) || []; } catch {}
  if (!Array.isArray(legacy) || legacy.length === 0) {
    localStorage.setItem(MIGRATION_FLAG, '1');
    return;
  }

  const { count, error: countErr } = await supabase
    .from('todos')
    .select('*', { count: 'exact', head: true });
  if (countErr) throw countErr;

  if ((count ?? 0) === 0) {
    const rows = legacy.map((t, i) => ({
      user_id:  userId,
      text:     t.text ?? '',
      done:     !!t.done,
      priority: ['high', 'medium', 'low'].includes(t.priority) ? t.priority : 'medium',
      position: i,
    })).filter(r => r.text);

    if (rows.length > 0) {
      const { error } = await supabase.from('todos').insert(rows);
      if (error) throw error;
    }
  }

  localStorage.removeItem('todos');
  localStorage.setItem(MIGRATION_FLAG, '1');
}

// ── Supabase CRUD ────────────────────────────────────

async function loadTodos() {
  const { data, error } = await supabase
    .from('todos')
    .select('*')
    .order('position', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

async function addTodo(text, priority = 'medium') {
  const insertAt = todos.findIndex(
    t => PRIORITY_ORDER[t.priority ?? 'medium'] > PRIORITY_ORDER[priority]
  );
  const targetIndex = insertAt === -1 ? todos.length : insertAt;

  const { data, error } = await supabase
    .from('todos')
    .insert({ user_id: userId, text, priority, position: targetIndex })
    .select()
    .single();
  if (error) { console.error(error); return; }

  todos.splice(targetIndex, 0, data);
  await renumberPositions();
  render();
}

async function toggleTodo(id) {
  const todo = todos.find(t => t.id === id);
  if (!todo) return;
  const next = !todo.done;
  todo.done = next;
  render();
  const { error } = await supabase.from('todos').update({ done: next }).eq('id', id);
  if (error) { console.error(error); todo.done = !next; render(); }
}

async function deleteTodo(id) {
  const prev = todos;
  todos = todos.filter(t => t.id !== id);
  render();
  const { error } = await supabase.from('todos').delete().eq('id', id);
  if (error) { console.error(error); todos = prev; render(); }
}

async function changePriority(id, priority) {
  const index = todos.findIndex(t => t.id === id);
  if (index === -1) return;

  const [todo] = todos.splice(index, 1);
  todo.priority = priority;

  const insertAt = todos.findIndex(
    t => PRIORITY_ORDER[t.priority ?? 'medium'] > PRIORITY_ORDER[priority]
  );
  if (insertAt === -1) todos.push(todo);
  else todos.splice(insertAt, 0, todo);

  render();
  await renumberPositions();
}

async function renumberPositions() {
  const rows = todos.map((t, i) => ({ ...t, position: i }));
  todos = rows;
  const { error } = await supabase.from('todos').upsert(rows);
  if (error) console.error(error);
}

// ── Account: UI helpers ──────────────────────────────

function updateUserUI(user) {
  const isReal = !!(user && user.email);
  if (isReal) {
    userLabel.textContent = user.email;
    accountBtn.textContent = '로그아웃';
  } else {
    userLabel.textContent = '익명';
    accountBtn.textContent = '계정 만들기 / 로그인';
  }
}

function openAccountDialog(mode = 'login') {
  setAccountMode(mode);
  accountEmail.value = '';
  accountPassword.value = '';
  hideAccountError();
  accountForm.classList.remove('hidden');
  confirmPending.classList.add('hidden');
  accountSubmitBtn.disabled = false;
  accountOverlay.classList.remove('hidden');
  setTimeout(() => accountEmail.focus(), 50);
}

function closeAccountDialog() {
  accountOverlay.classList.add('hidden');
}

function setAccountMode(mode) {
  accountMode = mode;
  accountTabs.forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  accountSubmitBtn.textContent = mode === 'signup' ? '계정 만들기' : '로그인';
  hideAccountError();
}

function showAccountError(message) {
  accountError.textContent = message;
  accountError.classList.remove('hidden');
}

function hideAccountError() {
  accountError.textContent = '';
  accountError.classList.add('hidden');
}

// ── Account: events ──────────────────────────────────

accountBtn.addEventListener('click', async () => {
  if (userEmail) {
    // 이미 로그인 상태 → 로그아웃
    await signOut();
  } else {
    openAccountDialog('login');
  }
});

accountCancelBtn.addEventListener('click', closeAccountDialog);

accountOverlay.addEventListener('click', e => {
  if (e.target === accountOverlay) closeAccountDialog();
});

accountTabs.forEach(tab => {
  tab.addEventListener('click', () => setAccountMode(tab.dataset.mode));
});

accountPassword.addEventListener('keydown', e => {
  if (e.key === 'Enter') submitAccount();
});
accountEmail.addEventListener('keydown', e => {
  if (e.key === 'Enter') submitAccount();
});

accountSubmitBtn.addEventListener('click', submitAccount);

oauthGoogleBtn.addEventListener('click', () => startOauth('google'));
oauthGithubBtn.addEventListener('click', () => startOauth('github'));

async function startOauth(provider) {
  if (accountBusy) return;
  accountBusy = true;
  oauthGoogleBtn.disabled = true;
  oauthGithubBtn.disabled = true;
  hideAccountError();
  try {
    await signInWithProvider(provider);
    // 성공이면 외부 redirect — 아래 코드는 실행 안 됨.
  } catch (err) {
    showAccountError(prettyAuthError(err));
    accountBusy = false;
    oauthGoogleBtn.disabled = false;
    oauthGithubBtn.disabled = false;
  }
}

async function submitAccount() {
  if (accountBusy) return;
  const email = accountEmail.value.trim();
  const password = accountPassword.value;

  if (!email || !password) {
    showAccountError('이메일과 비밀번호를 모두 입력해주세요.');
    return;
  }
  if (password.length < 6) {
    showAccountError('비밀번호는 6자 이상이어야 합니다.');
    return;
  }

  accountBusy = true;
  accountSubmitBtn.disabled = true;
  hideAccountError();

  const restoreLabel = accountMode === 'signup' ? '계정 만들기' : '로그인';
  accountSubmitBtn.textContent = accountMode === 'signup' ? '발송 중...' : '로그인 중...';

  try {
    if (accountMode === 'signup') {
      await signUp(email, password);
    } else {
      await signIn(email, password);
    }
  } catch (err) {
    showAccountError(prettyAuthError(err));
  } finally {
    accountBusy = false;
    accountSubmitBtn.disabled = false;
    accountSubmitBtn.textContent = restoreLabel;
  }
}

// ── Account: actions ─────────────────────────────────

async function signUp(email, password) {
  // 현재 익명 user_id 를 그대로 유지하면서 email/password 를 부착.
  // Confirm Email 이 ON 이면 확인 메일이 발송되고, 링크 클릭 후 영구화.
  const { error } = await supabase.auth.updateUser({ email, password }, {
    emailRedirectTo: window.location.origin + window.location.pathname,
  });
  if (error) throw error;

  // 폼 자리를 확인 안내로 교체. (Supabase 응답 = 메일 발송 요청 완료. 실제 도착은 SMTP 큐를 거치므로 약간의 지연 가능)
  confirmPendingBody.textContent =
    `${email} 으로 확인 메일 발송이 요청되었습니다. 잠시 후 받은편지함을 확인해 ` +
    `링크를 클릭하면 계정 등록이 완료됩니다. 메일이 안 보이면 스팸함도 확인해주세요. ` +
    `메일 확인 전까지도 현재 익명 세션으로 todo 는 계속 쓸 수 있어요.`;
  accountForm.classList.add('hidden');
  confirmPending.classList.remove('hidden');
}

async function signIn(email, password) {
  // 익명 todo 스냅샷 — 세션이 바뀌면 RLS 가 막아서 이전 user_id 의 row 들은 접근 불가.
  const snapshot = userEmail ? [] : [...todos];

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;

  const newUserId = data.user.id;
  userId    = newUserId;
  userEmail = data.user.email ?? email;

  // 스냅샷이 있으면 새 user_id 로 재삽입 (이관). orphan 익명 row 들은 DB 에 남지만 RLS 차단.
  if (snapshot.length > 0) {
    const rows = snapshot.map((t, i) => ({
      user_id:  newUserId,
      text:     t.text,
      done:     t.done,
      priority: t.priority,
      position: i,
    }));
    const { error: insertErr } = await supabase.from('todos').insert(rows);
    if (insertErr) console.error('익명 todo 이관 실패:', insertErr);
  }

  closeAccountDialog();
  todos = await loadTodos();
  render();
}

async function signOut() {
  await supabase.auth.signOut();
  userEmail = null;

  // 새 익명 세션 시작.
  userId = await ensureAnonSession();
  todos = await loadTodos();
  render();
  // onAuthStateChange 가 updateUserUI 를 호출하지만, 즉시 반응 위해 한번 더.
  updateUserUI(null);
}

async function signInWithProvider(provider) {
  // OAuth 는 외부 페이지로 redirect — 메모리의 todos 가 휘발되므로
  // 익명 상태에 todo 가 있다면 localStorage 에 스냅샷 저장.
  if (!userEmail && todos.length > 0) {
    try {
      localStorage.setItem(PENDING_OAUTH_KEY, JSON.stringify(todos));
    } catch (e) {
      console.warn('익명 todo 스냅샷 저장 실패:', e);
    }
  }

  const redirectTo = window.location.origin + window.location.pathname;
  const { error } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo },
  });
  if (error) {
    localStorage.removeItem(PENDING_OAUTH_KEY);
    throw error;
  }
  // 정상이면 여기 도달 전에 외부 페이지로 redirect.
}

async function migratePendingOauthTodosIfAny() {
  const raw = localStorage.getItem(PENDING_OAUTH_KEY);
  if (!raw) return;

  // 아직 익명 상태면 (콜백이 안 왔거나 사용자가 취소) 보존했다가 다음 기회에 적용.
  // 단, 동일 익명 user_id 에 이미 있는 데이터를 또 넣지 않도록 비익명 상태에서만 실행.
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user?.email) return;

  try {
    const snapshot = JSON.parse(raw);
    if (Array.isArray(snapshot) && snapshot.length > 0) {
      const rows = snapshot.map((t, i) => ({
        user_id:  session.user.id,
        text:     t.text,
        done:     !!t.done,
        priority: ['high', 'medium', 'low'].includes(t.priority) ? t.priority : 'medium',
        position: i,
      })).filter(r => r.text);

      if (rows.length > 0) {
        const { error } = await supabase.from('todos').insert(rows);
        if (error) console.error('OAuth 후 익명 todo 이관 실패:', error);
      }
    }
  } catch (err) {
    console.error('PENDING_OAUTH_KEY 파싱 실패:', err);
  } finally {
    localStorage.removeItem(PENDING_OAUTH_KEY);
  }
}

function prettyAuthError(err) {
  const msg = String(err?.message ?? err);
  if (/already.*registered|already exists/i.test(msg))   return '이미 등록된 이메일입니다. 로그인 탭에서 로그인 해주세요.';
  if (/Invalid login credentials/i.test(msg))             return '이메일 또는 비밀번호가 올바르지 않습니다.';
  if (/Email not confirmed/i.test(msg))                   return '아직 이메일이 확인되지 않았습니다. 받은 메일의 링크를 먼저 클릭해 주세요.';
  if (/rate limit/i.test(msg))                            return '메일 발송 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.';
  if (/Password should be at least/i.test(msg))           return '비밀번호는 6자 이상이어야 합니다.';
  return msg;
}

// ── Dialog ───────────────────────────────────────────

fab.addEventListener('click', openDialog);
cancelBtn.addEventListener('click', closeDialog);
dialogOverlay.addEventListener('click', e => {
  if (e.target === dialogOverlay) closeDialog();
});

function openDialog() {
  input.value = '';
  setSelectedPriority('medium');
  dialogOverlay.classList.remove('hidden');
  setTimeout(() => input.focus(), 50);
}

function closeDialog() {
  dialogOverlay.classList.add('hidden');
}

// ── Priority chip selection ──────────────────────────

chipBtns.forEach(chip => {
  chip.addEventListener('click', () => setSelectedPriority(chip.dataset.value));
});

function setSelectedPriority(value) {
  selectedPriority = value;
  chipBtns.forEach(c => c.classList.toggle('selected', c.dataset.value === value));
}

// ── Add todo ─────────────────────────────────────────

addBtn.addEventListener('click', submitNewTodo);

input.addEventListener('keydown', e => {
  if (e.key === 'Enter')  submitNewTodo();
  if (e.key === 'Escape') closeDialog();
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!dialogOverlay.classList.contains('hidden')) closeDialog();
  if (!accountOverlay.classList.contains('hidden')) closeAccountDialog();
});

async function submitNewTodo() {
  const text = input.value.trim();
  if (!text) return;
  closeDialog();
  await addTodo(text, selectedPriority);
}

// ── Drag & drop ──────────────────────────────────────

function onDragStart(e, id, el) {
  dragId = id;
  e.dataTransfer.effectAllowed = 'move';
  // el 클로저 캡처 필수 — 콜백 시점에 e.currentTarget이 null이 되기 때문.
  setTimeout(() => el.classList.add('dragging'), 0);
}

function onDragOver(e, id) {
  if (dragId === null || dragId === id) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.todo-item').forEach(el =>
    el.classList.remove('drag-over-top', 'drag-over-bottom')
  );
  const rect = e.currentTarget.getBoundingClientRect();
  const cls = e.clientY < rect.top + rect.height / 2 ? 'drag-over-top' : 'drag-over-bottom';
  e.currentTarget.classList.add(cls);
}

function onDragLeave(e) {
  e.currentTarget.classList.remove('drag-over-top', 'drag-over-bottom');
}

async function onDrop(e, targetId) {
  e.preventDefault();
  e.currentTarget.classList.remove('drag-over-top', 'drag-over-bottom');
  if (dragId === null || dragId === targetId) return;

  const dragIndex   = todos.findIndex(t => t.id === dragId);
  const targetIndex = todos.findIndex(t => t.id === targetId);
  if (dragIndex === -1 || targetIndex === -1) return;

  const dragged = { ...todos[dragIndex] };
  dragged.priority = todos[targetIndex].priority ?? 'medium';

  todos.splice(dragIndex, 1);
  const newTargetIndex = todos.findIndex(t => t.id === targetId);
  const rect = e.currentTarget.getBoundingClientRect();
  const insertIndex = e.clientY < rect.top + rect.height / 2
    ? newTargetIndex
    : newTargetIndex + 1;

  todos.splice(insertIndex, 0, dragged);
  render();
  await renumberPositions();
}

function onDragEnd() {
  document.querySelectorAll('.todo-item').forEach(el =>
    el.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom')
  );
  dragId = null;
}

// ── Render ───────────────────────────────────────────

function render() {
  list.innerHTML = '';

  if (todos.length === 0) {
    const msg = document.createElement('p');
    msg.className = 'empty-msg';
    msg.textContent = '할 일이 없습니다. + 버튼으로 추가하세요.';
    list.appendChild(msg);
    return;
  }

  todos.forEach(todo => {
    const li = document.createElement('li');
    li.className = 'todo-item' + (todo.done ? ' done' : '');
    li.draggable = true;
    li.addEventListener('dragstart', e => onDragStart(e, todo.id, li));
    li.addEventListener('dragover',  e => onDragOver(e, todo.id));
    li.addEventListener('dragleave', onDragLeave);
    li.addEventListener('drop',      e => onDrop(e, todo.id));
    li.addEventListener('dragend',   onDragEnd);

    const handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.textContent = '⠿';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = todo.done;
    checkbox.addEventListener('change', () => toggleTodo(todo.id));

    const priority = todo.priority ?? 'medium';
    const badge = document.createElement('select');
    badge.className = `priority-badge ${priority}`;
    badge.setAttribute('aria-label', '우선순위 변경');
    ['high', 'medium', 'low'].forEach(val => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = PRIORITY_LABEL[val];
      opt.selected = val === priority;
      badge.appendChild(opt);
    });
    badge.addEventListener('change', () => {
      badge.className = `priority-badge ${badge.value}`;
      changePriority(todo.id, badge.value);
    });

    const span = document.createElement('span');
    span.className = 'todo-text';
    span.textContent = todo.text;

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'delete-btn';
    deleteBtn.setAttribute('aria-label', '삭제');
    const trashIcon = document.createElement('span');
    trashIcon.className = 'material-icons';
    trashIcon.textContent = 'delete_outline';
    deleteBtn.appendChild(trashIcon);
    deleteBtn.addEventListener('click', () => deleteTodo(todo.id));

    li.appendChild(handle);
    li.appendChild(checkbox);
    li.appendChild(badge);
    li.appendChild(span);
    li.appendChild(deleteBtn);
    list.appendChild(li);
  });
}

function showFatal(message) {
  list.innerHTML = '';
  const box = document.createElement('p');
  box.className = 'empty-msg';
  box.textContent = message;
  list.appendChild(box);
}
