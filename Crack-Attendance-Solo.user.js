// ==UserScript==
// @name         🎁 크랙 출석 도우미 (독립판)
// @namespace    crack-attendance-solo
// @version      1.0.7
// @description  한국 시간 자정 자동 출석, 탭 복귀·재접속 시 놓친 출석 확인
// @match        *://crack.wrtn.ai/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '1.0.7';
  const RUNTIME_KEY = '__CRACK_ATTENDANCE_SOLO__';
  if (window[RUNTIME_KEY]?.version === VERSION) return;
  try { window[RUNTIME_KEY]?.dispose?.(); } catch (_) {}

  const API_URL = 'https://crack-api.wrtn.ai/crack-cash/attendance';
  const DAY_MS = 86400000;
  const KST_OFFSET = 9 * 60 * 60 * 1000;
  const SETTINGS_KEY = 'crack-attendance-solo-settings-v1';
  // 모바일 유틸 4.12.11과 같은 시도 키를 사용해 기존 기록도 최대한 존중한다.
  const ATTEMPT_PREFIX = 'cmu-attend-attempt-v1:';
  const LOCK_NAME = 'cmu-attendance-v1';
  const DEFAULT_SETTINGS = { enabled: true, auto: true };

  const state = {
    owner: '', day: -1, epoch: 0, due: 0, timer: 0, armedAt: 0,
    checking: false, checkingCtx: null, busy: false, busyCtx: null, checks: 0, confirmed: false,
    failed: false, status: '', successUntil: 0, successTimer: 0,
    awayNotice: '', panelOpen: false, disposed: false,
    rolloverPending: false, successKind: '', preview: false, previewTimer: 0,
  };
  let settings = loadSettings();
  let banner = null;
  let panel = null;
  let launcher = null;
  let styleNode = null;
  // 출석 버튼은 크랙의 React 메뉴 트리 바깥(body)에 두고, 다이어리 위에 빈 공간을 확보해 고정한다.
  // React가 메뉴 자식 순서를 다시 정렬해도 버튼이 DOM 안에서 밀려나지 않는다.
  const MENU_GAP = 50;
  let menuObserver = null;
  let menuRoot = null;
  let anchorRow = null;
  let anchorMargin = null;
  let menuScanTimer = 0;
  let positionFrame = 0;
  let menuEventsBound = false;
  let menuInitialized = false;
  const listeners = [];

  function listen(target, type, fn, options) {
    target.addEventListener(type, fn, options);
    listeners.push(() => target.removeEventListener(type, fn, options));
  }

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      const enabled = saved?.enabled !== false;
      return { enabled, auto: enabled && saved?.auto !== false };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
  }

  function getCookie(name) {
    try {
      const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = document.cookie.match(new RegExp('(?:^|; )' + escaped + '=([^;]*)'));
      return match ? decodeURIComponent(match[1]) : '';
    } catch (_) { return ''; }
  }

  function hashToken(token) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
  }

  function currentOwner() {
    const token = getCookie('access_token');
    if (!token) return '';
    return getCookie('__w_id') || hashToken(token);
  }

  function kstDay(now = Date.now()) {
    return Math.floor((now + KST_OFFSET) / DAY_MS);
  }

  function kstMidnight(day) {
    return (day + 1) * DAY_MS - KST_OFFSET;
  }

  // 모바일 브라우저에서는 hasFocus()가 실제 화면 활성 상태와 다르게 false를 반환할 수 있어
  // 백그라운드 판정은 visibilityState만 사용한다.
  function isAway() { return document.hidden; }

  function isEnabled() { return settings.enabled && !state.disposed; }
  function isAutoEnabled() { return isEnabled() && settings.auto; }

  function context() {
    return { owner: state.owner, day: state.day, epoch: state.epoch };
  }

  function isCurrent(ctx) {
    return isEnabled() && ctx.epoch === state.epoch && ctx.owner === state.owner &&
      ctx.day === state.day && currentOwner() === ctx.owner && kstDay() === ctx.day;
  }

  function attemptKey(owner) {
    return ATTEMPT_PREFIX + encodeURIComponent(owner);
  }

  function wasAttempted(ctx) {
    try { return localStorage.getItem(attemptKey(ctx.owner)) === String(ctx.day); }
    catch (_) { return true; } // 기록을 확인할 수 없으면 자동 POST를 막는다.
  }

  function markAttempt(ctx) {
    try {
      localStorage.setItem(attemptKey(ctx.owner), String(ctx.day));
      return localStorage.getItem(attemptKey(ctx.owner)) === String(ctx.day);
    } catch (_) { return false; }
  }

  function makeHeaders() {
    const headers = {
      accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      platform: 'web',
      'wrtn-locale': 'ko-KR',
    };
    const token = getCookie('access_token');
    const wrtnId = getCookie('__w_id');
    const mixpanelId = getCookie('Mixpanel-Distinct-Id');
    if (token) headers.authorization = `Bearer ${token}`;
    if (wrtnId) headers['x-wrtn-id'] = wrtnId;
    if (mixpanelId) headers['mixpanel-distinct-id'] = mixpanelId;
    return headers;
  }

  async function request(method) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(API_URL, {
        method,
        cache: 'no-store',
        credentials: 'include',
        headers: makeHeaders(),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`출석 API HTTP ${response.status}`);
      if (method === 'POST' && response.status === 204) return { result: 'SUCCESS' };
      const json = await response.json();
      if (!json || typeof json !== 'object' || json.success === false ||
          (json.result !== undefined && json.result !== 'SUCCESS')) {
        throw new Error('출석 API 응답 오류');
      }
      return json;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async function readStatus() {
    const json = await request('GET');
    const status = json?.data?.attendanceStatus;
    if (status !== 'ATTENDED' && status !== 'NOT_ATTENDED') throw new Error('출석 상태를 확인할 수 없음');
    return status;
  }

  // 메뉴의 실제 '나의 크래커' 영역 안에서 다이어리 행을 찾는다.
  // 버튼 자체는 React가 관리하는 메뉴 트리에 삽입하지 않는다.
  function normalizeMenuText(value) {
    return String(value || '').replace(/[\s\u200b\ufeff]+/g, ' ').trim();
  }

  function isDiaryLabel(value) {
    const text = normalizeMenuText(value).replace(/^[^가-힣a-zA-Z0-9]+/u, '').trim();
    return text === '다이어리';
  }

  function visibleRect(element) {
    if (!element?.isConnected) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 20 || rect.height > 100) return null;
    return rect;
  }

  function findDiaryMenuRow() {
    const headingSelector = 'h1,h2,h3,h4,strong,b,button,a,[role="button"],div,span,p';
    const headings = Array.from(document.querySelectorAll(headingSelector)).filter(element => {
      if (element.closest('#cas-launcher, #cas-panel, #cas-banner, #cas-toast')) return false;
      return normalizeMenuText(element.textContent) === '나의 크래커';
    });

    headings.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });

    for (const heading of headings) {
      let section = null;
      let ancestor = heading.parentElement;
      for (let depth = 0; ancestor && depth < 9; depth++, ancestor = ancestor.parentElement) {
        const text = normalizeMenuText(ancestor.textContent);
        if (text.length <= 2500 && text.includes('나의 크래커') && text.includes('다이어리')) {
          section = ancestor;
          break;
        }
      }
      if (!section) continue;

      const candidates = Array.from(section.querySelectorAll('button,a,[role="button"],[role="menuitem"],li,div,span,p'));
      for (const candidate of candidates) {
        if (!isDiaryLabel(candidate.textContent)) continue;
        let row = candidate;
        for (let depth = 0; row && depth < 7; depth++, row = row.parentElement) {
          if (!isDiaryLabel(row.textContent)) continue;
          const rect = visibleRect(row);
          if (!rect) continue;
          // Observe one level outside the section so replacement of its children is also detected.
          return { row, root: section.parentElement || section };
        }
      }
    }
    return null;
  }

  function restoreAnchorRow() {
    if (anchorRow && anchorMargin) {
      if (anchorMargin.value) anchorRow.style.setProperty('margin-top', anchorMargin.value, anchorMargin.priority);
      else anchorRow.style.removeProperty('margin-top');
    }
    anchorRow = null;
    anchorMargin = null;
  }

  function setAnchorRow(row) {
    if (anchorRow !== row) {
      restoreAnchorRow();
      anchorRow = row;
      anchorMargin = {
        value: row.style.getPropertyValue('margin-top'),
        priority: row.style.getPropertyPriority('margin-top'),
      };
    }
    row.style.setProperty('margin-top', `${MENU_GAP}px`, 'important');
  }

  function positionLauncher() {
    if (!launcher || !anchorRow?.isConnected) {
      if (launcher) launcher.style.display = 'none';
      return;
    }
    const rect = anchorRow.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 20 || rect.height > 100 ||
        rect.bottom <= 0 || rect.top >= window.innerHeight ||
        rect.right <= 0 || rect.left >= window.innerWidth) {
      launcher.style.display = 'none';
      return;
    }

    const style = window.getComputedStyle(anchorRow);
    launcher.style.left = `${Math.round(rect.left)}px`;
    launcher.style.top = `${Math.round(rect.top - MENU_GAP)}px`;
    launcher.style.width = `${Math.round(rect.width)}px`;
    launcher.style.height = `${MENU_GAP}px`;
    launcher.style.color = style.color;
    launcher.style.fontFamily = style.fontFamily;
    launcher.style.fontSize = style.fontSize;
    launcher.style.display = 'flex';
  }

  function schedulePosition() {
    if (positionFrame) return;
    positionFrame = window.requestAnimationFrame(() => {
      positionFrame = 0;
      positionLauncher();
    });
  }

  function openSettings() {
    state.panelOpen = !state.panelOpen;
    renderPanel();
  }

  function ensureMenuEntry() {
    if (!document.body) return false;
    if (anchorRow?.isConnected && launcher?.isConnected) {
      if (anchorRow.style.getPropertyValue('margin-top') !== `${MENU_GAP}px`) {
        anchorRow.style.setProperty('margin-top', `${MENU_GAP}px`, 'important');
      }
      positionLauncher();
      return true;
    }
    if (!launcher) {
      launcher = document.createElement('button');
      launcher.id = 'cas-launcher';
      launcher.type = 'button';
      launcher.title = '출석 도우미 설정';
      launcher.setAttribute('aria-label', '출석 도우미 설정');
      launcher.innerHTML = '<span class="cas-menu-icon">🎁</span><span class="cas-menu-copy"><strong>출석 도우미</strong><small>자정 자동 출석 설정</small></span>';
      launcher.addEventListener('click', openSettings);
    }
    if (!launcher.isConnected) document.body.appendChild(launcher);

    const found = findDiaryMenuRow();
    if (!found) {
      restoreAnchorRow();
      launcher.style.display = 'none';
      if (menuObserver) menuObserver.disconnect();
      menuObserver = null;
      menuRoot = null;
      return false;
    }

    setAnchorRow(found.row);
    if (menuRoot !== found.root) {
      if (menuObserver) menuObserver.disconnect();
      menuRoot = found.root;
      menuObserver = new MutationObserver(() => scheduleMenuRefresh(140));
      menuObserver.observe(menuRoot, { childList: true, subtree: true });
    }
    // Apply the margin before measuring so the portal button occupies the reserved gap.
    positionLauncher();
    return true;
  }

  function scheduleMenuRefresh(delay = 220) {
    if (menuScanTimer) window.clearTimeout(menuScanTimer);
    menuScanTimer = window.setTimeout(() => {
      menuScanTimer = 0;
      ensureMenuEntry();
    }, delay);
  }

  function observeMenu() {
    if (menuEventsBound || !document.body) return;
    menuEventsBound = true;
    // Deliberately no document.body subtree observer: chat message mutations must not trigger menu scans.
    listen(document, 'click', event => {
      const target = event.target?.closest?.('button,a,[role="button"],[aria-label]');
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const label = `${target.getAttribute('aria-label') || ''} ${target.getAttribute('title') || ''}`;
      if (rect.left > window.innerWidth * 0.55 || /menu|more|setting|메뉴|설정|더보기|옵션/i.test(label)) {
        scheduleMenuRefresh(260);
      }
    }, true);
    listen(document, 'keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target?.closest?.('button,a,[role="button"],[aria-label]');
      if (target && target.getBoundingClientRect().left > window.innerWidth * 0.55) scheduleMenuRefresh(260);
    }, true);
    listen(document, 'scroll', schedulePosition, true);
    listen(window, 'resize', schedulePosition, { passive: true });
    listen(window, 'pageshow', () => scheduleMenuRefresh(180));
    listen(window, 'popstate', () => scheduleMenuRefresh(220));
  }

  function placePanel() {
    if (!state.panelOpen || !panel?.isConnected) return;
    panel.style.left = '50%';
    panel.style.top = '50%';
    panel.style.transform = 'translate(-50%, -50%)';
  }

  function ensureStyle() {
    if (styleNode?.isConnected) return;
    styleNode = document.createElement('style');
    styleNode.id = 'crack-attend-solo-style';
    styleNode.textContent = `
      #cas-launcher{position:fixed;z-index:2147483643;display:none;align-items:center;gap:12px;min-width:0;min-height:0;margin:0;padding:7px 18px;box-sizing:border-box;border:0;border-radius:9px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer;appearance:none;-webkit-appearance:none;overflow:hidden}
      #cas-launcher:hover,#cas-launcher:focus-visible{background:rgba(145,112,210,.16);outline:none}
      #cas-launcher .cas-menu-icon{display:grid;place-items:center;width:25px;flex:none;font-size:19px}
      #cas-launcher .cas-menu-copy{display:flex;flex-direction:column;gap:1px;min-width:0;overflow:hidden}
      #cas-launcher .cas-menu-copy strong{font-size:14px;font-weight:650;line-height:1.35}
      #cas-launcher .cas-menu-copy small{font-size:11px;line-height:1.35;opacity:.68}
      #cas-panel{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483644;width:min(310px,calc(100vw - 28px));max-height:min(420px,calc(100vh - 28px));overflow-y:auto;box-sizing:border-box;padding:15px;border:1px solid #7561b7;border-radius:16px;background:#191624;color:#eee8ff;font:13px/1.5 system-ui;box-shadow:0 12px 38px #0007}
      #cas-panel[hidden],#cas-banner[hidden]{display:none!important}
      #cas-panel .cas-head{display:flex;align-items:center;gap:8px;margin-bottom:12px}
      #cas-panel .cas-head strong{flex:1;font-size:15px}
      #cas-panel button{font:inherit;cursor:pointer}
      #cas-panel .cas-close{border:0;background:transparent;color:#cfc3e8;font-size:22px;padding:0 4px}
      #cas-panel .cas-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #ffffff20}
      #cas-panel .cas-row span{display:flex;flex-direction:column;gap:2px}
      #cas-panel small{color:#b8accb;font-size:11px}
      #cas-panel input{width:19px;height:19px;accent-color:#9871ed}
      #cas-panel .cas-status{margin:10px 0;padding:9px 10px;border-radius:9px;background:#ffffff0d;color:#cfc3e8;font-size:12px}
      #cas-panel .cas-check{width:100%;border:0;border-radius:10px;padding:10px 12px;background:#7850c8;color:#fff;font-weight:700}
      #cas-banner{position:fixed;top:calc(env(safe-area-inset-top,0px) + 66px);left:50%;transform:translateX(-50%);z-index:2147483645;width:min(390px,calc(100vw - 28px));box-sizing:border-box;display:flex;flex-direction:column;gap:10px;padding:13px;border:1px solid #7662bc;border-radius:17px;background:#161422;color:#e8dcff;text-align:left;font-family:system-ui,sans-serif;box-shadow:0 12px 36px #0009,0 0 0 1px #7662bc22;animation:cas-pop .42s ease-out both,cas-glow 1.15s ease-in-out 3 .42s}
      #cas-banner .cas-banner-head{display:flex;align-items:center;gap:10px}
      #cas-banner .cas-icon{display:grid;place-items:center;width:42px;height:42px;flex:none;border-radius:12px;background:#403064;font-size:23px}
      #cas-banner .cas-main{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}
      #cas-banner .cas-title{font:750 14px/1.4 system-ui;color:#e2caff}
      #cas-banner .cas-sub{font:500 12px/1.45 system-ui;color:#b9aaca}
      #cas-banner .cas-action{width:100%;border:0;border-radius:10px;padding:10px 12px;background:#7850c8;color:#fff;font:700 13px/1.3 system-ui;cursor:pointer}
      #cas-banner .cas-action:disabled{opacity:.75;cursor:wait}
      @keyframes cas-pop{0%{opacity:0;transform:translate(-50%,-10px) scale(.97)}100%{opacity:1;transform:translate(-50%,0) scale(1)}}
      @keyframes cas-glow{0%,100%{box-shadow:0 12px 36px #0009,0 0 0 1px #7662bc33}50%{box-shadow:0 12px 36px #0009,0 0 0 3px #b69aff88,0 0 24px #9871fa66}}
      @media(prefers-reduced-motion:reduce){#cas-banner{animation:none}}
    `;
    (document.head || document.documentElement).appendChild(styleNode);
  }

  function ensureUi() {
    if (!document.body) return false;
    ensureStyle();
    if (!menuInitialized) {
      menuInitialized = true;
      ensureMenuEntry();
      observeMenu();
    }
    if (!panel?.isConnected) {
      panel = document.createElement('section');
      panel.id = 'cas-panel';
      panel.hidden = true;
      panel.innerHTML = `
        <div class="cas-head"><strong>🎁 크랙 출석 도우미</strong><button class="cas-close" type="button" aria-label="닫기">×</button></div>
        <label class="cas-row"><span>출석 알림<small>자정·복귀·재접속 때 상태 확인</small></span><input id="cas-enabled" type="checkbox"></label>
        <label class="cas-row"><span>자동 출석 수령<small>미출석이면 자동으로 보상 수령</small></span><input id="cas-auto" type="checkbox"></label>
        <div class="cas-status" id="cas-status">로그인 상태 확인 중…</div>
        <button class="cas-check" id="cas-check" type="button">지금 출석 확인</button>
        <button class="cas-check" id="cas-preview" type="button" style="margin-top:8px;background:#403064">알림 미리보기</button>
      `;
      panel.querySelector('.cas-close').addEventListener('click', () => {
        state.panelOpen = false;
        renderPanel();
      });
      panel.querySelector('#cas-enabled').addEventListener('change', event => {
        settings.enabled = event.target.checked;
        if (!settings.enabled) settings.auto = false;
        saveSettings();
        sync(true);
        renderPanel();
      });
      panel.querySelector('#cas-auto').addEventListener('change', event => {
        settings.auto = event.target.checked;
        saveSettings();
        if (settings.auto) state.due = Date.now();
        sync(true);
        renderPanel();
      });
      panel.querySelector('#cas-check').addEventListener('click', () => manualCheck());
      panel.querySelector('#cas-preview').addEventListener('click', () => previewBanner());
      document.body.appendChild(panel);
    }
    return true;
  }

  function statusText() {
    if (!currentOwner()) return '크랙에 로그인하면 출석 기능이 작동해요.';
    if (!settings.enabled) return '출석 알림이 꺼져 있어요.';
    if (state.busy || state.checking) return '출석 상태를 확인하고 있어요…';
    if (state.status === 'ATTENDED') return '오늘 출석 완료! 🎉';
    if (state.status === 'NOT_ATTENDED') {
      if (state.failed) return '자동 수령을 마치지 못했어요. 직접 다시 시도할 수 있어요.';
      return settings.auto ? '아직 미출석 · 자동 수령 대기 중' : '아직 미출석 · 자동 수령은 꺼져 있어요.';
    }
    return '서버에서 출석 상태를 확인하는 중이에요.';
  }

  function renderPanel() {
    if (!ensureUi()) return;
    panel.hidden = !state.panelOpen;
    panel.querySelector('#cas-enabled').checked = settings.enabled;
    panel.querySelector('#cas-auto').checked = settings.auto;
    panel.querySelector('#cas-auto').disabled = !settings.enabled;
    panel.querySelector('#cas-status').textContent = statusText();
    panel.querySelector('#cas-check').disabled = state.busy || state.checking || !currentOwner();
    if (state.panelOpen) placePanel();
  }

  function renderBanner() {
    if (!ensureUi()) return;
    const success = state.successKind !== '' || state.successUntil > Date.now();
    const show = state.preview || (settings.enabled && (
      state.status === 'NOT_ATTENDED' || success || state.failed
    ));
    if (!show) {
      banner?.remove();
      banner = null;
      return;
    }
    if (!banner?.isConnected) {
      banner = document.createElement('section');
      banner.id = 'cas-banner';
      document.body.appendChild(banner);
    }
    const title = state.preview ? '출석 알림 미리보기' :
      state.successKind === 'already' ? '오늘 출석은 이미 완료됐어!' :
      success ? '오늘의 출석 보상 받았어!' :
      state.busy || state.checking ? '출석 처리 중…' : '오늘의 출석 보상이 기다려!';
    const sub = state.preview ? '자정 자동 출석 알림은 이런 모양으로 표시돼요' :
      state.successKind === 'already' ? '서버에서 오늘 출석 완료 상태를 확인했어요' :
      success ? '자동 출석 완료 · 서버 확인됨' :
      state.failed ? '자동 수령 미완료 · 눌러서 직접 확인하고 받기' :
      settings.auto ? '미출석 상태 · 자동으로 출석을 시도할게요' : '아직 출석 전 · 크레딧 챙기기';
    banner.innerHTML = `
      <div class="cas-banner-head"><span class="cas-icon">${state.preview ? '🔔' : success ? '🎉' : state.busy || state.checking ? '⏳' : '🎁'}</span><span class="cas-main"><span class="cas-title"></span><span class="cas-sub"></span></span></div>
      <button class="cas-action" type="button"></button>
    `;
    banner.querySelector('.cas-title').textContent = title;
    banner.querySelector('.cas-sub').textContent = sub;
    const action = banner.querySelector('.cas-action');
    action.textContent = state.preview || success ? '확인 · 닫기' : state.busy || state.checking ? '출석 확인 중…' : '출석하고 보상 받기';
    action.disabled = !state.preview && !success && (state.busy || state.checking);
    action.onclick = () => {
      if (state.preview) {
        state.preview = false;
        window.clearTimeout(state.previewTimer);
      } else if (success) {
        state.successUntil = 0;
        state.successKind = '';
        window.clearTimeout(state.successTimer);
      } else {
        manualCheck();
      }
      renderBanner();
    };
  }

  function previewBanner() {
    state.preview = true;
    window.clearTimeout(state.previewTimer);
    state.previewTimer = window.setTimeout(() => {
      state.preview = false;
      renderBanner();
    }, 12000);
    renderBanner();
  }

  function showAlreadyAttendedNotice() {
    state.rolloverPending = false;
    state.status = 'ATTENDED';
    state.confirmed = true;
    state.failed = false;
    state.successKind = 'already';
    state.successUntil = isAway() ? Infinity : Date.now() + 15000;
    window.clearTimeout(state.successTimer);
    if (Number.isFinite(state.successUntil)) {
      state.successTimer = window.setTimeout(() => {
        state.successUntil = 0;
        state.successKind = '';
        renderBanner();
      }, 15000);
    }
    render();
  }
  function render() {
    renderPanel();
    renderBanner();
  }

  function showNotice(message, duration = 6000) {
    if (isAway()) {
      state.awayNotice = message;
      return;
    }
    if (!ensureUi()) return;
    let toast = document.getElementById('cas-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'cas-toast';
      toast.style.cssText = 'position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 166px);transform:translateX(-50%);z-index:2147483646;max-width:calc(100vw - 30px);padding:11px 15px;border:1px solid #7662bc;border-radius:12px;background:#211a32;color:#f1e8ff;font:600 13px/1.45 system-ui;box-shadow:0 8px 28px #0006;text-align:center;pointer-events:none';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    window.clearTimeout(toast._casTimer);
    toast._casTimer = window.setTimeout(() => toast.remove(), duration);
  }

  function armTimer() {
    if (!state.due || (state.timer && state.armedAt === state.due)) return;
    window.clearTimeout(state.timer);
    state.armedAt = state.due;
    state.timer = window.setTimeout(() => {
      state.timer = 0;
      state.armedAt = 0;
      sync();
    }, Math.max(0, state.due - Date.now()));
  }

  function sync(force = false) {
    if (state.disposed) return;
    const owner = isEnabled() ? currentOwner() : '';
    const day = kstDay();
    if (!owner) {
      window.clearTimeout(state.timer);
      state.timer = 0;
      state.armedAt = 0;
      window.clearTimeout(state.successTimer);
      state.successUntil = 0;
      if (state.owner || state.day !== -1) {
        state.epoch++;
        state.busy = false;
        state.busyCtx = null;
        state.checking = false;
        state.checkingCtx = null;
        state.confirmed = false;
        state.failed = false;
        state.awayNotice = '';
      }
      state.owner = '';
      state.day = -1;
      state.due = 0;
      state.status = '';
      state.successKind = '';
      state.rolloverPending = false;
      render();
      return;
    }
    if (state.owner !== owner || state.day !== day) {
      const rolledOver = state.owner === owner && state.day !== -1 && state.day !== day;
      window.clearTimeout(state.timer);
      window.clearTimeout(state.successTimer);
      state.owner = owner;
      state.day = day;
      state.epoch++;
      state.due = Date.now();
      state.timer = 0;
      state.armedAt = 0;
      state.checking = false;
      state.checkingCtx = null;
      state.busy = false;
      state.busyCtx = null;
      state.checks = 0;
      state.confirmed = false;
      state.failed = false;
      state.successUntil = 0;
      state.successKind = '';
      state.rolloverPending = rolledOver;
      state.status = '';
    }
    if (!isEnabled()) return;
    if (force) state.due = Date.now();
    if (state.checking || state.busy) { render(); return; }
    if (state.due > Date.now()) { armTimer(); render(); return; }
    // 숨겨진 탭에서는 요청하지 않고, 복귀 이벤트에서 지난 요청을 따라잡는다.
    if (isAway()) { render(); return; }
    window.clearTimeout(state.timer);
    state.timer = 0;
    state.armedAt = 0;
    state.checking = true;
    const ctx = context();
    state.checkingCtx = ctx;
    render();
    void check(ctx);
  }

  async function check(ctx) {
    let retry = 0;
    try {
      const status = await readStatus();
      if (!isCurrent(ctx)) return;
      state.status = state.confirmed ? 'ATTENDED' : status;
      if (state.status === 'ATTENDED' && state.rolloverPending) {
        showAlreadyAttendedNotice();
      } else if (state.status === 'NOT_ATTENDED' && isAutoEnabled() && !wasAttempted(ctx)) {
        await claim(true, ctx);
      } else if (state.status === 'NOT_ATTENDED' && isAutoEnabled()) {
        state.failed = true;
      }
      // 자정 직후 서버 초기화가 늦게 반영되는 경우, 첫 5분 안에서 최대 두 번 더 확인.
      const sinceMidnight = Date.now() - (kstMidnight(ctx.day) - DAY_MS);
      if (status === 'ATTENDED' && !state.confirmed && sinceMidnight < 300000 && state.checks < 2) {
        retry = [30000, 120000][state.checks];
      }
    } catch (_) {
      if (isCurrent(ctx)) {
        retry = [15000, 60000, 180000][state.checks] || 0;
        if (!retry) showNotice('출석 상태를 확인하지 못했어요 · 크랙 출석 메뉴에서 확인해 주세요');
      }
    } finally {
      if (isCurrent(ctx)) {
        if (state.checkingCtx === ctx) {
          state.checking = false;
          state.checkingCtx = null;
        }
        state.checks++;
        state.due = retry ? Math.min(Date.now() + retry, kstMidnight(ctx.day) + 300) : kstMidnight(ctx.day) + 300;
        render();
        armTimer();
      } else if (!state.disposed && state.checkingCtx === ctx) {
        state.checking = false;
        state.checkingCtx = null;
        sync();
      }
    }
  }

  function markSuccess(auto) {
    state.status = 'ATTENDED';
    state.confirmed = true;
    state.failed = false;
    state.rolloverPending = false;
    state.successKind = 'claimed';
    state.successUntil = isAway() ? Infinity : Date.now() + 15000;
    window.clearTimeout(state.successTimer);
    if (Number.isFinite(state.successUntil)) {
      state.successTimer = window.setTimeout(() => {
        state.successUntil = 0;
        state.successKind = '';
        renderBanner();
      }, 15000);
    }
    // 성공 토스트를 따로 띄우면 배너와 겹치므로 출석 배너 하나로 통일한다.
    render();
  }
  async function withAttendanceLock(run, automatic) {
    if (navigator.locks?.request) {
      return navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, run);
    }
    if (automatic) throw new Error('브라우저의 중복 방지 잠금 기능을 사용할 수 없음');
    return run();
  }

  async function claim(auto = false, ctx = context()) {
    if (state.busy || !isCurrent(ctx) || state.status !== 'NOT_ATTENDED' || (auto && (!isAutoEnabled() || isAway()))) return;
    state.busy = true;
    state.busyCtx = ctx;
    state.failed = false;
    render();
    let posted = false;
    try {
      await withAttendanceLock(async () => {
        if (!isCurrent(ctx) || (auto && (!isAutoEnabled() || isAway()))) return;
        // 잠금을 얻은 뒤 서버 상태를 다시 읽어 다른 탭의 출석을 확인한다.
        const before = await readStatus();
        if (!isCurrent(ctx)) return;
        state.status = before;
        if (before === 'ATTENDED') {
          state.confirmed = true;
          state.failed = false;
          if (state.rolloverPending) showAlreadyAttendedNotice();
          return;
        }
        if (auto && (!isAutoEnabled() || isAway() || wasAttempted(ctx))) {
          state.failed = true;
          return;
        }
        if (!isCurrent(ctx) || (auto && (!isAutoEnabled() || isAway()))) return;
        if (!markAttempt(ctx)) {
          if (auto) state.failed = true;
          else throw new Error('중복 방지 기록을 저장하지 못함');
          return;
        }
        if (!isCurrent(ctx) || (auto && (!isAutoEnabled() || isAway()))) return;
        posted = true;
        // 응답이 유실되어도 POST를 반복하지 않고 GET으로 실제 상태를 검증한다.
        try { await request('POST'); } catch (_) {}
        if (!isCurrent(ctx)) return;
        const verified = await readStatus();
        if (!isCurrent(ctx)) return;
        state.status = verified;
        if (verified === 'ATTENDED') markSuccess(auto);
        else {
          state.failed = true;
          showNotice('출석을 완료하지 못했어요 · 직접 다시 확인해 주세요');
        }
      }, auto);
    } catch (_) {
      if (isCurrent(ctx)) {
        state.failed = true;
        if (posted) state.status = 'NOT_ATTENDED';
        showNotice('출석 결과를 확인하지 못했어요 · 직접 다시 확인해 주세요');
      }
    } finally {
      if (state.busyCtx === ctx) {
        state.busy = false;
        state.busyCtx = null;
      }
      if (isCurrent(ctx)) {
        render();
        // 자동 실패 후 같은 날 무한 POST하지 않는다. 수동 버튼은 사용자가 직접 재시도할 수 있다.
      }
    }
  }

  async function manualCheck() {
    if (!isEnabled() || state.busy || state.checking) return;
    const owner = currentOwner();
    if (!owner) { showNotice('크랙에 로그인한 뒤 이용해 주세요'); return; }
    if (state.owner !== owner || state.day !== kstDay()) { sync(true); return; }
    if (state.status === 'ATTENDED') {
      showNotice('오늘은 이미 출석했어요');
      return;
    }
    const ctx = context();
    state.busy = true;
    state.busyCtx = ctx;
    state.failed = false;
    render();
    let posted = false;
    try {
      await withAttendanceLock(async () => {
        if (!isCurrent(ctx)) return;
        const before = await readStatus();
        if (!isCurrent(ctx)) return;
        state.status = before;
        if (before === 'ATTENDED') {
          state.confirmed = true;
          state.failed = false;
          if (state.rolloverPending) showAlreadyAttendedNotice();
          else showNotice('오늘은 이미 출석했어요');
          return;
        }
        if (!isCurrent(ctx)) return;
        if (!markAttempt(ctx)) throw new Error('중복 방지 기록을 저장하지 못함');
        if (!isCurrent(ctx)) return;
        posted = true;
        try { await request('POST'); } catch (_) {}
        if (!isCurrent(ctx)) return;
        const verified = await readStatus();
        if (!isCurrent(ctx)) return;
        state.status = verified;
        if (verified === 'ATTENDED') markSuccess(false);
        else {
          state.failed = true;
          showNotice('출석을 완료하지 못했어요 · 잠시 뒤 다시 시도해 주세요');
        }
      }, false);
    } catch (_) {
      if (isCurrent(ctx)) {
        state.failed = true;
        if (posted) state.status = 'NOT_ATTENDED';
        showNotice('출석 결과를 확인하지 못했어요 · 잠시 뒤 다시 확인해 주세요');
      }
    } finally {
      if (state.busyCtx === ctx) {
        state.busy = false;
        state.busyCtx = null;
      }
      if (isCurrent(ctx)) {
        state.due = kstMidnight(ctx.day) + 300;
        render();
        armTimer();
      }
    }
  }

  function onReturn() {
    if (state.disposed) return;
    if (isAway()) return;
    if (state.awayNotice) {
      showNotice(state.awayNotice);
      state.awayNotice = '';
    }
    sync();
    render();
  }

  function onSettingsStorage(event) {
    if (event.key !== SETTINGS_KEY && event.key !== null) return;
    settings = loadSettings();
    if (!settings.enabled) settings.auto = false;
    sync(true);
    render();
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    window.clearTimeout(state.timer);
    window.clearTimeout(state.successTimer);
    window.clearTimeout(state.previewTimer);
    window.clearTimeout(menuScanTimer);
    menuScanTimer = 0;
    if (positionFrame) window.cancelAnimationFrame(positionFrame);
    positionFrame = 0;
    restoreAnchorRow();
    for (const off of listeners.splice(0)) { try { off(); } catch (_) {} }
    banner?.remove(); panel?.remove(); launcher?.remove(); styleNode?.remove();
    try { menuObserver?.disconnect(); } catch (_) {}
    menuObserver = null;
    menuRoot = null;
    const toast = document.getElementById('cas-toast');
    if (toast) { window.clearTimeout(toast._casTimer); toast.remove(); }
    try { delete window[RUNTIME_KEY]; } catch (_) { window[RUNTIME_KEY] = null; }
  }

  state.dispose = dispose;
  window[RUNTIME_KEY] = { version: VERSION, dispose };

  listen(window, 'focus', onReturn);
  listen(window, 'resize', placePanel);
  listen(window, 'pageshow', onReturn);
  listen(window, 'online', () => {
    if (state.disposed || isAway()) return;
    if (state.awayNotice) { showNotice(state.awayNotice); state.awayNotice = ''; }
    sync(true);
    render();
  });
  listen(document, 'visibilitychange', onReturn);
  listen(window, 'storage', onSettingsStorage);
  listen(document, 'pointerdown', () => {
    if (!currentOwner() && getCookie('access_token')) sync(true);
  }, { passive: true });

  if (document.body) {
    ensureUi();
    sync();
    render();
  } else {
    listen(document, 'DOMContentLoaded', () => { ensureUi(); sync(); render(); }, { once: true });
  }
})();
