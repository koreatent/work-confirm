import {firebaseConfig} from './firebase-config.mjs';
import {createEstimateStore, prepareImport} from './firebase-estimates.mjs';

const controls = document.querySelector('#cloud-controls');
const entry = document.querySelector('#cloud-entry');
const toolbar = document.querySelector('#cloud-toolbar');
const status = document.querySelector('#cloud-status');
const actionStatus = document.querySelector('#cloud-action-status');
const menu = document.querySelector('#cloud-menu');
const menuToggle = menu.querySelector('summary');
const loginStatus = document.querySelector('#cloud-login-status');
const pending = document.querySelector('#cloud-pending');
const uidField = document.querySelector('#cloud-uid');
const copyUID = document.querySelector('#cloud-copy-uid');
const copyStatus = document.querySelector('#cloud-copy-status');
const changeAccount = document.querySelector('#cloud-account-change');
const login = document.querySelector('#cloud-login');
const logout = document.querySelector('#cloud-logout');
const input = document.querySelector('#cloud-import');
const importButton = document.querySelector('#cloud-import-button');
const outcome = document.querySelector('#cloud-import-status');

let store;
let ready = false;
let unsubscribe;
let session = 0;
let importing = false;

function setEntryState(state, {message = '', uid = ''} = {}) {
  const connected = state === 'connected';
  controls.dataset.state = state;
  entry.hidden = connected;
  toolbar.hidden = !connected;
  if (!connected) {
    menu.open = false;
    actionStatus.textContent = '';
  }
  login.hidden = !['signed-out', 'signing-in', 'sign-in-error'].includes(state);
  login.disabled = state === 'signing-in';
  login.setAttribute('aria-busy', String(state === 'signing-in'));
  loginStatus.hidden = !message;
  loginStatus.textContent = message;
  pending.hidden = state !== 'pending';
  uidField.value = state === 'pending' ? uid : '';
  copyStatus.textContent = '';
  changeAccount.hidden = !['pending', 'access-error'].includes(state);
}

copyUID.onclick = async () => {
  const uid = uidField.value;
  if (!uid) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(uid);
    copied = true;
  } catch {
    if (controls.dataset.state !== 'pending' || uidField.value !== uid) return;
    uidField.focus();
    uidField.select();
    try { copied = document.execCommand('copy'); } catch { /* Selection remains available. */ }
  }
  if (controls.dataset.state === 'pending' && uidField.value === uid) {
    copyStatus.textContent = copied ? '사용자 ID를 복사했습니다.' : '사용자 ID를 선택했습니다. 기기의 복사 메뉴를 사용해 주세요.';
  }
};

function setReady(value) {
  ready = value;
  importButton.disabled = !ready || importing;
}

if (!firebaseConfig?.projectId) {
  setEntryState('loading', {message: 'Firebase 웹 앱 설정을 기다리고 있습니다.'});
} else {
  start().catch(() => {
    setEntryState('setup-error', {message: '로그인 서비스를 열지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.'});
  });
}

async function start() {
  const [appSdk, authSdk, fs] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js'),
    import('https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js'),
  ]);
  const app = appSdk.initializeApp(firebaseConfig);
  const auth = authSdk.getAuth(app);
  const db = fs.getFirestore(app);
  const provider = new authSdk.GoogleAuthProvider();
  provider.setCustomParameters({prompt: 'select_account'});

  login.onclick = async () => {
    const selected = session;
    setEntryState('signing-in', {message: 'Google 로그인 창에서 계정을 선택해 주세요.'});
    try {
      await authSdk.signInWithPopup(auth, provider);
    } catch (error) {
      if (selected !== session) return;
      const messages = {
        'auth/popup-closed-by-user': '로그인 창이 닫혔습니다. 다시 시도해 주세요.',
        'auth/popup-blocked': '로그인 창이 차단됐습니다. 팝업을 허용하고 다시 시도해 주세요.',
        'auth/unauthorized-domain': '이 주소는 Google 로그인에 승인되지 않았습니다. 관리자에게 문의해 주세요.',
        'auth/network-request-failed': '연결에 실패했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.',
      };
      setEntryState('sign-in-error', {message: messages[error?.code] || 'Google 로그인에 실패했습니다. 다시 시도해 주세요.'});
    }
  };
  logout.onclick = changeAccount.onclick = async () => {
    try {
      await authSdk.signOut(auth);
    } catch {
      const feedback = entry.hidden ? actionStatus : loginStatus;
      feedback.hidden = false;
      feedback.textContent = '로그아웃에 실패했습니다. 다시 시도해 주세요.';
    }
  };

  authSdk.onAuthStateChanged(auth, async user => {
    const selected = ++session;
    unsubscribe?.();
    unsubscribe = undefined;
    store = undefined;
    setReady(false);
    outcome.textContent = '';
    window.setCloudEstimateSession(null);
    if (!user) {
      setEntryState('signed-out');
      return;
    }
    setEntryState('checking', {message: '서버에서 이용 권한을 확인하고 있습니다.'});
    try {
      const grant = await fs.getDocFromServer(fs.doc(db, 'authorizedUsers', user.uid));
      if (selected !== session) return;
      if (!grant.exists()) {
        setEntryState('pending', {uid: user.uid});
        return;
      }
      const activeStore = createEstimateStore(fs, db, user.uid);
      unsubscribe = activeStore.subscribe((records, cached) => {
        if (selected !== session) return;
        if (cached && !store) return;
        if (!store) {
          store = activeStore;
          window.setCloudEstimateSession({store, uid: user.uid});
          setEntryState('connected');
        }
        setReady(!cached);
        window.setCloudEstimateRecords(records);
        status.dataset.offline = String(cached);
        status.textContent = cached ? '오프라인' : '동기화됨';
      }, () => {
        if (selected !== session) return;
        store = undefined;
        setReady(false);
        window.setCloudEstimateSession(null);
        setEntryState('access-error', {message: '견적을 읽을 수 없습니다. 권한이나 연결을 확인해 주세요.'});
      });
    } catch {
      if (selected === session) {
        setEntryState('access-error', {message: '서버에서 이용 권한을 확인할 수 없습니다. 연결 후 다시 로그인해 주세요.'});
      }
    }
  });
}

document.addEventListener('pointerdown', event => {
  if (menu.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !menu.open) return;
  menu.open = false;
  menuToggle.focus();
  event.preventDefault();
});
menu.addEventListener('click', event => {
  if (!event.target.closest('button:not(:disabled)')) return;
  menu.open = false;
  if (menuToggle.getClientRects().length) menuToggle.focus();
});

importButton.onclick = () => input.click();
input.onchange = async () => {
  const file = input.files?.[0];
  input.value = '';
  if (!file || !ready || importing) return;
  importing = true;
  setReady(ready);
  const selected = session;
  const activeStore = store;
  let created = 0;
  let existing = 0;
  let conflicts = 0;
  let total = 0;
  try {
    const records = await prepareImport(JSON.parse(await file.text()));
    total = records.length;
    const lines = records.reduce((sum, record) => sum + record.lines.length, 0);
    if (selected !== session || !window.confirm(
      '견적 ' + total + '건, 상세 품목 ' + lines + '건을 이 Firebase 계정으로 이전할까요?')) return;
    for (const record of records) {
      if (selected !== session || !ready) throw new Error('Firebase 연결이 끊겼습니다.');
      const result = await activeStore.importRecord(record);
      if (result === 'created') created++;
      else if (result === 'existing') existing++;
      else conflicts++;
    }
    if (selected === session) outcome.textContent =
      '서버 확인 · 신규 ' + created + '건, 이미 이전 ' + existing + '건, 충돌로 보류 ' + conflicts + '건';
  } catch (error) {
    if (selected === session) outcome.textContent = total
      ? '이전 중단 · 신규 ' + created + '건, 이미 이전 ' + existing + '건, 충돌 ' + conflicts +
        '건, 미처리 ' + (total - created - existing - conflicts) + '건. 연결 확인 후 같은 파일을 다시 선택해 주세요.'
      : '형식 오류 또는 관계가 깨진 백업입니다. 로컬 검사 결과를 확인해 주세요.';
  } finally {
    importing = false;
    setReady(ready);
  }
};
