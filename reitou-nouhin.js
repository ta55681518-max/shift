/* ============================================================
   串焼KEMURI屋 冷凍在庫 — 納品書から入荷
   ------------------------------------------------------------
   流れ：📷 納品書を撮る → /api/nouhin（api/nouhin.php → Claude）が行を読む
        → 行ごとに «どの在庫商品か» を選ぶ → 登録

   【在庫との紐付け】
   納品書の商品名と在庫の商品名は、たいてい違う
   （例：「アサヒスーパードライ中瓶 12本」→ 在庫「ビール中瓶」）。
   そこで行ごとに在庫の商品を «検索して選ぶ» ようにし、
   一度選んだ組み合わせは覚えて、次から自動で当てる。
     ・覚える単位 … 仕入先 ＋ 納品書の商品名（同じ名前でも仕入先で中身が違うことがあるため）
                    仕入先が違っても、名前だけ一致すれば候補として出す
     ・倍率（×n） … 納品書の1単位で在庫がいくつ増えるか（1ケース＝24本 など）。これも覚える
     ・「在庫に入れない」 … 消耗品や送料など、経費だけのもの。これも覚える

   【テスト版の約束】 NOUHIN_TEST = true のあいだは
     ・保存先は localStorage['kmtest_nouhin_v1'] だけ
     ・本物の在庫（kemuri_reitou_v1）の数は一切動かさない
       （在庫の商品一覧は «選ぶため» に読むだけ）
   本番にするときは NOUHIN_TEST を false にする（2026-12-17 に false にした）。
   false のときは kemuri_nouhin_v1 に記録し、登録した行の数だけ在庫を増やす（入荷の履歴にも残る）。
   ============================================================ */
'use strict';

const NOUHIN_TEST = false;
const NH_KEY = NOUHIN_TEST ? 'kmtest_nouhin_v1' : 'kemuri_nouhin_v1';
const NH_PASS_KEY = 'kemuri_ai_pass';          /* ダッシュボードのAIと同じ合言葉 */
const NH_SKIP = '__skip__';
/* 数の歯止め（レビュー25）：AIの読み間違いや打ち間違いで在庫をこわさないように */
const NH_QTY_MAX = 9999;    /* 1行の数量の上限 */
const NH_MULT_MAX = 1000;   /* 倍率（1単位で在庫がいくつ増えるか）の上限 */
/* 自動で当てた紐付けのうち、人が「これでOK」を押すまで登録させないもの
   ・sug  … 名前が似ているだけの候補
   ・mem2 … 別の仕入先で覚えたもの（同じ名前でも中身や入り数がちがうことがある） */
const NH_NEED_OK = { sug:1, mem2:1 };
function nhNeedsOk(x){ return x.item != null && !!NH_NEED_OK[x.how] && !x.ok; }
function nhQtyOk(v){ const n = Number(v); return isFinite(n) && n >= 0 && n <= NH_QTY_MAX; }
function nhMultOk(v){ const n = Number(v); return isFinite(n) && n > 0 && n <= NH_MULT_MAX; }
const NH_YEN_MAX = 100000000;   /* 単価・金額の上限（1億円。サーバーの YEN_MAX と同じ） */
function nhYenOk(v){ const n = Number(v); return isFinite(n) && n >= 0 && n <= NH_YEN_MAX; }

/* ---------- 計算の見張り（AIの読み間違いに人が気づけるように） ----------
   ・行：数量 × 単価 が 金額 と合わない（1円か1%より大きくずれる）
   ・全体：行の金額の合計が、商品代金計（無ければ 合計−税、または合計）と合わない */
function nhCalcNg(x){
  const q = Number(x.qty) || 0, p = Number(x.price) || 0, a = Number(x.amount) || 0;
  if(!(q > 0 && p > 0 && a > 0)) return false;          /* どれかが書かれていなければ確かめようがない */
  return Math.abs(q * p - a) > Math.max(1, a * 0.01);
}
/* 人が見て確かめる必要がある行（在庫に入れない行は、数が在庫に関わらないので見ない） */
/* 数量・単価・金額のどれかが 0（書かれていない・読めなかった）だと計算で確かめられないので、人に見てもらう（レビュー28） */
function nhZero(x){ return !((Number(x.qty)||0) > 0 && (Number(x.price)||0) > 0 && (Number(x.amount)||0) > 0); }
function nhRowDoubt(x){ return x.item !== NH_SKIP && (!x.sure || nhCalcNg(x) || nhZero(x)); }
function nhNeedsCheck(x){ return nhRowDoubt(x) && !x.checked; }
function nhSum(){ return NH.rows.reduce((s,x)=>s + (Number(x.amount)||0), 0); }
/* 合わなければ «比べた相手の金額»、合えば（または比べる相手が無ければ）0 */
function nhTotalNg(){
  const r = NH.res || {}, sum = nhSum();
  const refs = [Number(r.subtotal)||0, (Number(r.total)||0) - (Number(r.tax)||0), Number(r.total)||0].filter(v=>v > 0);
  if(!refs.length) return 0;
  return refs.some(v=>Math.abs(v - sum) <= 1) ? 0 : refs[0];
}

/* ---------- 保存 ----------
   map      … { 紐付けキー: { item:itemId | '__skip__', mult, label, sup, at } }
   receipts … 登録した納品書 { id, at, sup, date, total, lines:[{name,qty,unit,amount,item,mult,add}] }
*/
function nhLoad(){
  try{
    const d = JSON.parse(localStorage.getItem(NH_KEY) || '{}');
    return { map: d.map || {}, receipts: Array.isArray(d.receipts) ? d.receipts : [] };
  }catch(e){ return { map:{}, receipts:[] }; }
}
function nhSave(d){ try{ localStorage.setItem(NH_KEY, JSON.stringify(d)); return true; }catch(e){ toast('保存できんかった…'); return false; } }

function nhKey(sup, name){ return norm(sup) + '\u0001' + norm(name); }

/* 覚えている紐付けを探す。同じ仕入先が最優先、無ければ名前だけ一致 */
function nhRemembered(store, sup, name){
  const k = nhKey(sup, name);
  /* 名前を直した行の «AIが読んだ名前» で覚えたもの（fromSrc）は、別の商品の読み間違いにも当たりうるので確認が要る（レビュー28） */
  if(store.map[k]) return { m: store.map[k], how: store.map[k].fromSrc ? 'mem2' : 'mem' };
  const tail = '\u0001' + norm(name);
  const ks = Object.keys(store.map).filter(x=>x.slice(-tail.length) === tail);
  if(ks.length) return { m: store.map[ks[0]], how:'mem2' };
  return null;
}

/* 1行の «最初の選択» を決める：覚えている ＞ 同じ名前 ＞ 似ている名前 ＞ 未選択 */
function nhGuess(store, sup, name){
  const r = nhRemembered(store, sup, name);
  if(r){
    const ok = r.m.item === NH_SKIP || item(r.m.item);   /* 在庫から消えた商品なら使わない */
    if(ok) return { item: r.m.item, mult: Number(r.m.mult) || 1, how: r.how };
  }
  const same = itemByName(name);
  if(same) return { item: same.id, mult: 1, how:'same' };
  const sug = suggestItem(name);
  if(sug) return { item: sug.id, mult: 1, how:'sug' };
  return { item: null, mult: 1, how:'' };
}

/* ---------- 画面の状態 ---------- */
let NH = { open:false, step:'shot', err:'', raw:'', res:null, rows:[], sup:'', date:'', pick:-1, q:'', totalOk:false };

function nhOpen(){ NH = { open:true, step:'shot', err:'', raw:'', res:null, rows:[], sup:'', date:'', pick:-1, q:'', totalOk:false }; render(); window.scrollTo(0,0); }
function nhClose(){ NH.open = false; render(); window.scrollTo(0,0); }
function nhPass(){ try{ return localStorage.getItem(NH_PASS_KEY) || ''; }catch(e){ return ''; } }
function nhSetPass(v){
  v = String(v||'').trim(); if(!v) return;
  try{ localStorage.setItem(NH_PASS_KEY, v); }catch(e){}
  toast('合言葉を保存しました'); render();
}
const nhYen = n => '¥' + Math.round(Number(n)||0).toLocaleString('ja-JP');
const nhQ = n => { const x = Math.round((Number(n)||0)*100)/100; return String(x); };

function viewNouhin(){
  let h = '<div class="pad">';
  h += '<button class="btn btn-gray btn-sm" onclick="nhClose()">‹ 入荷にもどる</button>';
  if(NOUHIN_TEST){
    h += '<div class="warn gap"><b>テスト版です。</b>在庫の数は動きません。'
       + '読み取りと紐付けの確認だけを、テスト用の保存場所（kmtest_）に記録します。</div>';
  }

  if(!nhPass()){
    h += '<div class="card gap"><h2>合言葉</h2>'
       + (NH.err ? '<div class="warn gap">'+esc(NH.err)+'</div>' : '')   /* 合言葉が違って消したときに、理由が見えるように */
       + '<div class="muted">ダッシュボードのAIで使っている合言葉を入れてください（この端末に保存）。</div>'
       + '<input class="txt gap" id="nh-pass" type="password" placeholder="合言葉">'
       + '<button class="btn btn-dark gap" onclick="nhSetPass(document.getElementById(\'nh-pass\').value)">合言葉を保存</button></div>';
    return h + '</div>';
  }

  if(NH.step === 'shot' || NH.step === 'loading'){
    h += '<div class="card gap"><h2>📷 納品書を撮る</h2>'
       + '<div class="muted">明るい所で、紙全体が入るように撮ってください。読み取りに10〜30秒かかります。</div>'
       + (NH.step === 'loading'
          ? '<button class="btn btn-primary gap" disabled>読み取り中…（30秒ほどかかることも）</button>'
          : '<button class="btn btn-primary gap" onclick="document.getElementById(\'nhfile\').click()">撮影する／写真を選ぶ</button>')
       + '</div>';
    if(NH.err) h += nhErrBox();
    h += nhMemList();
    return h + '</div>';
  }

  if(NH.step === 'done') return h + nhDoneView() + '</div>';

  /* ---- 紐付け ---- */
  const r = NH.res || {};
  h += '<div class="card gap"><h2>読み取った納品書</h2>'
     + '<label class="lab">仕入先</label><input class="txt" value="'+esc(NH.sup)+'" onchange="nhSup(this.value)" placeholder="仕入先">'
     + '<label class="lab gap" style="display:block">納品日</label><input class="txt" type="date" value="'+esc(NH.date)+'" onchange="NH.date=this.value">'
     + (r.total ? '<div class="muted gap">合計 '+nhYen(r.total)+(r.tax?'（うち税 '+nhYen(r.tax)+'）':'')+'</div>' : '')
     + (r.note ? '<div class="muted">メモ：'+esc(r.note)+'</div>' : '')
     + '</div>';

  /* 行の合計と、納品書の商品代金計の突き合わせ */
  const sum = nhSum(), ref = nhTotalNg();
  if(ref){
    h += '<div class="warn gap"><b>⚠️ 合計が合いません。</b>読み取った行の金額を足すと <b>'+nhYen(sum)+'</b>、'
       + '納品書の商品代金は <b>'+nhYen(ref)+'</b>（差 '+nhYen(Math.abs(ref - sum))+'）。'
       + '読み落とした行や、読み間違えた金額がないか、納品書と見比べてください。'
       + '<br>各行の「✏️ 直す」で直せます。行が足りなければ、いちばん下の「＋ 行を足す」で足してください。'
       + (NH.totalOk
          ? '<div style="margin-top:8px;font-weight:700">✓ 合わないまま進めることにしました</div>'
          : '<button class="btn btn-out btn-sm gap" style="width:auto;padding:6px 14px" onclick="NH.totalOk=true;render()">見比べた。合わないまま進める</button>')
       + '</div>';
  }else if(NH.rows.length){
    h += '<div class="ok-box gap">✓ 行の金額の合計 '+nhYen(sum)+' が、納品書の金額と合っています</div>';
  }

  const unpicked = NH.rows.filter(x=>x.item == null).length;
  const unchecked = NH.rows.filter(nhNeedsOk).length;
  const doubt = NH.rows.filter(nhNeedsCheck).length;
  const noname = NH.rows.filter(x=>!String(x.name||'').trim()).length;
  const undecided = unpicked + unchecked + doubt + noname + (ref && !NH.totalOk ? 1 : 0);
  h += '<div class="muted" style="margin:4px 2px 10px">'
     + '行ごとに «どの在庫か» をタップして選んでください。選んだ組み合わせは次から自動で入ります。'
     + (unpicked ? '<br><b style="color:#d92d20">未選択 '+unpicked+'行</b>' : '')
     + (unchecked ? '<br><b style="color:#c07d00">「これでOK」待ち '+unchecked+'行</b>（候補や、別の仕入先で覚えたものは、見てから押してください）' : '')
     + (doubt ? '<br><b style="color:#c07d00">数字の確認待ち '+doubt+'行</b>（⚠️の行は、納品書と見比べて「✏️ 直す」か「数字は合ってる」を押してください）' : '')
     + (noname ? '<br><b style="color:#d92d20">商品名が空の行 '+noname+'行</b>' : '') + '</div>';

  NH.rows.forEach((x,i)=>{ h += nhRowCard(x,i); });

  h += '<button class="btn btn-out gap" onclick="nhAddRow()">＋ 行を足す（読み落とした商品）</button>';
  h += '<button class="btn btn-primary gap" '+(undecided?'disabled':'')+' onclick="nhCommit()">'
     + (undecided ? 'すべての行を選んで確認すると登録できます' : (NOUHIN_TEST ? '登録する（テスト：在庫は動きません）' : '入荷を登録する'))
     + '</button>'
     + '<button class="btn btn-out gap" onclick="nhOpen()">撮り直す</button>';
  return h + '</div>';
}

function nhErrBox(){
  let h = '<div class="warn gap">' + esc(NH.err);
  if(NH.raw){
    h += '<details style="margin-top:8px"><summary style="cursor:pointer;font-weight:700">AIが返した内容を見る</summary>'
       + '<div style="margin-top:6px;font-size:12px;background:#fff;border-radius:8px;padding:8px;white-space:pre-wrap;word-break:break-all;max-height:200px;overflow:auto">'
       + esc(NH.raw) + '</div></details>';
  }
  return h + '</div>';
}

const NH_HOW = { mem:['覚えた','#0a7a44','#eafaf1'], mem2:['覚えた（別の仕入先）','#0a7a44','#eafaf1'],
                 same:['同じ名前','#3a4d8f','#f4f7ff'], sug:['候補・確認して','#8a6100','#fff8e6'],
                 hand:['選んだ','#e8531f','#fff4ef'] };

function nhRowCard(x, i){
  const it = (x.item != null && x.item !== NH_SKIP) ? item(x.item) : null;
  const how = NH_HOW[x.how];
  let sel;
  if(x.item === NH_SKIP)      sel = '<span style="color:#888">🚫 在庫に入れない（経費のみ）</span>';
  else if(it)                 sel = '📦 '+esc(it.name);
  else                        sel = '<span style="color:#d92d20">在庫の商品を選ぶ</span>';
  const add = it ? nhQ((Number(x.qty)||0) * (Number(x.mult)||1)) : '';
  const calcNg = nhCalcNg(x), doubt = nhRowDoubt(x);
  return '<div class="card" style="'+(x.item==null || nhNeedsCheck(x) ?'border-color:#ffc9bf;background:#fffaf9':'')+'">'
    + '<div style="display:flex;gap:8px;align-items:flex-start">'
    +   '<div style="flex:1;font-size:16px;font-weight:700;line-height:1.35;word-break:break-word">'
    +     (String(x.name||'').trim() ? esc(x.name) : '<span style="color:#d92d20">（商品名が空です）</span>')
    +     (x.sure ? '' : ' <span style="font-size:12px;color:#c07d00">⚠️読み取り不確か</span>')
    +     (x.edited ? ' <span style="font-size:12px;color:#3a4d8f">✏️直した</span>' : '') + '</div>'
    +   '<button class="btn btn-out btn-sm" style="width:auto;padding:5px 10px;flex:none" onclick="nhEditToggle('+i+')">'+(x.editing?'閉じる':'✏️ 直す')+'</button>'
    + '</div>'
    + '<div class="muted">'+nhQ(x.qty)+esc(x.unit||'')
    +   (x.price ? '　@'+nhYen(x.price) : '') + (x.amount?'　'+nhYen(x.amount):'')+'</div>'
    + (calcNg ? '<div style="font-size:13px;color:#c07d00;font-weight:700;margin-top:4px">⚠️ 数量×単価（'+nhYen((Number(x.qty)||0)*(Number(x.price)||0))+'）が金額と合いません</div>' : '')
    + (x.item !== NH_SKIP && nhZero(x) ? '<div style="font-size:13px;color:#c07d00;font-weight:700;margin-top:4px">⚠️ 数量・単価・金額に 0 があります（読めなかったのかも）</div>' : '')
    + (doubt && x.item !== NH_SKIP
        ? (x.checked
            ? '<div style="font-size:12px;color:#0a7a44;font-weight:700;margin-top:4px">✓ 数字は見比べて確認済み</div>'
            : '<button class="btn btn-out btn-sm gap" style="width:auto;padding:6px 14px" onclick="nhCheck('+i+')">納品書と見比べた。数字は合ってる</button>')
        : '')
    + (x.editing ? nhEditBox(x, i) : '')
    + '<button class="btn btn-out gap" style="text-align:left;font-size:16px;padding:13px 14px" onclick="nhPickOpen('+i+')">'
    +   sel + '<span style="float:right;color:#bbb">▾</span></button>'
    + (how && x.item != null ? '<div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span style="font-size:12px;font-weight:700;border-radius:999px;padding:3px 9px;color:'+how[1]+';background:'+how[2]+'">'+how[0]+(x.ok&&NH_NEED_OK[x.how]?' ✓':'')+'</span>'
      + (nhNeedsOk(x) ? '<button class="btn btn-out btn-sm" style="width:auto;padding:6px 14px" onclick="nhOk('+i+')">これでOK</button>' : '')
      + '</div>' : '')
    + (it ? '<div class="gap" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px">'
          +   '<span>1'+esc(x.unit||'単位')+'で在庫</span>'
          +   '<input class="txt" style="width:76px;padding:8px;text-align:center" inputmode="decimal" value="'+nhQ(x.mult)+'" onchange="nhMult('+i+',this.value)">'
          +   '<span>'+esc(it.unit||'個')+'</span>'
          +   '<b style="margin-left:auto;color:#0a7a44">在庫 +'+add+(it.unit&&it.unit!=='個'?esc(it.unit):'')+'</b>'
          + '</div>' : '')
    + '</div>';
}

function nhSup(v){
  NH.sup = String(v||'').trim();
  /* 仕入先が変わると «覚えた紐付け» も変わるので、手で選んでいない行だけ当て直す */
  const store = nhLoad();
  NH.rows.forEach(x=>{ if(x.how !== 'hand'){ const g = nhGuess(store, NH.sup, x.name); x.item = g.item; x.mult = g.mult; x.how = g.how; x.ok = false; } });
  render();
}
function nhMult(i, v){
  const x = NH.rows[i]; if(!x) return;
  const n = num(v);
  if(!nhMultOk(n)){ toast('倍率は 0より大きく '+NH_MULT_MAX+' までの数で入れてください'); render(); return; }
  x.mult = n; render();
}
/* 候補・別の仕入先で覚えた紐付けを、人が見て «これでOK» とする */
function nhOk(i){ const x = NH.rows[i]; if(!x || x.item == null) return; x.ok = true; render(); }
/* ⚠️の行の数字を、人が納品書と見比べて «合ってる» とする */
function nhCheck(i){ const x = NH.rows[i]; if(!x) return; x.checked = true; render(); }

/* ---------- 行をその場で直す・消す・足す ---------- */
function nhEditToggle(i){ const x = NH.rows[i]; if(!x) return; x.editing = !x.editing; render(); }
function nhEditBox(x, i){
  const f = (lab, key, val, mode, w) =>
    '<label style="display:block;font-size:12px;color:#888;margin-top:8px">'+lab+'</label>'
    + '<input class="txt" style="padding:9px'+(w?';width:'+w:'')+'" '+(mode?'inputmode="'+mode+'" ':'')
    + 'value="'+esc(val)+'" onchange="nhEdit('+i+',\''+key+'\',this.value)">';
  return '<div style="margin-top:10px;padding:10px;border-radius:12px;background:#f6f7fb">'
    + f('商品名（納品書のとおりに）', 'name', x.name || '', '', '')
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    +   '<div style="flex:1;min-width:90px">'+f('数量', 'qty', nhQ(x.qty), 'decimal', '')+'</div>'
    +   '<div style="flex:1;min-width:70px">'+f('単位', 'unit', x.unit || '', '', '')+'</div>'
    + '</div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
    +   '<div style="flex:1;min-width:90px">'+f('単価（円）', 'price', nhQ(x.price), 'decimal', '')+'</div>'
    +   '<div style="flex:1;min-width:90px">'+f('金額（円）', 'amount', nhQ(x.amount), 'decimal', '')+'</div>'
    + '</div>'
    + (x.src && x.src !== x.name ? '<div class="muted" style="font-size:12px;margin-top:6px">AIが読んだ名前：'+esc(x.src)+'</div>' : '')
    + '<button class="btn btn-danger btn-sm gap" style="width:auto;padding:6px 14px" onclick="nhDelRow('+i+')">この行を消す</button>'
    + '</div>';
}
function nhEdit(i, key, v){
  const x = NH.rows[i]; if(!x) return;
  if(key === 'name' || key === 'unit'){
    const s = String(v == null ? '' : v).trim().slice(0, key === 'name' ? 80 : 20);
    if(x[key] === s) return;
    x[key] = s;
    if(key === 'name' && x.how !== 'hand'){       /* 名前を直したら、手で選んでいない紐付けは当て直す */
      const g = nhGuess(nhLoad(), NH.sup, s); x.item = g.item; x.mult = nhMultOk(g.mult) ? g.mult : 1; x.how = g.how; x.ok = false;
    }
  }else{
    const n = String(v == null ? '' : v).trim() === '' ? 0 : num(v);
    const okv = key === 'qty' ? nhQtyOk(n) : nhYenOk(n);
    if(!okv){ toast(key === 'qty' ? '数量は 0〜'+NH_QTY_MAX+' の数で入れてください' : '金額は 0〜1億円 の数で入れてください'); render(); return; }
    x[key] = n;
  }
  x.edited = true; x.sure = true; x.checked = false;   /* 人が直した → AIの «不確か» は外し、合わなければもう一度確かめてもらう */
  NH.totalOk = false;                                   /* 行が変わったら、合計の «合わないまま進める» も取り消す（レビュー28） */
  render();
}
function nhDelRow(i){
  const x = NH.rows[i]; if(!x) return;
  if(!confirm('「'+(x.name || '名前なし')+'」の行を消しますか？（在庫には入れません）')) return;
  NH.rows.splice(i, 1); NH.totalOk = false; render();
}
function nhAddRow(){
  NH.rows.push({ name:'', src:'', qty:0, unit:'', price:0, amount:0, sure:true, item:null, mult:1, how:'', ok:false,
                 checked:false, edited:true, editing:true });
  NH.totalOk = false; render();
}

/* ---------- 在庫の商品を選ぶシート ---------- */
function nhPickOpen(i){
  NH.pick = i; NH.q = '';
  const x = NH.rows[i];
  openSheet('<h3>どの在庫ですか？</h3><div class="sh-sub">納品書：'+esc(x.name)+'</div>'
    + '<input class="txt" id="nh-q" placeholder="在庫の商品名で検索" oninput="nhFilter(this.value)" autocomplete="off">'
    + '<div id="nh-list" class="gap"></div>'
    + '<button class="btn btn-gray gap" onclick="closeSheet()">閉じる</button>');
  nhFilter('');
  /* 候補があるときは、その名前で絞った状態から始めない（全部見せた方が選びやすい） */
}
function nhFilter(q){
  NH.q = q;
  const x = NH.rows[NH.pick]; if(!x) return;
  const t = loose(q);
  const sug = suggestItem(x.name);
  let list = DB.items.slice();
  if(t) list = list.filter(it=>loose(it.name).indexOf(t) >= 0 || loose(it.sup||'').indexOf(t) >= 0);
  /* 並び：いま選んでいる → 候補 → 同じ仕入先 → 分類順 */
  const supN = norm(NH.sup);
  const score = it => (it.id === x.item ? 0 : sug && it.id === sug.id ? 1 : (supN && norm(it.sup||'') === supN) ? 2 : 3);
  const order = CATS.map(c=>c.k);
  list.sort((a,b)=> score(a)-score(b) || order.indexOf(a.cat||CAT0)-order.indexOf(b.cat||CAT0));

  let h = '<button class="btn '+(x.item===NH_SKIP?'btn-dark':'btn-out')+'" style="text-align:left;margin-bottom:8px" onclick="nhPick(\''+NH_SKIP+'\')">'
        + '🚫 在庫に入れない（経費のみ）</button>'
        + '<button class="btn btn-out" style="text-align:left;margin-bottom:8px" onclick="nhNewOpen()">＋ 在庫に新しく足す</button>';
  if(!list.length) h += '<div class="muted" style="padding:10px 2px">見つかりません。在庫に無い商品なら、上の「＋ 在庫に新しく足す」で、この場で足せます。</div>';
  list.slice(0, 120).forEach(it=>{
    const on = it.id === x.item, isSug = sug && it.id === sug.id;
    h += '<button class="btn '+(on?'btn-primary':'btn-out')+'" style="text-align:left;margin-bottom:8px;padding:13px 14px" onclick="nhPick('+it.id+')">'
       + catOf(it).ic+' '+esc(it.name)
       + '<span style="float:right;font-size:12px;font-weight:600;opacity:.75">'
       +   (isSug && !on ? '候補　' : '') + esc(it.sup||'') + '</span></button>';
  });
  const el = document.getElementById('nh-list'); if(el) el.innerHTML = h;
}
function nhPick(id){
  const x = NH.rows[NH.pick]; if(!x) return;
  if(id !== NH_SKIP) id = Number(id);
  if(x.item !== id) x.mult = 1;      /* 別の商品にしたら倍率は1から */
  x.item = id; x.how = 'hand'; x.ok = true;
  /* 同じ納品書に同じ名前の行があれば、まとめて揃える（名前が空の行どうしは «同じ» とみなさない） */
  const nm = norm(x.name);
  NH.rows.forEach(y=>{ if(nm && y !== x && y.item == null && norm(y.name) === nm){ y.item = id; y.how = 'hand'; y.ok = true; } });
  closeSheet(); render();
}

/* ---------- 在庫に無い商品を、この場で新しく足す ----------
   読み取った結果を消さずに（設定タブへ行かずに）在庫の商品を1つ足し、その行に結び付ける。
   足し方は設定タブの «商品を追加» と同じ（在庫0・発注ライン3から。数は登録のときに入荷として増える） */
/* 納品書の仕入先を、在庫側の書き方にそろえる（空白や全角・半角の違いだけなら、今ある仕入先の名前を使う。
   そのまま足すと仕入先が2つに分かれ、発注のカードも別になる） */
function nhSupName(){
  const v = String(NH.sup||'').trim().slice(0, 60), n = norm(v);
  if(!n) return '';
  const all = (DB.sups||[]).concat(DB.items.map(it=>it.sup||''));
  return all.indexOf(v) >= 0 ? v : (all.find(s=>norm(s) === n) || v);
}
function nhNewOpen(){
  const x = NH.rows[NH.pick]; if(!x) return;
  const sup = nhSupName();
  NH.newCat = NH.newCat || (DB.last && DB.last.cat) || CAT0;
  const name = String(x.name||'').replace(/\s+/g,' ').trim().slice(0, 40);
  openSheet('<h3>在庫に新しく足す</h3><div class="sh-sub">納品書：'+esc(x.name)+'</div>'
    + '<div class="muted gap">在庫での呼び名にしてOK（短くてわかりやすい名前がおすすめ）</div>'
    + '<input class="txt" id="nh-new-name" maxlength="40" value="'+esc(name)+'" placeholder="商品名">'
    + '<div class="muted gap">分類</div><div class="chips" id="nh-new-cats">'+nhNewCats()+'</div>'
    + '<div class="muted gap">単位</div>'
    + '<input class="txt" id="nh-new-unit" maxlength="10" value="'+esc(String(x.unit||'').trim().slice(0,10) || '個')+'" placeholder="個・袋・kg など">'
    + (sup ? '<div class="muted gap">仕入先：'+esc(sup)+'</div>' : '')
    + '<button class="btn btn-primary gap" onclick="nhNewSave()">在庫に足して、この行に結び付ける</button>'
    + '<button class="btn btn-gray gap" onclick="nhPickOpen(NH.pick)">‹ 選ぶ画面にもどる</button>');
}
function nhNewCats(){
  return CATS.map(c=>'<button class="'+(c.k===NH.newCat?'on':'')+'" onclick="nhNewCat(\''+c.k+'\')">'+c.ic+' '+esc(c.name)+'</button>').join('');
}
function nhNewCat(k){
  if(!CATS.some(c=>c.k===k)) return;
  NH.newCat = k;
  const el = document.getElementById('nh-new-cats'); if(el) el.innerHTML = nhNewCats();
}
function nhNewSave(){
  const x = NH.rows[NH.pick]; if(!x) return;
  const name = String((document.getElementById('nh-new-name')||{}).value||'').replace(/\s+/g,' ').trim().slice(0, 40);
  const unit = String((document.getElementById('nh-new-unit')||{}).value||'').trim().slice(0, 10) || '個';
  if(!name){ toast('商品名を入れてください'); return; }
  /* 同じ名前の在庫がもうあれば、新しく作らずにそれを選ぶ（二重に作らない） */
  const same = DB.items.find(it=>norm(it.name) === norm(name));
  if(same){ toast('「'+same.name+'」はもう在庫にあるので、それを選びました'); nhPick(same.id); return; }
  const catK = CATS.some(c=>c.k===NH.newCat) ? NH.newCat : CAT0;
  /* POSの対応は設定タブで足したときと同じように付ける。ただし、その名前がもう決まっているときは黙って変えない：
     «使わない» になっている → 引くようにするか聞く ／ 別の在庫に結び付いている → 変えずに知らせる */
  const mk = norm(name), old = autoDefault(catK) ? DB.map[mk] : null;
  const oldIt = old && old.item !== '__skip__' ? item(old.item) : null;
  let link = autoDefault(catK) && !oldIt;
  if(old && old.item === '__skip__')
    link = confirm('「'+name+'」は、POSで「使わない」になっています。\n売れたら在庫から引くようにしますか？\n（キャンセルしても、在庫には足します）');
  const sup = nhSupName();
  const id = DB.seq++;
  DB.items.push({ id, name, stock:0, min:3, per:1, cost:0, cat:catK, sup, unit });
  if(link) DB.map[mk] = { item:id, label:name };
  addSup(sup);
  if(!save()) return;      /* 保存できなければ save() が元に戻して理由を出す。シートはそのまま */
  toast('「'+name+'」を在庫に足しました' + (oldIt ? '（売れたときに引くのは、今までどおり「'+oldIt.name+'」）' : ''));
  nhPick(id);
}

/* ---------- 撮影 → 読み取り ---------- */
async function nhOnFile(input){
  const f = input.files && input.files[0]; input.value = '';
  if(!f) return;
  NH.step = 'loading'; NH.err = ''; NH.raw = ''; render();
  let img;
  try{ img = await nhShrink(f); }
  catch(e){ NH.step = 'shot'; NH.err = e && e.message === 'big' ? '写真が大きすぎて送れませんでした。もう少し離れて撮り直してください' : '写真を読み込めませんでした。別の写真でお試しください'; render(); return; }

  let res, j = null;
  try{
    res = await fetch('/api/nouhin', {
      method:'POST',
      headers:{ 'Content-Type':'application/json', 'X-Kemuri-Pass': nhPass() },
      body: JSON.stringify({ image: img, items: DB.items.map(i=>i.name) }),
    });
    try{ j = await res.json(); }catch(e){}
  }catch(e){
    NH.step = 'shot'; NH.err = 'サーバーに繋がりませんでした。通信を確認してください'; render(); return;
  }
  if(!res.ok || !j || j.error){
    NH.step = 'shot';
    NH.err = (j && j.error) || ('エラー（'+res.status+'）');
    if(res.status === 404) NH.err = '読み取りの窓口（/api/nouhin）が見つかりません。サーバーに api/nouhin.php が上がっているか確認してください';
    if(j && j.auth){ try{ localStorage.removeItem(NH_PASS_KEY); }catch(e){} }
    NH.raw = (j && j.raw) || '';
    render(); return;
  }
  nhSetResult(j.result);
}

/* 読み取り結果を画面の行に（テストでダミーを流し込むときもここを通す） */
function nhSetResult(r){
  r = r || {};
  NH.res = r;
  NH.sup = String(r.supplier || '').trim();
  NH.date = r.date || KemuriCore.todayStr();
  const store = nhLoad();
  NH.rows = (r.rows || []).map(x=>{
    const g = nhGuess(store, NH.sup, x.name);
    const qOk = nhQtyOk(x.qty);           /* おかしな数量（マイナス・大きすぎ）は 0 にして «不確か» にする */
    if(!nhMultOk(g.mult)) g.mult = 1;
    const pOk = nhYenOk(x.price), aOk = nhYenOk(x.amount);
    return { name:x.name, src:x.name, qty: qOk ? (Number(x.qty)||0) : 0, unit:x.unit||'',
             price: pOk ? (Number(x.price)||0) : 0, amount: aOk ? (Number(x.amount)||0) : 0,
             sure: x.sure !== false && qOk && pOk && aOk, item:g.item, mult:g.mult, how:g.how, ok:false,
             checked:false, edited:false, editing:false };
  });
  NH.totalOk = false;
  if(!NH.rows.length){ NH.step = 'shot'; NH.err = '商品の行が読み取れませんでした。もう少し近づいて撮り直してください'; render(); return; }
  NH.step = 'match'; render(); window.scrollTo(0,0);
}

/* 長辺2200pxのJPEGに縮める（Claude はこのくらいまで縮めずに読めるので、細かい字がつぶれにくい） */
function nhShrink(file){
  return new Promise((ok, ng)=>{
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = ()=>{
      const LIMIT = 4500000;   /* サーバーの上限5MBより下 */
      const draw = (max)=>{
        const s = Math.min(1, max / Math.max(im.width, im.height));
        const c = document.createElement('canvas');
        c.width = Math.round(im.width * s); c.height = Math.round(im.height * s);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        return c;
      };
      /* 細かい写真で大きくなりすぎたら、画質を落とし、それでもだめなら大きさも縮めて送れる大きさにする（レビュー30・31） */
      let d = '';
      for(const max of [2200, 1800, 1400, 1000]){
        const c = draw(max);
        for(const q of [0.85, 0.7, 0.55]){ d = c.toDataURL('image/jpeg', q); if(d.length < LIMIT) break; }
        if(d.length < LIMIT) break;
      }
      URL.revokeObjectURL(url);
      if(d.length >= LIMIT){ ng(new Error('big')); return; }
      ok(d);
    };
    im.onerror = ()=>{ URL.revokeObjectURL(url); ng(new Error('img')); };
    im.src = url;
  });
}

/* ---------- 登録 ---------- */
function nhCommit(){
  if(NH.step === 'done') return;               /* 登録ボタンの2度押しで、在庫を二重に足さない（レビュー32） */
  if(NH.rows.some(x=>x.item == null || nhNeedsOk(x) || nhNeedsCheck(x) || !String(x.name||'').trim())) return;
  if(nhTotalNg() && !NH.totalOk) return;      /* 合計が合わないのを、人が見比べるまで登録しない */
  /* 登録の直前にもう一度、数を確かめる。1行でもおかしければ何も保存しない */
  const bad = NH.rows.find(x=>(x.item !== NH_SKIP && (!nhQtyOk(x.qty) || !nhMultOk(x.mult) || !isFinite(Number(x.qty) * Number(x.mult))))
                              || !nhYenOk(x.price) || !nhYenOk(x.amount));
  if(bad){ toast('「'+bad.name+'」の数か倍率がおかしいので、登録しませんでした'); render(); return; }
  const store = nhLoad(), at = nowISO();
  const lines = NH.rows.map(x=>{
    const it = x.item !== NH_SKIP ? item(x.item) : null;
    /* 紐付けを覚える（仕入先＋納品書の商品名）。名前を手で直した行は、AIが読んだ名前でも覚える
       （次も同じように読み間違えたとき、自動で当たるように） */
    const m = { item:x.item, mult:Number(x.mult)||1, label:x.name, sup:NH.sup, at };
    store.map[nhKey(NH.sup, x.name)] = m;
    if(x.src && norm(x.src) !== norm(x.name)) store.map[nhKey(NH.sup, x.src)] = Object.assign({}, m, { label: x.src + ' → ' + x.name, fromSrc: true });
    return { name:x.name, src:x.src || '', qty:x.qty, unit:x.unit, price:x.price, amount:x.amount, edited: !!x.edited,
             item:x.item, itemName: it ? it.name : '', mult:Number(x.mult)||1,
             add: it ? q1(x.qty * (Number(x.mult)||1)) : 0 };
  });
  const r = NH.res || {};
  const sum = lines.reduce((s,l)=>s+(Number(l.amount)||0), 0);

  /* 先に在庫を増やして保存する。保存できなかったとき（別のタブで変更された・見るだけの画面・容量不足など）は
     save() が理由を出して画面を保存ずみの中身に戻すので、ここで止める。納品書の記録・紐付けも残さない（レビュー32） */
  if(!NOUHIN_TEST){
    lines.forEach(l=>{ const it = l.add > 0 ? item(l.item) : null;
      if(it){ move(it, it.stock + l.add, '入荷（納品書）'); fillPending(it.id, l.add); } });
    if(!save()) return;
  }
  store.receipts.unshift({ id: Date.now(), at, sup:NH.sup, date:NH.date, total: r.total || sum, tax: r.tax || 0, lines, test: NOUHIN_TEST });
  if(store.receipts.length > 200) store.receipts.length = 200;
  const kept = nhSave(store);
  NH.done = lines; NH.step = 'done'; render(); window.scrollTo(0,0);
  toast(NOUHIN_TEST ? '記録しました（テスト）'
        : kept ? '入荷を登録しました' : '在庫は増やしました（納品書の記録だけ残せませんでした）');
}

function nhDoneView(){
  const lines = NH.done || [];
  let h = '<div class="ok-box gap">'+(NOUHIN_TEST ? '<b>テストとして記録しました。</b>本番なら次のように在庫が増えます。'
                                               : '<b>入荷を登録しました。</b>')+'</div>';
  h += '<div class="card gap"><h2>'+esc(NH.sup||'仕入先なし')+'　'+esc(NH.date||'')+'</h2>';
  lines.forEach(l=>{
    const it = l.add > 0 ? item(l.item) : null;
    h += '<div class="orow"><div class="ob"><b>'+esc(l.name)+'</b>'
       + '<small class="muted">'+(it ? '→ 📦 '+esc(it.name)+'　<b style="color:#0a7a44">+'+nhQ(l.add)+'</b>'
                                     : '→ 在庫に入れない') + '</small></div></div>';
  });
  h += '</div><button class="btn btn-primary gap" onclick="nhOpen()">次の納品書を撮る</button>'
     + '<button class="btn btn-out gap" onclick="nhClose()">入荷にもどる</button>';
  return h;
}

/* ---------- 覚えた紐付けの一覧（間違えて覚えたら消せるように） ---------- */
let NH_MEMKEYS = [];   /* 一覧に出した順のキー。✕ボタンは «何番目か» だけを持つ（名前に ' があっても壊れないように。レビュー28） */
function nhMemList(){
  const store = nhLoad(), ks = Object.keys(store.map);
  NH_MEMKEYS = [];
  if(!ks.length) return '';
  let h = '<details class="card gap"><summary style="font-weight:700;cursor:pointer">覚えた紐付け（'+ks.length+'件）</summary>'
        + '<div class="muted gap">間違って覚えたものは✕で消せます。次の読み取りで選び直してください。</div>';
  ks.sort((a,b)=>a.localeCompare(b,'ja')).forEach((k, n)=>{
    NH_MEMKEYS.push(k);
    const m = store.map[k], it = m.item !== NH_SKIP ? item(m.item) : null;
    h += '<div class="orow"><div class="ob"><b>'+esc(m.label||'')+'</b>'
       + '<small class="muted">'+esc(m.sup||'仕入先なし')+' → '
       + (m.item === NH_SKIP ? '在庫に入れない' : it ? esc(it.name)+(Number(m.mult)!==1?'（×'+nhQ(m.mult)+'）':'') : '（消えた商品）')
       + '</small></div><button class="btn btn-danger btn-sm" onclick="nhForgetAt('+n+')">✕</button></div>';
  });
  return h + '</details>';
}
function nhForgetAt(n){ const k = NH_MEMKEYS[n]; if(typeof k === 'string') nhForget(k); }
function nhForget(k){
  const store = nhLoad(); delete store.map[k]; nhSave(store); render(); toast('紐付けを消しました');
}
