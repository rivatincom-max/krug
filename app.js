const $ = id => document.getElementById(id);
const themeButton = document.querySelector('.theme-icon');
const themeChoices = document.querySelectorAll('[data-set-theme]');
const screens = ['login', 'setup', 'home', 'creator', 'conversation'];
const pageSize = 50;
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const shortDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short' });
const endpoint = 'https://yrmhtymygjkewrtuozye.supabase.co';
const publishableKey = 'sb_publishable_nWbKIdq50uT61n1jhRgdCA_i1IR_OFT';
let db, user, screen, active, channel, timer, creatorMode;
let people = [], chosen = new Set(), rows = [], visibleMessages = new Map(), drafts = new Map();
let listRequest = 0, messageRequest = 0, loadMore = false, sendBusy = false, opening = false;
let directory = new Map(), directoryReady = false, schemaUpdated = false;

function status(message = '') {
  $('status').textContent = message;
  $('status').hidden = !message;
}
function explain(error) {
  if (error.code === 'invalid_credentials') return 'Не удалось войти. Проверь номер или email и пароль. Вход доступен после создания аккаунта владельцем.';
  if (error.code === 'email_not_confirmed') return 'Аккаунт ещё не подтверждён. Попроси владельца подтвердить его в Supabase.';
  if (error.code === 'PGRST202') return 'Эта функция ждёт обновления базы «КРУГ».';
  if (error.code === '42501') return 'Для этого действия у аккаунта нет доступа.';
  if (error.status === 429) return 'Слишком много попыток. Попробуй чуть позже.';
  if (error instanceof TypeError || error.name === 'AuthRetryableFetchError') return 'Не удалось подключиться. Проверь интернет и попробуй снова.';
  return error.message || 'Не удалось выполнить действие.';
}
function read(result) {
  if (result.error) throw result.error;
  return result.data;
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function action(id, handler) {
  const button = $(id);
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    status();
    try { await handler(); } catch (error) { status(explain(error)); }
    finally { button.disabled = false; }
  };
}
function submit(id, handler) {
  const form = $(id);
  const button = form.querySelector('button[type="submit"], #saveChat');
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    status();
    try { await handler(); } catch (error) { status(explain(error)); }
    finally { button.disabled = false; }
  };
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#191919' : '#ededed';
  const label = theme === 'light' ? 'Включить тёмное стекло' : 'Включить светлое стекло';
  themeButton.setAttribute('aria-label', label);
  themeButton.title = label;
  themeChoices.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.setTheme === theme)));
  try { localStorage.setItem('krug-theme', theme); } catch {}
}
let theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
try { theme = localStorage.getItem('krug-theme') || theme; } catch {}
setTheme(theme);
themeButton.onclick = () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
themeChoices.forEach(button => { button.onclick = () => setTheme(button.dataset.setTheme); });

function show(next, title, subtitle = '') {
  screen = next;
  for (const id of screens) $(id).hidden = id !== next;
  $('heading').textContent = title;
  $('subtitle').textContent = subtitle;
  $('subtitle').hidden = !subtitle;
  const inner = next === 'conversation' || next === 'creator';
  $('brand').hidden = inner;
  $('back').hidden = !inner;
  $('back').setAttribute('aria-label', next === 'creator' ? 'Назад' : 'К списку чатов');
  $('menu').hidden = next !== 'conversation' || !schemaUpdated || active?.created_by !== user?.id;
}
function normalizeLogin(raw) {
  const value = raw.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return { email: value.toLowerCase() };
  if (!/^\+?[\d\s().-]+$/.test(value)) throw Error('Введи номер телефона или email.');
  let digits = value.replace(/\D/g, '');
  if (!value.startsWith('+') && digits.length === 10) digits = '7' + digits;
  if (!value.startsWith('+') && /^8\d{10}$/.test(digits)) digits = '7' + digits.slice(1);
  if ((!value.startsWith('+') && !/^7\d{10}$/.test(digits)) || !/^[1-9]\d{7,14}$/.test(digits)) {
    throw Error('Введи номер с кодом страны, например +7 999 123-45-67.');
  }
  return { email: digits + '@krug.example', phone: '+' + digits };
}
async function signIn(raw, password) {
  const identity = normalizeLogin(raw);
  const legacy = await db.auth.signInWithPassword({ email: identity.email, password });
  if (!identity.phone || legacy.error?.code !== 'invalid_credentials') return read(legacy);
  const phone = await db.auth.signInWithPassword({ phone: identity.phone, password });
  if (phone.error?.code === 'phone_provider_disabled') return read(legacy);
  return read(phone);
}
submit('auth', async () => {
  await signIn($('loginId').value, $('password').value);
  $('password').value = '';
  await start();
});
submit('profileForm', async () => {
  const username = $('username').value.trim();
  if (!username) throw Error('Введи имя.');
  const result = await db.from('profiles').insert({ id: user.id, username });
  if (result.error?.code !== '23505') read(result);
  await start();
});
action('logout', async () => {
  read(await db.auth.signOut());
  clearSession();
  show('login', 'КРУГ');
});
function clearSession() {
  leaveChat();
  user = null;
  directory = new Map();
  directoryReady = false;
  schemaUpdated = false;
  drafts.clear();
  people = [];
  chosen.clear();
  rows = [];
  $('chats').replaceChildren();
}
async function start() {
  const session = read(await db.auth.getSession()).session;
  if (!session) {
    clearSession();
    show('login', 'КРУГ');
    return;
  }
  user = session.user;
  const profile = read(await db.from('profiles').select('id').eq('id', user.id).maybeSingle());
  if (!profile) {
    show('setup', 'Профиль');
    return;
  }
  show('home', 'Чаты');
  await refreshChats();
}
function renderChats() {
  const nodes = rows.map(chat => {
    const row = element('button', '', 'chat-row glass');
    row.type = 'button';
    const avatar = element('span', Array.from(chat.name)[0]?.toUpperCase() || 'К', 'chat-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const copy = element('span', '', 'chat-copy');
    copy.append(element('strong', chat.name), element('span', chat.last_content || 'Пока нет сообщений', 'chat-preview'));
    row.append(avatar, copy);
    if (chat.last_at) {
      const date = new Date(chat.last_at);
      const stamp = date.toDateString() === new Date().toDateString() ? time.format(date) : shortDate.format(date);
      row.append(element('time', stamp, 'chat-time'));
    }
    row.onclick = async () => {
      if (opening || screen !== 'home') return;
      opening = true;
      status();
      try { await openChat(chat); } catch (error) { status(explain(error)); }
      finally { opening = false; }
    };
    const item = element('li');
    item.append(row);
    return item;
  });
  $('chats').replaceChildren(...nodes);
  $('emptyChats').hidden = rows.length > 0;
}
async function refreshChats() {
  const request = ++listRequest;
  const owner = user.id;
  const result = await db.rpc('krug_chat_list');
  const hasUpgrade = result.error?.code !== 'PGRST202';
  const chats = hasUpgrade
    ? read(result)
    : read(await db.from('chats').select('id,name,created_by,created_at').order('created_at', { ascending: false }));
  if (request !== listRequest || user?.id !== owner || screen !== 'home') return;
  schemaUpdated = hasUpgrade;
  rows = chats;
  renderChats();
}
async function loadPeople() {
  people = read(await db.from('profiles').select('id,username').neq('id', user.id).order('username'));
  renderPeople();
}
function renderPeople() {
  const search = $('search').value.trim().toLowerCase();
  const matches = people.filter(person => person.username.toLowerCase().includes(search));
  $('people').replaceChildren(...matches.map(person => {
    const label = element('label');
    const box = element('input');
    box.type = 'checkbox';
    box.checked = chosen.has(person.id);
    box.onchange = () => box.checked ? chosen.add(person.id) : chosen.delete(person.id);
    label.append(box, document.createTextNode(person.username));
    return label;
  }));
  if (!matches.length) $('people').append(element('p', search ? 'Никого не нашли.' : 'Здесь появятся близкие после первого входа в «КРУГ».'));
}
function openCreator(mode) {
  creatorMode = mode;
  chosen.clear();
  people = [];
  $('createForm').reset();
  $('chatNameField').hidden = mode === 'add';
  $('chatName').required = mode === 'new';
  $('saveChat').textContent = mode === 'add' ? 'Добавить' : 'Создать чат';
  show('creator', mode === 'add' ? 'Добавить участников' : 'Новый чат');
  renderPeople();
}
action('newChat', async () => { openCreator('new'); await loadPeople(); });
action('menu', async () => { openCreator('add'); await loadPeople(); });
$('search').oninput = renderPeople;
submit('createForm', async () => {
  const member_ids = [...chosen];
  if (!member_ids.length) throw Error('Выбери хотя бы одного участника.');
  if (creatorMode === 'add') {
    read(await db.rpc('krug_add_members', { target_chat: active.id, member_ids }));
    show('conversation', active.name);
    status('Участники добавлены.');
    return;
  }
  const chat_name = $('chatName').value.trim();
  if (!chat_name) throw Error('Введи название чата.');
  read(await db.rpc(schemaUpdated ? 'krug_create_chat' : 'create_chat', { chat_name, member_ids }));
  show('home', 'Чаты');
  await refreshChats();
});
action('back', async () => {
  if (screen === 'creator' && creatorMode === 'add') {
    show('conversation', active.name);
    return;
  }
  leaveChat();
  show('home', 'Чаты');
  await refreshChats();
});
function leaveChat() {
  if (active && user) drafts.set(active.id, $('content').value);
  active = null;
  messageRequest++;
  clearInterval(timer);
  if (channel) {
    void db.removeChannel(channel);
    channel = null;
  }
  visibleMessages = new Map();
  $('history').replaceChildren();
  $('content').value = '';
  $('older').hidden = true;
  updateComposer();
}
async function loadDirectory() {
  const owner = user.id;
  const profiles = read(await db.from('profiles').select('id,username'));
  if (user?.id !== owner) return;
  directory = new Map(profiles.map(person => [person.id, person.username]));
  directoryReady = true;
}
async function openChat(chat) {
  leaveChat();
  active = chat;
  $('content').value = drafts.get(chat.id) || '';
  updateComposer();
  show('conversation', chat.name);
  $('messages').setAttribute('aria-busy', 'true');
  try {
    if (!directoryReady) await loadDirectory();
    if (active !== chat) return;
    channel = db.channel('krug-' + chat.id).on('postgres_changes', {
      event: 'INSERT', schema: 'public', table: 'messages', filter: 'chat_id=eq.' + chat.id
    }, () => void backgroundSync(chat)).subscribe(state => {
      if (state === 'SUBSCRIBED') void backgroundSync(chat);
    });
    timer = setInterval(() => { if (!document.hidden) void backgroundSync(chat); }, 8000);
    await syncMessages(chat);
  } finally {
    if (active === chat) $('messages').removeAttribute('aria-busy');
  }
}
function queryMessages(chat) {
  return db.from('messages').select('id,sender_id,content,created_at').eq('chat_id', chat.id)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(pageSize);
}
function sortedMessages() {
  return [...visibleMessages.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) ||
    String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
}
function paintMessages(anchor = 'auto') {
  const log = $('messages');
  const previousHeight = log.scrollHeight;
  const previousTop = log.scrollTop;
  const nearBottom = previousHeight - previousTop - log.clientHeight < 72;
  const nodes = sortedMessages().map(message => {
    const mine = message.sender_id === user.id;
    const row = element('div', '', 'message' + (mine ? ' mine' : ''));
    const bubble = element('div', '', 'bubble' + (mine ? '' : ' glass'));
    if (!mine) bubble.append(element('span', directory.get(message.sender_id) || 'Участник', 'name'));
    bubble.append(element('p', message.content), element('time', time.format(new Date(message.created_at))));
    row.append(bubble);
    return row;
  });
  $('history').replaceChildren(...nodes);
  if (!nodes.length) $('history').append(element('p', 'Напиши первое сообщение.', 'sample'));
  if (anchor === 'older') log.scrollTop = previousTop + log.scrollHeight - previousHeight;
  else if (anchor === 'bottom' || nearBottom) log.scrollTop = log.scrollHeight;
}
async function syncMessages(chat, anchor) {
  const request = ++messageRequest;
  const batch = read(await queryMessages(chat));
  if (request !== messageRequest || active !== chat) return;
  const first = !visibleMessages.size;
  if (!first && batch.every(message => visibleMessages.has(message.id))) {
    if (anchor === 'bottom') $('messages').scrollTop = $('messages').scrollHeight;
    return;
  }
  for (const message of batch) visibleMessages.set(message.id, message);
  if (first) $('older').hidden = batch.length < pageSize;
  paintMessages(first ? 'bottom' : anchor);
}
async function backgroundSync(chat) {
  if (active !== chat || screen !== 'conversation') return;
  try { await syncMessages(chat); } catch { /* The next timer tick retries. */ }
}
action('older', async () => {
  if (loadMore || !active) return;
  const chat = active;
  const first = sortedMessages()[0];
  if (!first) return;
  loadMore = true;
  try {
    const batch = read(await queryMessages(chat).or(
      'created_at.lt.' + first.created_at + ',and(created_at.eq.' + first.created_at + ',id.lt.' + first.id + ')'
    ));
    if (active !== chat) return;
    for (const message of batch) visibleMessages.set(message.id, message);
    $('older').hidden = batch.length < pageSize;
    paintMessages('older');
  } finally { loadMore = false; }
});
function updateComposer() {
  const input = $('content');
  $('send').querySelector('button').disabled = sendBusy || !input.value.trim();
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 112) + 'px';
}
$('content').oninput = updateComposer;
$('content').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(pointer: fine)').matches) {
    event.preventDefault();
    $('send').requestSubmit();
  }
};
$('send').onsubmit = async event => {
  event.preventDefault();
  const chat = active;
  const input = $('content');
  const content = input.value.trim();
  if (!chat || !content || sendBusy) return;
  sendBusy = true;
  updateComposer();
  status();
  try {
    const saved = await db.from('messages').insert({ chat_id: chat.id, sender_id: user.id, content });
    read(saved);
    if (active !== chat) {
      if (drafts.get(chat.id)?.trim() === content) drafts.delete(chat.id);
      return;
    }
    if (input.value.trim() === content) input.value = '';
    try { await syncMessages(chat, 'bottom'); }
    catch { status('Сообщение отправлено. История обновится при восстановлении связи.'); }
  } catch (error) {
    if (active === chat) status(explain(error));
  } finally {
    sendBusy = false;
    updateComposer();
  }
};
let refreshing = false;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (screen === 'conversation' && active) void backgroundSync(active);
  if (screen === 'home') void refreshListQuietly();
});
async function refreshListQuietly() {
  if (document.hidden || screen !== 'home' || !user || refreshing) return;
  refreshing = true;
  try { await refreshChats(); } catch { /* Manual actions show errors. */ }
  finally { refreshing = false; }
}
setInterval(refreshListQuietly, 10000);

async function init() {
  $('auth').querySelector('button').disabled = true;
  try {
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    db = createClient(endpoint, publishableKey);
    db.auth.onAuthStateChange(event => {
      if (event === 'SIGNED_OUT' && user) {
        clearSession();
        show('login', 'КРУГ');
      }
    });
    await start();
  } catch (error) {
    status(explain(error));
  } finally {
    $('auth').querySelector('button').disabled = !db;
  }
}
void init();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
