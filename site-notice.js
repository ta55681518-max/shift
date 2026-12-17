/* ============================================================
   串焼KEMURI屋  古いURL用のお知らせ  site-notice.js
   ------------------------------------------------------------
   引っ越しの歴史
   　① GitHub Pages（ta55681518-max.github.io）→ Netlify（comfy-khapse-8a3cae.netlify.app）
   　② 2026-11-19：冷凍在庫・売上原価 を Netlify → Xserver（kanri.kemuriya-shuri.com）
   　　串焼き在庫（休止中）も、再開するときは Xserver 側を使う。
   　③ シフト希望・オードブルご予約・発注 も Xserver へ（シフトの1月分しめきり 2026-12-26 の後に切り替え）。

   データは «ブラウザ × URL» ごとに別なので、URLが違えば中身も別。
   古いURLで入力すると、新しいほうには入らない。

   ■ 自動で飛ばすページ（JUMP：シフト希望・オードブルご予約）を古いURLで開いたとき
   　端末に保存しているデータが無く、送り先（Google）も新旧で同じなので、
   　読み込みの最初に新しいURLへそのまま送る（?… と #… も付けたまま）。

   ■ 引っ越したページ（MOVED）を古いURL（Netlify・GitHub Pages）で開いたとき
   　・«#pos=…» つき（POSの取り込みボタンから来た）なら、読み取られる前に
   　　新しいURLへそのまま送る。古いほうの在庫を動かさないため。
   　　→ そのため、このファイルはアプリ本体より先に読み込む（<head>）。
   　・どちらの場合も、本体が動き出す前に «保存の空振り・通信止め» で凍らせる（freeze）。
   　　覆いは読み込みの最後に出るので、それまでに本体の起動処理が書いたり送ったりしないように。
   　・それ以外は、画面全体を「引っ越しました」の案内で覆って、入力できなくする。
   　　データは消さない。念のため «控えを書き出す» ボタンだけ残す
   　　（古いアイコンに入力してしまったときに、あとで取り出せるように）。
   　　発注だけは、発注アプリの «💾 取り込む» にそのまま貼れる形で «発注データをコピー» する。

   ■ それ以外のページを GitHub Pages で開いたとき
   　上に赤い帯を出して、新しいほう（Xserver）へ案内する（自動では飛ばさない）。

   ■ Netlify で、それ以外のページ → 何もしない。
   ============================================================ */
(function () {
  'use strict';
  var NETLIFY_HOST = 'comfy-khapse-8a3cae.netlify.app';
  var XSERVER_HOST = 'kanri.kemuriya-shuri.com';
  /* 串焼き在庫は 2026-11 時点で休止中。データは移していないが、再開するときは
     新しいほう（新しい冷凍在庫の売上を見て減る）を使うので、古いほうは止める。 */
  var MOVED = { 'reitou.html': 1, 'dashboard.html': 1, 'kushiyaki.html': 1, 'hacchu.html': 1 };
  /* 端末にデータを持たないページ。古いURLで開いたら、新しいURLへそのまま送る */
  var JUMP = { 'index.html': 1, 'order.html': 1 };
  var HACCHU_KEY = 'kemuri_hacchu_v1';   // 発注アプリの保存場所（hacchu.html の LS_KEY と同じ）

  var host = (location.hostname || '').toLowerCase();
  var onGithub = host.indexOf('github.io') >= 0;
  var onNetlify = host === NETLIFY_HOST || host.slice(-(NETLIFY_HOST.length + 2)) === '--' + NETLIFY_HOST;
  if (!onGithub && !onNetlify) return;      // 新しいURL・テスト・手元の確認用では出さない

  /* ページ名をそろえる。Netlify・GitHub Pages は «.html» を省いた /reitou でも同じページを配るので、
     小文字にして、拡張子が無ければ «.html» を足す。«/» で終わるとき（/shift/ など）は index.html。 */
  var page = (location.pathname.split('/').pop() || 'index.html');
  try { page = decodeURIComponent(page); } catch (e) { /* そのまま */ }
  page = page.toLowerCase();
  if (page.indexOf('.') < 0) page += '.html';
  var moved = !!MOVED[page];

  /* シフト希望・オードブルご予約：新しいURLへそのまま送る。
     シフト（index.html）は、新しいほうの入口（https://kanri.kemuriya-shuri.com/）へ送る。 */
  if (JUMP[page]) {
    window.__kemuriMoving = 1;
    location.replace('https://' + XSERVER_HOST + '/' + (page === 'index.html' ? '' : page)
      + location.search + location.hash);
    return;
  }
  if (!moved && !onGithub) return;          // Netlify の、それ以外のページ

  /* 引っ越したページは、本体が動き出す前（このファイルは <head> で読まれる）に凍らせる。
     ・ブラウザへの保存（書く・消す）を空振りにする。読むのはできる（控えの書き出しに使う）
     ・外への通信（fetch・XMLHttpRequest・sendBeacon）を止める（串焼きの共有・AI窓口など）
     ・POSの取り込み（#pos=…）を本体に読ませない印を立てる
     本体の起動処理（POS出数の自動反映・開いたときの手入れ・共有の同期）が覆いより先に
     走っても、古いほうのデータは変わらず、古い場所からは何も送られない。 */
  if (moved) freeze();
  function freeze() {
    window.__kemuriMoving = 1;
    window.__kemuriFrozen = 1;
    var noop = function () {};
    try {
      if (window.Storage && Storage.prototype) {
        Storage.prototype.setItem = noop;
        Storage.prototype.removeItem = noop;
        Storage.prototype.clear = noop;
      }
    } catch (e) {}
    try {
      window.fetch = function () { return Promise.reject(new TypeError('引っ越したページなので通信しません')); };
    } catch (e) {}
    try {
      if (window.XMLHttpRequest) {
        XMLHttpRequest.prototype.open = function () { throw new Error('引っ越したページなので通信しません'); };
        XMLHttpRequest.prototype.send = function () { throw new Error('引っ越したページなので通信しません'); };
      }
    } catch (e) {}
    try { if (navigator.sendBeacon) navigator.sendBeacon = function () { return false; }; } catch (e) {}
  }

  /* 新しいほうはすべて Xserver（Netlify はこのあと止める） */
  var NEW_HOST = XSERVER_HOST;
  function newUrl(hash) {
    return 'https://' + NEW_HOST + '/' + page + location.search + (hash || '');
  }

  /* POSの取り込みボタンから来た（#pos=…）ときは、読み取られる前に送る */
  var hash = location.hash || '';
  if (/[#&]pos=/.test(hash)) {
    /* 飛ぶ前に本体が読み取ってしまわないよう印をつける。
       location.replace のあとも、実際に移るまでページの読み込みは続くため。 */
    window.__kemuriMoving = 1;
    location.replace(newUrl(hash));
    return;
  }

  var FONT = 'font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif';

  /* ---- まだ引っ越していないページ（GitHub Pages）：今までどおりの赤い帯 ---- */
  function showBar() {
    if (document.getElementById('kemuri-old-site')) return;
    var bar = document.createElement('div');
    bar.id = 'kemuri-old-site';
    bar.setAttribute('style', [
      'position:sticky', 'top:0', 'z-index:99999',
      'background:#b3261e', 'color:#fff',
      'padding:calc(12px + env(safe-area-inset-top)) 14px 12px',
      'font-size:15px', 'line-height:1.6', 'font-weight:700', FONT,
      'box-shadow:0 2px 8px rgba(0,0,0,.2)'
    ].join(';'));
    bar.innerHTML =
      '⚠️ これは<u>古いほう</u>のアプリです<br>'
      + '<span style="font-weight:400;font-size:13px">'
      + 'ここで入力しても、新しいほうには入りません。</span>'
      + '<a id="kemuri-old-link" style="display:block;margin-top:10px;background:#fff;color:#b3261e;'
      + 'text-align:center;text-decoration:none;border-radius:12px;padding:13px;font-size:16px;'
      + 'font-weight:700">新しいほうを開く →</a>';
    /* 行き先（URLの ?… #… を含む）は HTML の文字につながず、リンクの部品に直接入れる（変な文字が入っても崩れないように） */
    bar.querySelector('#kemuri-old-link').href = newUrl(location.hash);
    var b = document.body;
    if (b) b.insertBefore(bar, b.firstChild);
  }

  /* ---- 引っ越したページ：画面全体を覆って入力できなくする ---- */
  function saveBackup(btn, msg) {
    var B = window.KemuriBackup;
    if (!B) {
      msg.textContent = 'このページでは書き出せません。古いほうの「冷凍在庫」のページを開いて、'
        + '同じボタンを押してください（串焼きのデータも一緒に入ります）。';
      return;
    }
    var name = B.filename().replace(/^kemuri-backup-/, 'kemuri-backup-OLD-');
    var text = B.text();
    var blob = new Blob([text], { type: 'application/json' });
    var done = function () { msg.textContent = '書き出しました（' + name + '）。消さずに取っておいてください。'; };
    try {
      var file = (typeof File === 'function') ? new File([blob], name, { type: 'application/json' }) : null;
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: name }).then(done, function (e) {
          if (e && e.name === 'AbortError') return;
          msg.textContent = '書き出せませんでした。';
        });
        return;
      }
    } catch (e) { /* 下の方法で続ける */ }
    try {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
      done();
    } catch (e) { msg.textContent = '書き出せませんでした。'; }
  }

  /* 発注：古いほうの発注データを、発注アプリの «💾 取り込む» にそのまま貼れる形にする。
     読むだけ（保存はしない）。形は hacchu.html の exportText() と同じ。 */
  function hacchuText() {
    var raw = null;
    try { raw = localStorage.getItem(HACCHU_KEY); } catch (e) { return { err: 'この端末の発注データが読めませんでした。' }; }
    if (raw == null) return { err: 'この端末の古いほうには、発注データがありません。' };
    var data;
    try { data = JSON.parse(raw); } catch (e) { return { err: '発注データが壊れていて読めませんでした（データは消していません）。' }; }
    var d = new Date(), p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    var saved = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    return { text: JSON.stringify({ app: 'kemuri_hacchu', ver: 1, saved: saved, data: data }) };
  }
  function copyHacchu(box, msg) {
    var r = hacchuText();
    if (r.err) { msg.textContent = r.err; return; }
    box.value = r.text;
    box.style.display = 'block';
    var ok = function () { msg.textContent = 'コピーしました。新しいほうの発注アプリで、右上の💾 → 枠に貼り付け →「取り込む」を押してください。'; };
    var ng = function () {
      try { box.focus(); box.select(); if (document.execCommand('copy')) { ok(); return; } } catch (e) {}
      msg.textContent = '自動でコピーできませんでした。下の枠の中を長押しして、全部選んでコピーしてください。';
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(r.text).then(ok, ng); return; }
    } catch (e) {}
    ng();
  }

  function showCover() {
    if (document.getElementById('kemuri-moved')) return;
    var isHacchu = page === 'hacchu.html';
    var cover = document.createElement('div');
    cover.id = 'kemuri-moved';
    cover.setAttribute('role', 'dialog');
    cover.setAttribute('aria-modal', 'true');
    cover.setAttribute('style', [
      'position:fixed', 'inset:0', 'z-index:2147483647',
      'background:#fff8f0', 'color:#3a2a1e', 'overflow:auto',
      'padding:calc(28px + env(safe-area-inset-top)) 20px calc(28px + env(safe-area-inset-bottom))',
      'box-sizing:border-box', 'line-height:1.7', FONT
    ].join(';'));
    cover.innerHTML =
      '<div style="max-width:440px;margin:0 auto">'
      + '<div style="font-size:44px;text-align:center">🚚</div>'
      + '<h1 style="font-size:22px;margin:6px 0 14px;text-align:center;color:#b3261e">このアプリは引っ越しました</h1>'
      + '<p style="font-size:15px;margin:0 0 10px">ここは<b>古いほう</b>です。ここでは入力できません。</p>'
      + '<p style="font-size:15px;margin:0 0 18px">これからは <b>新しいほう</b>（' + XSERVER_HOST + '）を使ってください。'
      + 'ホーム画面のアイコンも、新しいほうのアイコンを使ってください。</p>'
      + '<a id="kemuri-moved-link" style="display:block;background:#b3261e;color:#fff;text-align:center;'
      + 'text-decoration:none;border-radius:14px;padding:16px;font-size:17px;font-weight:700">新しいほうを開く →</a>'
      + '<div style="margin-top:34px;padding-top:16px;border-top:1px solid #e3d3c3;font-size:13px;color:#7a6656">'
      + (isHacchu
        ? '<p style="margin:0 0 8px">商品や履歴を、まだ新しいほうに移していないときは、下のボタンでコピーして、'
          + '新しいほうの発注アプリの <b>💾</b> に貼り付けて「取り込む」を押してください。ここのデータは消えません。</p>'
          + '<button type="button" id="kemuri-moved-backup" style="width:100%;padding:12px;border-radius:12px;'
          + 'border:1px solid #b9a594;background:#fff;color:#5a4636;font-size:14px">発注データをコピーする</button>'
          + '<textarea id="kemuri-moved-text" readonly style="display:none;width:100%;box-sizing:border-box;margin-top:8px;'
          + 'height:90px;font-size:11px;border:1px solid #d9c7b6;border-radius:10px;padding:8px"></textarea>'
        : '<p style="margin:0 0 8px">引っ越しのあとに、まちがえてここに入力してしまったときだけ、'
          + '下のボタンで控えを書き出して、店長に渡してください。ここのデータは消えません。</p>'
          + '<button type="button" id="kemuri-moved-backup" style="width:100%;padding:12px;border-radius:12px;'
          + 'border:1px solid #b9a594;background:#fff;color:#5a4636;font-size:14px">控えを書き出す</button>')
      + '<p id="kemuri-moved-msg" style="margin:8px 0 0;min-height:1.5em"></p>'
      + '</div></div>';
    /* 行き先（URLの ?… #… を含む）は HTML の文字につながず、リンクの部品に直接入れる（変な文字が入っても崩れないように） */
    cover.querySelector('#kemuri-moved-link').href = newUrl(location.hash);
    document.body.appendChild(cover);
    document.documentElement.style.overflow = 'hidden';
    document.getElementById('kemuri-moved-backup').addEventListener('click', function () {
      var msg = document.getElementById('kemuri-moved-msg');
      if (isHacchu) copyHacchu(document.getElementById('kemuri-moved-text'), msg);
      else saveBackup(this, msg);
    });
    /* 本体のキー操作（入力欄への打ち込みなど）も届かないようにする */
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
    document.addEventListener('focusin', function (e) {
      if (!cover.contains(e.target) && e.target && e.target.blur) e.target.blur();
    }, true);
  }

  var show = moved ? showCover : showBar;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show);
  else show();
})();
