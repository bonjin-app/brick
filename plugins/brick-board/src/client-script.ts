/**
 * 게시판 클라이언트 스크립트.
 *
 * 테마는 빌드를 타지 않으므로 프레임워크를 쓸 수 없다 — 순수 JS로 작성한다.
 * 서버 렌더된 HTML에 동작만 붙인다(progressive enhancement):
 *  - 경량 에디터 (contenteditable + execCommand)
 *  - 글쓰기/수정 제출 + 첨부 업로드
 *  - 댓글 작성/삭제/답글
 *  - 추천/비추천
 *  - 첨부 다운로드 (권한 검사를 서버가 하므로 URL을 받아 이동)
 *
 * 에디터가 만든 HTML은 **서버에서 다시 새니타이즈**한다. 클라이언트 검증은
 * 편의일 뿐이고 신뢰하지 않는다.
 */
import { CAPTCHA_WIDGET_JS, CAPTCHA_WIDGET_CSS } from "@brick/plugin-sdk";
import { t } from "./i18n.js";

/*
 * 함수다 — 모듈 최상단의 템플릿 리터럴은 import 시점에 굳어서 bindI18n 보다
 * 먼저 평가된다. 그러면 영어 사이트에서도 이 스크립트의 문구만 한국어로 남는다.
 */
export const boardScript = () => `
<script>
${CAPTCHA_WIDGET_JS}
(function () {
  var API = '/api/plugins/brick-board';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function post(url, body, method) {
    return fetch(url, {
      method: method || 'POST',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        return { ok: r.ok, status: r.status, data: d };
      });
    });
  }
  function msg(el, text, isError) {
    if (!el) { if (text) alert(text); return; }
    el.textContent = text || '';
    el.style.color = isError ? 'var(--color-danger, #c9342f)' : 'var(--color-success, #11795a)';
  }

  /* ── 캡차 ──────────────────────────────────────────
     위젯은 코어가 들고 있다(문의·재입고 알림도 같은 것을 쓴다).
     여기서는 값을 꺼내 쓰기만 한다. */
  function captchaOf(form) { return window.brickCaptcha.of(form); }

  /* ── 경량 에디터 ───────────────────────────────── */
  var editor = document.querySelector('.brick-editor');
  if (editor) {
    var body = editor.querySelector('.brick-editor-body');
    var toolbar = editor.querySelector('.brick-toolbar');

    function apply(fn) {
      body.focus();
      fn();
      syncPlaceholder();
    }
    function syncPlaceholder() {
      var empty = !body.textContent.trim() && !body.querySelector('img');
      body.classList.toggle('is-empty', empty);
    }
    syncPlaceholder();
    body.addEventListener('input', syncPlaceholder);

    toolbar.addEventListener('click', function (e) {
      var btn = e.target.closest('button');
      if (!btn) return;
      e.preventDefault();
      if (btn.dataset.cmd) {
        apply(function () { document.execCommand(btn.dataset.cmd, false, null); });
      } else if (btn.dataset.block) {
        apply(function () { document.execCommand('formatBlock', false, btn.dataset.block); });
      } else if (btn.hasAttribute('data-link')) {
        var url = prompt(${JSON.stringify(t("editor.linkPrompt"))});
        if (!url) return;
        if (!/^https?:\\/\\//i.test(url) && url[0] !== '/') {
          alert(${JSON.stringify(t("editor.linkInvalid"))});
          return;
        }
        apply(function () { document.execCommand('createLink', false, url); });
      } else if (btn.hasAttribute('data-image')) {
        var picker = toolbar.querySelector('[data-image-input]');
        if (picker) picker.click();
      }
    });

    // 이미지 삽입 — 글보다 먼저 올릴 수 있는 회원 전용 통로(/boards/:slug/images)로
    // 업로드하고 URL 을 본문에 넣는다. 서버가 회원·권한·형식을 다시 검사한다.
    var imagePicker = toolbar.querySelector('[data-image-input]');
    if (imagePicker) {
      imagePicker.addEventListener('change', function () {
        var file = imagePicker.files && imagePicker.files[0];
        if (!file) return;
        var root = document.querySelector('.brick-write');
        var slug = root ? root.dataset.board : '';
        var status = root ? root.querySelector('.brick-write-msg') : null;
        var fd = new FormData(); fd.append('files', file);
        msg(status, ${JSON.stringify(t("editor.imageUploading"))});
        fetch(API + '/boards/' + encodeURIComponent(slug) + '/images', { method: 'POST', body: fd })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (r) {
            imagePicker.value = '';
            if (!r.ok) { msg(status, r.d.message || ${JSON.stringify(t("editor.imageFail"))}, true); return; }
            msg(status, '');
            // 치수를 함께 넣어 글이 그려질 때 자리가 밀리지 않게(CLS) 하고, 목록용 썸네일 주소를
            // data-thumb 로 남겨 갤러리 목록이 원본 대신 그것을 쓰게 한다 (서버 새니타이저가 허용하는 속성만)
            var esc = function (v) { return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); };
            var tag = '<img src="' + esc(r.d.url) + '" alt=""' +
              (r.d.width ? ' width="' + r.d.width + '" height="' + r.d.height + '"' : '') +
              (r.d.thumbUrl ? ' data-thumb="' + esc(r.d.thumbUrl) + '"' : '') + ' loading="lazy" />';
            apply(function () { document.execCommand('insertHTML', false, tag); });
            body.dispatchEvent(new Event('input'));
          });
      });
    }

    // 붙여넣기는 서식을 버리고 평문으로 넣는다.
    // 다른 사이트에서 복사한 HTML이 그대로 들어오면 서버 새니타이저가 대부분 걷어내
    // 사용자가 "왜 서식이 사라졌나" 혼란을 겪는다. 처음부터 평문이 예측 가능하다.
    body.addEventListener('paste', function (e) {
      e.preventDefault();
      var text = (e.clipboardData || window.clipboardData).getData('text/plain');
      document.execCommand('insertText', false, text);
    });
  }

  /* ── 글쓰기 / 수정 ─────────────────────────────── */
  var writeRoot = document.querySelector('.brick-write');
  if (writeRoot) {
    var form = writeRoot.querySelector('.brick-write-form');
    var status = writeRoot.querySelector('.brick-write-msg');
    var slug = writeRoot.dataset.board;
    var editId = writeRoot.dataset.edit || '';
    var replyTo = writeRoot.dataset.replyTo || '';

    /* ── 자동 임시저장 ──────────────────────────────
       길게 쓴 글이 새로고침·뒤로가기·세션 만료로 사라지는 것이 게시판의 가장 흔한
       상실이다. 입력마다 브라우저 저장소에 적고, 다시 열면 복원한다.
       서버에 저장하지 않는 이유: 비회원도 쓰고, 초안은 사적이며, 서버 표면을 넓힐 이유가 없다. */
    var draftKey = writeRoot.dataset.draftKey || '';
    var titleField = form.querySelector('input[name=title]');
    var catField = form.querySelector('select[name=category]');
    var editorBody = writeRoot.querySelector('.brick-editor-body');
    var draftNote = writeRoot.querySelector('[data-draft-note]');
    var draftTimer = null;
    function readDraft() { try { return JSON.parse(localStorage.getItem(draftKey) || 'null'); } catch (e) { return null; } }
    function clearDraft() { try { localStorage.removeItem(draftKey); } catch (e) {} if (draftNote) draftNote.hidden = true; }
    function saveDraft() {
      if (!draftKey || !editorBody) return;
      var data = { title: titleField ? titleField.value : '', content: editorBody.innerHTML,
                   category: catField ? catField.value : '', at: Date.now() };
      var empty = !data.title.trim() && !editorBody.textContent.trim() && !editorBody.querySelector('img');
      try { if (empty) localStorage.removeItem(draftKey); else localStorage.setItem(draftKey, JSON.stringify(data)); } catch (e) {}
    }
    if (draftKey && editorBody) {
      var saved = readDraft();
      // 수정 화면은 서버 값이 이미 채워져 있다 — 비어 있을 때(새 글)만 되살린다
      var isBlank = !(titleField && titleField.value.trim()) && !editorBody.textContent.trim() && !editorBody.querySelector('img');
      if (saved && isBlank && (saved.title || saved.content)) {
        if (titleField) titleField.value = saved.title || '';
        editorBody.innerHTML = saved.content || '';
        if (catField && saved.category) catField.value = saved.category;
        editorBody.dispatchEvent(new Event('input'));
        if (draftNote) draftNote.hidden = false;
      }
      var discard = writeRoot.querySelector('[data-draft-discard]');
      if (discard) discard.addEventListener('click', function () {
        clearDraft();
        if (titleField) titleField.value = '';
        editorBody.innerHTML = '';
        editorBody.dispatchEvent(new Event('input'));
      });
      var schedule = function () { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 600); };
      if (titleField) titleField.addEventListener('input', schedule);
      if (catField) catField.addEventListener('change', schedule);
      editorBody.addEventListener('input', schedule);
      window.addEventListener('pagehide', saveDraft);
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var submitBtn = form.querySelector('button[type=submit]');
      var eb = writeRoot.querySelector('.brick-editor-body');
      var content = eb ? eb.innerHTML : '';
      // 사진만 넣은 글도 내용이 있는 글이다 — 서버(isBlankContent)와 같은 규칙
      if (!eb || (!eb.textContent.trim() && !eb.querySelector('img'))) { msg(status, ${JSON.stringify(t("write.contentRequired"))}, true); return; }

      var fd = new FormData(form);
      var cap = captchaOf(form);
      var payload = {
        title: fd.get('title'),
        content: content,
        category: fd.get('category') || null,
        isSecret: fd.get('isSecret') === 'on',
        isNotice: fd.get('isNotice') === 'on'
      };
      if (fd.get('guestName')) payload.guestName = fd.get('guestName');
      if (fd.get('guestPassword')) payload.guestPassword = fd.get('guestPassword');
      if (replyTo) payload.replyTo = replyTo;
      payload.links = [fd.get('link1') || '', fd.get('link2') || ''].filter(function (x) { return String(x).trim(); });
      // 여분 필드 — 이름이 extra.f1 인 칸들을 모은다. 서버가 정의 밖의 키는 버린다
      var extra = {};
      var hasExtra = false;
      fd.forEach(function (v, k) {
        if (k.indexOf('extra.') !== 0) return;
        extra[k.slice(6)] = String(v);
        hasExtra = true;
      });
      if (hasExtra) payload.extra = extra;
      Object.keys(cap.fields).forEach(function (k) { payload[k] = cap.fields[k]; });

      submitBtn.disabled = true;
      msg(status, ${JSON.stringify(t("write.saving"))});

      var url = editId ? API + '/posts/' + editId : API + '/boards/' + encodeURIComponent(slug) + '/posts';
      post(url, payload, editId ? 'PUT' : 'POST').then(function (res) {
        if (!res.ok) {
          msg(status, res.data.message || ${JSON.stringify(t("write.saveFail"))}, true);
          submitBtn.disabled = false;
          // 캡차 토큰은 1회용이므로 실패 후에는 새 문제를 받아야 한다
          cap.reload();
          return;
        }
        var postId = editId || res.data.id;
        clearDraft(); // 저장됐으니 초안은 필요 없다 — 남으면 다음 글쓰기에 되살아난다
        var fileInput = form.querySelector('input[name=files]');
        var files = fileInput && fileInput.files.length ? fileInput.files : null;
        if (!files) { location.href = '/board/' + encodeURIComponent(slug) + '/' + postId; return; }

        // 첨부는 글 저장 후 별도 업로드한다 (multipart와 JSON을 섞지 않는다)
        msg(status, ${JSON.stringify(t("write.fileUploading"))});
        var upload = new FormData();
        for (var i = 0; i < files.length; i++) upload.append('files', files[i]);
        var pw = fd.get('guestPassword');
        var upUrl = API + '/posts/' + postId + '/files' + (pw ? '?pw=' + encodeURIComponent(pw) : '');
        fetch(upUrl, { method: 'POST', body: upload })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (r) {
            if (!r.ok) {
              // 글은 저장되었으므로 상세로 보내고 업로드 실패만 알린다
              alert(${JSON.stringify(t("write.fileFail"))} + (r.d.message || ''));
            }
            location.href = '/board/' + encodeURIComponent(slug) + '/' + postId;
          });
      });
    });
  }

  /* ── 프로필 카드 — 글쓴이 이름을 누르면 가입일·글·댓글 수 ─────────
     코어(/api/members/:id/card)와 게시판(/authors/:id/stats)이 각자 아는 것을 준다. */
  var cardEl = null;
  function closeCard() { if (cardEl) { cardEl.remove(); cardEl = null; } }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-author]');
    if (!btn) { if (cardEl && !e.target.closest('.brick-profile-card')) closeCard(); return; }
    e.preventDefault();
    closeCard();
    var id = btn.dataset.author;
    var card = document.createElement('div');
    card.className = 'brick-profile-card';
    card.setAttribute('role', 'dialog');
    card.innerHTML = '<div class="brick-profile-loading">' + ${JSON.stringify(t("common.loading"))} + '</div>';
    btn.parentElement.appendChild(card); // .brick-author 가 position:relative 라 이 안에 있어야 이름 옆에 뜬다
    cardEl = card;
    Promise.all([
      fetch('/api/members/' + id + '/card').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
      fetch(API + '/authors/' + id + '/stats').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    ]).then(function (res) {
      var m = res[0], st = res[1];
      if (!m) { card.innerHTML = '<div class="brick-profile-loading">' + ${JSON.stringify(t("profile.unavailable"))} + '</div>'; return; }
      var joined = m.joinedAt ? new Date(m.joinedAt) : null;
      var joinedText = joined ? joined.getFullYear() + '.' + String(joined.getMonth() + 1).padStart(2, '0') + '.' + String(joined.getDate()).padStart(2, '0') : '-';
      card.innerHTML =
        '<div class="brick-profile-head">' +
          (m.avatarUrl ? '<img class="brick-avatar brick-avatar-lg" src="' + esc(m.avatarUrl) + '" alt="">'
                       : '<span class="brick-avatar brick-avatar-lg" style="--h:' + (hashHue(m.displayName)) + '">' + esc((m.displayName || '?').trim()[0]) + '</span>') +
          '<div><strong>' + esc(m.displayName) + '</strong>' +
          (m.roleLabel ? '<span class="brick-profile-role">' + esc(m.roleLabel) + '</span>' : '') + '</div>' +
        '</div>' +
        // 자기소개 — 글자로만 그린다(esc). 정보 공개를 끈 회원은 가입일·활동 수 대신 "공개하지 않음"
        (m.intro ? '<p class="brick-profile-intro">' + esc(m.intro) + '</p>' : '') +
        (m.public === false
          ? '<p class="brick-profile-private">' + ${JSON.stringify(t("profile.private"))} + '</p>'
          : '<dl class="brick-profile-stats">' +
              '<div><dt>' + ${JSON.stringify(t("profile.joined"))} + '</dt><dd>' + joinedText + '</dd></div>' +
              (st && !st.hidden ? '<div><dt>' + ${JSON.stringify(t("profile.posts"))} + '</dt><dd>' + st.posts + '</dd></div><div><dt>' + ${JSON.stringify(t("profile.comments"))} + '</dt><dd>' + st.comments + '</dd></div>' : '') +
            '</dl>' +
            // 그누보드의 "전체게시물" — 이 회원이 쓴 글 · 댓글을 새글 화면에서 모아 본다(정보 공개를 끈 회원은 내지 않는다)
            '<a class="brick-profile-more" href="/new?member=' + encodeURIComponent(id) + '">' + ${JSON.stringify(t("profile.activity"))} + '</a>') +
        '<button type="button" class="brick-profile-close" aria-label="' + ${JSON.stringify(t("common.close"))} + '">&times;</button>';
      card.querySelector('.brick-profile-close').addEventListener('click', closeCard);
    });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeCard(); });
  function hashHue(s) { var h = 0; for (var i = 0; i < (s || '').length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }

  /* ── 상세: 추천 · 삭제 · 첨부 · 댓글 ───────────── */
  // 읽기 포인트 — 값과 잔액을 본 회원이 눌렀을 때만 쓴다. 쓰고 나면 같은 주소를 다시 그린다(이번에는 본문이 온다)
  document.querySelectorAll('[data-buy-pass]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var root = btn.closest('[data-post]');
      if (!root) return;
      btn.disabled = true;
      post(API + '/posts/' + root.dataset.post + '/pass', { kind: btn.dataset.buyPass }).then(function (res) {
        if (!res.ok) { btn.disabled = false; alert(res.data.message || ${JSON.stringify(t("pass.fail"))}); return; }
        location.reload();
      });
    });
  });

  var postRoot = document.querySelector('.brick-post');
  if (postRoot) {
    var postId = postRoot.dataset.post;
    var boardSlug = postRoot.dataset.board;

    // 조회수 — 화면은 서버가 그리고(비회원 화면은 캐시된다) 센다는 것은 브라우저가 알린다. 새로고침은 서버가 30분 한 번으로 거른다
    // 돌려받은 지금의 조회수로 머리의 숫자를 고친다 — 방금 연 글에 "조회 0" 이 남지 않게
    function countView() {
      fetch(API + '/posts/' + postId + '/view', { method: 'POST', keepalive: true })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          var el = postRoot.querySelector('[data-views]');
          if (d && el && typeof d.viewCount === 'number') el.textContent = ${JSON.stringify(t("detail.views", { n: "__N__" }))}.replace('__N__', String(d.viewCount));
        })
        .catch(function () { /* 조회수 하나 때문에 화면을 막지 않는다 */ });
    }
    try {
      var seenKey = 'brick_viewed_' + postId;
      if (!sessionStorage.getItem(seenKey)) { sessionStorage.setItem(seenKey, '1'); countView(); }
    } catch (e) { countView(); /* 사생활 보호 모드 — 그냥 부른다 */ }

    // 추천 / 비추천
    postRoot.querySelectorAll('[data-vote]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        post(API + '/posts/' + postId + '/vote', { value: Number(btn.dataset.vote) }).then(function (res) {
          if (!res.ok) { alert(res.data.message || ${JSON.stringify(t("vote.fail"))}); return; }
          var up = postRoot.querySelector('[data-up]');
          var down = postRoot.querySelector('[data-down]');
          if (up) up.textContent = res.data.up;
          if (down) down.textContent = res.data.down;
        });
      });
    });

    // 첨부 다운로드 — 권한은 서버가 검사하고 URL을 돌려준다
    // 내려받기 포인트가 남아 있으면(data-download-cost) 먼저 묻고 낸다 — 한 번 내면 이 글의 첨부 전부를 받는다
    postRoot.querySelectorAll('[data-file]').forEach(function (link) {
      link.addEventListener('click', function (e) {
        e.preventDefault();
        function fetchFile() {
          fetch(API + '/files/' + link.dataset.file)
            .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; }); })
            .then(function (r) {
              if (!r.ok) { alert(r.d.message || ${JSON.stringify(t("file.downloadFail"))}); return; }
              location.href = r.d.url;
            });
        }
        var box = link.closest('[data-download-cost]');
        if (!box) { fetchFile(); return; }
        if (!confirm(${JSON.stringify(t("pass.downloadConfirm", { n: "__N__" }))}.replace('__N__', Number(box.dataset.downloadCost).toLocaleString()))) return;
        post(API + '/posts/' + postId + '/pass', { kind: 'download' }).then(function (res) {
          if (!res.ok) { alert(res.data.message || ${JSON.stringify(t("pass.fail"))}); return; }
          box.removeAttribute('data-download-cost');
          var note = box.querySelector('.brick-file-cost');
          if (note) note.remove();
          fetchFile();
        });
      });
    });

    // 공유 — Web Share API 가 있으면(모바일) OS 공유창을 연다: 카카오톡·문자 등이 거기 다 있다.
    // 없으면 링크 복사와 X·페이스북 링크. 카카오 SDK 는 앱 키가 필요해 기본 테마가 가정하지 않는다.
    var shareBar = postRoot.querySelector('[data-share-bar]');
    if (shareBar) {
      var pageUrl = location.href.split('#')[0];
      var pageTitle = document.title;
      var nativeBtn = shareBar.querySelector('[data-share=native]');
      if (nativeBtn && navigator.share) {
        nativeBtn.hidden = false;
        nativeBtn.addEventListener('click', function () {
          navigator.share({ title: pageTitle, url: pageUrl }).catch(function () {});
        });
      }
      var copyBtn = shareBar.querySelector('[data-share=copy]');
      if (copyBtn) copyBtn.addEventListener('click', function () {
        var done = function () { var old = copyBtn.textContent; copyBtn.textContent = ${JSON.stringify(t("share.copied"))}; setTimeout(function () { copyBtn.textContent = old; }, 1600); };
        if (navigator.clipboard) navigator.clipboard.writeText(pageUrl).then(done, function () { prompt(${JSON.stringify(t("share.copyPrompt"))}, pageUrl); });
        else prompt(${JSON.stringify(t("share.copyPrompt"))}, pageUrl);
      });
      var x = shareBar.querySelector('[data-share=x]');
      if (x) { x.href = 'https://twitter.com/intent/tweet?url=' + encodeURIComponent(pageUrl) + '&text=' + encodeURIComponent(pageTitle); x.target = '_blank'; }
      var fb = shareBar.querySelector('[data-share=facebook]');
      if (fb) { fb.href = 'https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(pageUrl); fb.target = '_blank'; }
      var pr = shareBar.querySelector('[data-print]');
      if (pr) pr.addEventListener('click', function () { window.print(); });
    }

    // 스크랩 토글
    var scrapBtn = postRoot.querySelector('[data-scrap]');
    if (scrapBtn) {
      scrapBtn.addEventListener('click', function () {
        post(API + '/posts/' + postId + '/scrap').then(function (res) {
          if (!res.ok) { alert(res.data.message || ${JSON.stringify(t("scrap.fail"))}); return; }
          scrapBtn.classList.toggle('is-on', res.data.scrapped);
          scrapBtn.setAttribute('aria-pressed', res.data.scrapped ? 'true' : 'false');
          scrapBtn.querySelector('[data-scrap-icon]').innerHTML = res.data.scrapped ? '\u2605' : '\u2606';
          scrapBtn.querySelector('[data-scrap-count]').textContent = res.data.count;
        });
      });
    }

    // 글 삭제
    var delBtn = postRoot.querySelector('[data-delete-post]');
    if (delBtn) {
      delBtn.addEventListener('click', function () {
        if (!confirm(${JSON.stringify(t("post.deleteConfirm"))})) return;
        var qs = '';
        // 비회원 글은 비밀번호가 필요하다
        if (!document.cookie.match(/(^|;)\\s*brick_session=/)) {
          var pw = prompt(${JSON.stringify(t("guest.passwordPrompt"))});
          if (!pw) return;
          qs = '?pw=' + encodeURIComponent(pw);
        }
        post(API + '/posts/' + postId + qs, null, 'DELETE').then(function (res) {
          if (!res.ok) { alert(res.data.message || ${JSON.stringify(t("common.deleteFail"))}); return; }
          location.href = '/board/' + encodeURIComponent(boardSlug);
        });
      });
    }

    // 댓글 작성
    var cForm = postRoot.querySelector('.brick-comment-form');
    if (cForm) {
      var parentField = cForm.querySelector('input[name=parentId]');
      var replyNote = cForm.querySelector('.brick-reply-to');

      postRoot.querySelectorAll('[data-reply]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          parentField.value = btn.dataset.reply;
          if (replyNote) replyNote.hidden = false;
          cForm.querySelector('textarea').focus();
        });
      });
      var cancel = cForm.querySelector('[data-cancel-reply]');
      if (cancel) {
        cancel.addEventListener('click', function () {
          parentField.value = '';
          if (replyNote) replyNote.hidden = true;
        });
      }

      cForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var fd = new FormData(cForm);
        var cap = captchaOf(cForm);
        var payload = { content: fd.get('content'), isSecret: fd.get('isSecret') === 'on' };
        if (fd.get('parentId')) payload.parentId = fd.get('parentId');
        if (fd.get('guestName')) payload.guestName = fd.get('guestName');
        if (fd.get('guestPassword')) payload.guestPassword = fd.get('guestPassword');
        Object.keys(cap.fields).forEach(function (k) { payload[k] = cap.fields[k]; });

        post(API + '/posts/' + postId + '/comments', payload).then(function (res) {
          if (!res.ok) {
            alert(res.data.message || ${JSON.stringify(t("comment.submitFail"))});
            cap.reload();
            return;
          }
          location.reload();
        });
      });
    }

    // 댓글 삭제
    postRoot.querySelectorAll('[data-del-comment]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (!confirm(${JSON.stringify(t("comment.deleteConfirm"))})) return;
        var qs = '';
        if (!document.cookie.match(/(^|;)\\s*brick_session=/)) {
          var pw = prompt(${JSON.stringify(t("guest.passwordPrompt"))});
          if (!pw) return;
          qs = '?pw=' + encodeURIComponent(pw);
        }
        post(API + '/comments/' + btn.dataset.delComment + qs, null, 'DELETE').then(function (res) {
          if (!res.ok) { alert(res.data.message || ${JSON.stringify(t("common.deleteFail"))}); return; }
          location.reload();
        });
      });
    });
  }
})();
</script>`;

/**
 * 위젯 스타일 — 최근 게시물 · 최신글 모아보기 · 게시판 목록 카드가 쓰는 것만.
 *
 * 홈의 최신글 블록 하나가 게시판 CSS 전체(목록·상세·댓글·글쓰기·에디터·캡차, 21.7KB)를 싣고 있었다 —
 * 쓰는 클래스는 열 몇 개뿐인데. 따로 떼어 둔다. 게시판 화면은 둘 다 싣고, 같은 페이지에 위젯과 화면이
 * 함께 있으면 같은 `<style>` 은 페이지 조립(dedupeStyles)이 하나로 합친다 — 그래서 **별개의 `<style>`** 이다.
 */
export const BOARD_WIDGET_CSS = `
<style>
.brick-board-empty{padding:36px;text-align:center;color:var(--color-muted, #6c6c7a)}
.brick-cmt{color:var(--color-primary,#d0402c);font-size:12.5px;margin-left:4px;font-weight:600}
.brick-board-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;margin:18px 0}
.brick-board-card{display:block;padding:18px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 10px);text-decoration:none;color:inherit}
.brick-board-card strong{display:block;font-size:16px}
.brick-board-count{color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-board-card p{margin:8px 0 0;color:var(--color-text-soft, #45454f);font-size:13.5px}
.brick-latest-posts{list-style:none;padding:0;margin:10px 0}
.brick-latest-posts li{display:flex;align-items:baseline;gap:6px;padding:8px 0;border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-latest-posts li:last-child{border-bottom:0;padding-bottom:0}
/* 빈 목록 — 글 줄의 가로 배치·마지막 줄 여백(아래 0)을 물려받아 글자가 상자 아래 구석에 붙었다. 가운데에 고르게 */
.brick-latest-posts li.brick-board-empty{display:block;padding:22px 12px;margin:0;text-align:center;font-size:13.5px;border-bottom:0}
.brick-latest-posts a:hover{color:var(--color-primary-text, #b63a2e)}
.brick-latest-posts a{padding:6px 0;color:inherit;text-decoration:none;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.brick-latest-posts time{color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-widget-title{font-size:16px;margin:0 0 4px}
</style>`;

/** 게시판 화면(목록·상세·댓글·글쓰기) 스타일 */
const BOARD_PAGE_CSS = `
<style>
.brick-board{margin:20px 0}
.brick-board-head{display:flex;align-items:baseline;gap:10px;padding-bottom:6px}
.brick-board-head h1,.brick-board-head h2{margin:0;font-size:23px;letter-spacing:-0.6px;font-weight:800}
.brick-board-head h2 a{color:inherit;text-decoration:none;display:inline-flex;align-items:center;min-height:44px}
.brick-board-head h2 a:hover{color:var(--color-primary-text, #b63a2e)}
.brick-board-total{color:var(--color-muted, #6c6c7a);font-size:13px}
.brick-board-desc{color:var(--color-text-soft, #45454f);font-size:14px;margin:10px 0}
.brick-cat-nav{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}
.brick-cat-nav a{padding:5px 12px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 16px);text-decoration:none;color:inherit;font-size:13px}
.brick-cat-nav a.is-active{background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border-color:transparent}
.brick-board-table{width:100%;border-collapse:collapse;font-size:14px}
.brick-board-table th{padding:10px 8px;border-bottom:1px solid var(--color-line, #e4e4ea);color:var(--color-text-soft, #45454f);font-weight:600;font-size:13px}
.brick-board-table td{padding:11px 8px;border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-board-table a{color:inherit;text-decoration:none}
.brick-board-table a:hover{text-decoration:underline}
.brick-board-table .brick-ico{width:14px;height:14px;vertical-align:-2px;color:var(--color-muted, #6c6c7a)}
.brick-notice{background:var(--color-bg-soft, #f6f6f9)}
.brick-notice .brick-c-num{color:var(--color-primary,#d0402c);font-weight:700;font-size:12px}
.brick-c-num{width:52px;text-align:center;color:var(--color-muted, #6c6c7a);font-size:12px}
.brick-c-author{width:110px;color:var(--color-text-soft, #45454f)}
.brick-c-date{width:60px;color:var(--color-muted, #6c6c7a);font-size:13px;text-align:center}
.brick-c-view{width:56px;color:var(--color-muted, #6c6c7a);font-size:13px;text-align:center}
.brick-cat{display:inline-block;padding:1px 7px;margin-right:5px;background:var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 10px);font-size:11.5px;color:var(--color-text-soft, #45454f)}
.brick-reply-mark{color:var(--color-muted, #6c6c7a);margin-right:4px;margin-left:calc((var(--d,1) - 1) * 14px)}
.brick-clip,.brick-lock{font-size:12px;margin-left:3px}
.brick-board-search{display:flex;gap:6px;margin-top:22px;align-items:center;flex-wrap:wrap;justify-content:center}
.brick-board-search select,.brick-board-search input{padding:0 12px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px)}
/* 선택·입력·버튼의 높이를 하나로 — 여백만 정하면 테마의 기본값이 칸마다 달리 먹어 38·44·34px 로 들쭉날쭉했다 */
.brick-board-search select,.brick-board-search input,.brick-board-search button{box-sizing:border-box;height:42px;margin:0;font-size:14px;line-height:1}
.brick-board-search button{padding:0 18px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);background:var(--color-bg, #ffffff);color:var(--color-text, #17171c);cursor:pointer}
.brick-board-search button:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
.brick-write-btn{margin-left:auto;padding:9px 20px;background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border-radius:var(--radius, 6px);text-decoration:none;font-weight:600;font-size:14px}
.brick-pager{display:flex;gap:4px;justify-content:center;margin:20px 0;font-size:14px;align-items:center}
.brick-pager a,.brick-pager strong,.brick-pager span{padding:6px 11px;border-radius:var(--radius, 6px);text-decoration:none;color:inherit}
.brick-pager a{border:1px solid var(--color-line, #e4e4ea)}
.brick-pager strong{background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff)}

/* 상세 */
.brick-post-head{border-bottom:1px solid var(--color-line, #e4e4ea);padding-bottom:14px;margin-bottom:18px}
.brick-post-head h1,.brick-post-head h2{margin:6px 0 10px;font-size:24px;line-height:1.4;letter-spacing:-0.6px;font-weight:800}
.brick-post-meta{display:flex;gap:12px;color:var(--color-muted, #6c6c7a);font-size:13px;flex-wrap:wrap}
.brick-edited{color:var(--color-muted, #6c6c7a)}
.brick-post-content{line-height:1.8;padding-bottom:28px;word-break:break-word}
.brick-signature{margin:-12px 0 24px;padding:10px 0 0;border-top:1px dashed var(--color-line, #e4e4ea);font-size:13px;line-height:1.6;color:var(--color-muted, #6b6b76);word-break:break-word}
.brick-post-content img{max-width:100%;height:auto}
.brick-post-content blockquote{margin:14px 0;padding:10px 16px;border-left:3px solid var(--color-line, #e4e4ea);color:var(--color-text-soft, #45454f)}
.brick-post-content pre{background:var(--color-bg-soft, #f6f6f9);padding:12px;border-radius:var(--radius, 6px);overflow-x:auto}
.brick-post-content table{border-collapse:collapse}
.brick-post-content td,.brick-post-content th{border:1px solid var(--color-line, #e4e4ea);padding:6px 10px}
.brick-files{background:var(--color-bg-soft, #f6f6f9);border-radius:var(--radius, 8px);padding:14px 16px;margin-bottom:18px;font-size:14px}
.brick-files ul{margin:8px 0 0;padding-left:18px}
.brick-files li{padding:3px 0}
.brick-file-meta{color:var(--color-muted, #6c6c7a);font-size:12.5px;margin-left:6px}
.brick-file-locked{color:var(--color-muted, #6c6c7a)}
.brick-file-cost{margin:6px 0 4px;font-size:13px;color:var(--color-text-soft, #45454f)}
.brick-paywall .brick-primary:disabled{opacity:.6;cursor:default}
.brick-pass-short{color:var(--color-danger, #c9342f)}
.brick-secret-notice{padding:40px;text-align:center;color:var(--color-text-soft, #45454f);background:var(--color-bg-soft, #f6f6f9);border-radius:var(--radius-lg, 10px)}
.brick-post-foot{display:flex;align-items:center;gap:14px;margin-top:28px;padding-top:16px;border-top:1px solid var(--color-line, #e4e4ea);flex-wrap:wrap}
.brick-vote{display:flex;gap:8px}
.brick-vote button{display:inline-flex;align-items:center;gap:6px;min-height:38px;padding:8px 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 20px);background:var(--color-bg, #ffffff);color:var(--color-text, #17171c);cursor:pointer;font-size:14px}
.brick-vote button:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
.brick-main button[data-reply]{min-height:32px;padding:4px 10px}
.brick-main .brick-author .brick-author-name{min-height:28px;display:inline-flex;align-items:center}
.brick-scrap{padding:8px 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 20px);background:var(--color-bg, #ffffff);cursor:pointer;font-size:14px}
.brick-scrap.is-on{border-color:var(--color-primary,#d0402c);color:var(--color-primary,#d0402c)}
.brick-post-actions{margin-left:auto;display:flex;gap:8px;align-items:center}
.brick-post-actions a,.brick-post-actions button{padding:8px 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);background:var(--color-bg, #ffffff);text-decoration:none;color:inherit;cursor:pointer;font-size:14px}

/* 댓글 */
.brick-comments{margin-top:36px}
.brick-comments h3{font-size:16px;border-bottom:1px solid var(--color-line, #e4e4ea);padding-bottom:10px}
.brick-comment-list{list-style:none;padding:0;margin:0}
.brick-comment{padding:14px 0;border-bottom:1px solid var(--color-line, #e4e4ea);margin-left:calc(var(--d,0) * 26px)}
.brick-comment-head{display:flex;gap:8px;align-items:baseline;font-size:13.5px}
.brick-comment-head time{color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-comment-body{margin-top:5px;font-size:14.5px;line-height:1.7;word-break:break-word}
.brick-hidden{color:var(--color-muted, #6c6c7a)}
.brick-comment-actions{margin-top:6px;display:flex;gap:6px}
.brick-comment-actions button{border:none;background:none;color:var(--color-muted, #6c6c7a);font-size:12.5px;cursor:pointer;padding:2px 4px}
.brick-comment-actions button:hover{color:var(--color-primary,#d0402c)}
.brick-comment-form{margin-top:18px}
.brick-comment-form textarea{width:100%;padding:10px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);box-sizing:border-box;font-family:inherit;font-size:14px}
.brick-comment-submit{display:flex;align-items:center;gap:10px;margin-top:8px;font-size:13.5px}
.brick-comment-submit button[type=submit]{margin-left:auto;padding:9px 22px;background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border:none;border-radius:var(--radius, 6px);cursor:pointer;font-weight:600}
.brick-reply-to{color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-guest-fields{display:flex;gap:8px;margin-bottom:8px}
.brick-guest-fields input{padding:8px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);font-size:14px}

/* 글쓰기 */
.brick-write-form{margin-top:18px}
.brick-field{display:block;margin-bottom:16px;font-size:14px}
.brick-field .brick-label{display:block;margin-bottom:4px}
.brick-field input[type=text],.brick-field input:not([type]),.brick-field input[type=password],.brick-field select{width:100%;padding:10px;margin-top:4px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);box-sizing:border-box;font-size:14px}
.brick-field small{color:var(--color-muted, #6c6c7a);font-weight:400}
.brick-editor{border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);overflow:hidden}
.brick-toolbar{display:flex;gap:2px;padding:6px;background:var(--color-bg-soft, #f6f6f9);border-bottom:1px solid var(--color-line, #e4e4ea);flex-wrap:wrap}
.brick-toolbar button{min-width:32px;height:30px;border:1px solid transparent;background:none;border-radius:var(--radius, 4px);cursor:pointer;font-size:14px}
.brick-toolbar button .brick-ico{width:17px;height:17px;vertical-align:-3px}
.brick-toolbar button:hover{background:var(--color-bg, #ffffff);border-color:var(--color-line, #e4e4ea)}
.brick-sep{width:1px;background:var(--color-line, #e4e4ea);margin:4px 4px}
.brick-editor-body{min-height:260px;padding:14px;outline:none;line-height:1.8;font-size:15px}
.brick-editor-body.is-empty::before{content:attr(data-placeholder);color:var(--color-muted, #6c6c7a)}
.brick-editor-body img{max-width:100%}
.brick-write-options{display:flex;gap:16px;font-size:14px;margin-bottom:12px}
.brick-write-msg{min-height:20px;font-size:14px;margin:6px 0}
.brick-write-actions{display:flex;gap:10px;align-items:center}
.brick-write-actions .brick-primary,.brick-paywall .brick-primary{padding:11px 28px;background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border:none;border-radius:var(--radius, 6px);cursor:pointer;font-weight:700;font-size:15px}
.brick-write-actions a{padding:11px 22px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);text-decoration:none;color:inherit}

/* 캡차 */
${CAPTCHA_WIDGET_CSS}

/* ── 작성자 아바타 · 프로필 카드 ─────────────────── */
.brick-author{display:inline-flex;align-items:center;gap:7px;position:relative}
.brick-avatar{display:inline-grid;place-items:center;border-radius:50%;object-fit:cover;flex:0 0 auto;font-weight:700;color:#fff;
  background:hsl(var(--h,200) 45% 48%);letter-spacing:0;line-height:1}
.brick-avatar-sm{width:22px;height:22px;font-size:11px}
.brick-avatar-md{width:30px;height:30px;font-size:13px}
.brick-avatar-lg{width:48px;height:48px;font-size:20px}
.brick-main .brick-author .brick-author-name,.brick-author .brick-author-name{font:inherit;font-size:inherit;color:inherit;background:none;border:0;border-radius:0;padding:0;cursor:pointer;font-weight:600;text-decoration:none;line-height:inherit}
.brick-main .brick-author .brick-author-name:hover,.brick-author .brick-author-name:hover{color:var(--color-primary-text, #b63a2e);text-decoration:underline;background:none;border:0}
.brick-author span.brick-author-name{cursor:default;font-weight:500}
.brick-profile-more{display:inline-block;margin-top:8px;font-size:13px;color:var(--color-primary,#d0402c);text-decoration:none}
.brick-profile-card{position:absolute;z-index:30;top:calc(100% + 8px);left:0;min-width:240px;padding:14px 16px 12px;border-radius:var(--radius-lg, 14px);
  background:var(--color-bg, #fff);border:1px solid var(--color-line, #e4e4ea);box-shadow:var(--shadow-md, 0 8px 28px rgba(0,0,0,.12));font-size:13.5px}
.brick-profile-intro{margin:10px 0 0;font-size:13.5px;line-height:1.6;white-space:pre-line;word-break:break-word;color:var(--color-text, #17171c);max-height:9.6em;overflow:auto}
.brick-profile-private{margin:10px 0 0;font-size:13px;color:var(--color-muted, #6b6b76)}
.brick-profile-head{display:flex;align-items:center;gap:12px;margin-bottom:10px}
.brick-profile-head strong{display:block;font-size:15px}
.brick-profile-role{font-size:12px;color:var(--color-muted, #6c6c7a)}
.brick-profile-stats{display:flex;gap:16px;margin:0}
.brick-profile-stats div{display:flex;flex-direction:column;gap:2px}
.brick-profile-stats dt{font-size:11.5px;color:var(--color-muted, #6c6c7a)}
.brick-profile-stats dd{margin:0;font-weight:700;font-variant-numeric:tabular-nums}
.brick-main .brick-profile-card .brick-profile-close,.brick-profile-card .brick-profile-close{position:absolute;top:6px;right:8px;border:0;background:none;font-size:18px;line-height:1;color:var(--color-muted, #6c6c7a);cursor:pointer;padding:4px;border-radius:var(--radius, 6px);font-weight:400}
.brick-main .brick-profile-card .brick-profile-close:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c);border:0}
.brick-profile-loading{color:var(--color-muted, #6c6c7a)}
.brick-post-meta .brick-author{margin-right:2px}
/* ── 링크 필드 ─────────────────────────────────── */
.brick-links-field input{display:block;width:100%;margin-top:6px}
.brick-post-extra{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;align-items:baseline;
  padding:12px 14px;margin:6px 0 16px;border:1px solid var(--color-line, #e4e4ea);
  border-radius:var(--radius, 10px);background:var(--color-bg-soft, #f6f6f9);font-size:14px}
.brick-post-extra dt{color:var(--color-muted, #6c6c7a);font-weight:600;font-size:13px;white-space:nowrap}
.brick-post-extra dd{margin:0;word-break:break-word}
/* 폰에서는 이름과 값을 위아래로 — 긴 이름이 값을 한 글자씩 접는다 */
@media (max-width:480px){.brick-post-extra{grid-template-columns:1fr;gap:2px 0}
  .brick-post-extra dd{margin-bottom:8px}}
.brick-post-links{list-style:none;padding:12px 14px;margin:6px 0 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 10px);background:var(--color-bg-soft, #f6f6f9);display:flex;flex-direction:column;gap:6px}
.brick-post-links li{display:flex;align-items:center;gap:8px}.brick-post-links li::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--color-primary, #cf4437)}
.brick-post-links a{word-break:break-all;color:var(--color-primary-text, #b63a2e)}
/* ── 목록 스킨: 갤러리 · 웹진 ─────────────────────── */
.brick-gallery-grid{display:grid;gap:18px;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));margin:14px 0 4px}
.brick-gallery-item{display:flex;flex-direction:column;gap:8px;text-decoration:none;color:inherit;min-width:0}
.brick-gallery-thumb,.brick-webzine-thumb{position:relative;display:block;aspect-ratio:4/3;overflow:hidden;border-radius:var(--radius, 10px);background:var(--color-bg-soft, #f6f6f9);border:1px solid var(--color-line, #e4e4ea)}
.brick-gallery-thumb img,.brick-webzine-thumb img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .35s ease}
.brick-gallery-item:hover .brick-gallery-thumb img,.brick-webzine-item:hover .brick-webzine-thumb img{transform:scale(1.04)}
/* 자리표시 — 아이콘 위, 글자 아래. 절대 배치로 겹치게 두면 글자가 아이콘 위에 얹힌다 */
.brick-thumb-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font-size:12.5px;color:var(--color-muted, #6c6c7a)}
.brick-thumb-empty::before{content:"";width:34px;height:28px;border:2px solid currentColor;border-radius:var(--radius, 5px);opacity:.45}
.brick-gallery-title,.brick-webzine-title{font-weight:600;font-size:14.5px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.brick-gallery-item:hover .brick-gallery-title,.brick-webzine-item:hover .brick-webzine-title{color:var(--color-primary-text, #b63a2e)}
.brick-list-meta{display:flex;gap:10px;font-size:12.5px;color:var(--color-muted, #6c6c7a)}
.brick-list-badge{position:absolute;top:8px;left:8px;background:var(--color-primary, #cf4437);color:var(--color-on-primary, #fff);font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:999px;z-index:1}
.brick-webzine{list-style:none;padding:0;margin:8px 0 4px}
.brick-webzine-item{border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-webzine-item>a{display:grid;grid-template-columns:220px 1fr;gap:20px;padding:18px 0;text-decoration:none;color:inherit;align-items:start}
.brick-webzine-thumb{aspect-ratio:16/10}
.brick-webzine-body{display:flex;flex-direction:column;gap:8px;min-width:0}
.brick-webzine-title{font-size:17px;-webkit-line-clamp:2}
.brick-webzine-excerpt{font-size:14px;line-height:1.6;color:var(--color-text-soft, #45454f);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
@media(max-width:640px){.brick-webzine-item>a{grid-template-columns:120px 1fr;gap:14px;padding:14px 0}.brick-webzine-title{font-size:15px}.brick-webzine-excerpt{display:none}.brick-gallery-grid{grid-template-columns:repeat(2,1fr);gap:12px}}
/* ── 상세: 첨부 이미지 · 공유 · 이전/다음 ─────────── */
.brick-post-images{display:flex;flex-direction:column;gap:14px;margin:8px 0 18px}
.brick-post-images figure{margin:0}
.brick-post-images img{max-width:100%;height:auto;border-radius:var(--radius, 10px);display:block}
.brick-share{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:18px 0 0;padding-top:14px;border-top:1px dashed var(--color-line, #e4e4ea)}
.brick-share-label{font-size:12.5px;color:var(--color-muted, #6c6c7a);margin-right:4px}
.brick-share a,.brick-share button{font:inherit;font-size:13px;padding:6px 12px;border-radius:999px;border:1px solid var(--color-line, #e4e4ea);background:var(--color-bg, #fff);color:var(--color-text-soft, #45454f);text-decoration:none;cursor:pointer}
.brick-share a:hover,.brick-share button:hover{border-color:var(--color-muted, #6c6c7a);color:var(--color-text, #17171c)}
.brick-post-nav{display:grid;gap:10px;margin:26px 0 8px}
.brick-post-nav-item{display:flex;align-items:baseline;gap:14px;padding:12px 14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 10px);text-decoration:none;color:inherit;min-width:0}
.brick-post-nav-item small{flex:0 0 auto;font-size:12px;color:var(--color-muted, #6c6c7a);font-weight:600}
.brick-post-nav-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14.5px}
.brick-post-nav-item:not(.is-empty):hover{border-color:var(--color-line-strong, #d0d0d9);background:var(--color-bg-soft, #f6f6f9)}
.brick-post-nav-item.is-empty{color:var(--color-muted, #6c6c7a)}
.brick-draft-note{font-size:13px;color:var(--color-success, #11795a);margin:6px 0 0}
.brick-draft-note button{font:inherit;font-size:12.5px;margin-left:6px;padding:2px 8px;border-radius:var(--radius, 6px);border:1px solid var(--color-line, #e4e4ea);background:var(--color-bg, #fff);color:var(--color-text-soft, #45454f);cursor:pointer}
@media print{.brick-share,.brick-post-nav,.brick-comments,.brick-post-foot,.brick-files{display:none!important}}
@media(max-width:640px){
  /* 좁은 화면의 표 목록은 줄로 쌓는다: 제목 한 줄, 그 아래 글쓴이 · 날짜 · 조회 — 열을 숨기지 않는다 */
  .brick-board-table thead{display:none}
  .brick-board-table,.brick-board-table tbody,.brick-board-table tr,.brick-board-table td{display:block}
  .brick-board-table tr{padding:11px 0;border-bottom:1px solid var(--color-line, #e4e4ea)}
  .brick-board-table td{padding:0;border:0;text-align:left}
  .brick-board-table td.brick-c-num:empty{display:none}
  .brick-board-table .brick-c-num{display:inline-block;margin:0 6px 2px 0;font-size:12px;font-weight:700;color:var(--color-primary-text, #b63a2e)}
  .brick-board-table .brick-c-title{font-size:15px;line-height:1.45}
  .brick-board-table .brick-c-author,.brick-board-table .brick-c-date,.brick-board-table .brick-c-view{display:inline;width:auto;font-size:12.5px;color:var(--color-muted, #6c6c7a)}
  .brick-board-table .brick-c-author::after,.brick-board-table .brick-c-date::after{content:" · "}
  .brick-board-table .brick-c-view::before{content:attr(data-label) " "}
  .brick-board-table .brick-c-title{margin-bottom:5px}
  .brick-board-head h1,.brick-board-head h2{font-size:20px}
}
</style>`;

/** 게시판 화면 스타일 — 테마가 빌드를 타지 않으므로 블록이 함께 낸다 */
export const BOARD_CSS = `${BOARD_WIDGET_CSS}${BOARD_PAGE_CSS}`;
