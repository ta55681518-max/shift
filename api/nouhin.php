<?php
/* ============================================================
   串焼KEMURI屋 納品書の読み取り（サーバー側・Xserver版）  /api/nouhin
   ------------------------------------------------------------
   ブラウザから納品書の写真（JPEG、縮小ずみ）を受け取り、
   AI（Claude か OpenAI）に渡して «仕入先・日付・商品の行» をJSONで返す。
   config.php に anthropic_api_key があれば Claude、無ければ今までどおり OpenAI を使う。
   （gpt-4o でも読み間違いが多かったので Claude に切り替える・2026-12-17）

   【なぜこうするか】
   ・AIのキーは公開フォルダの外（kemuri-private/config.php）にしか無い
   ・合言葉（kemuri_pass）はダッシュボードのAIと同じもの
   ・指示文はサーバー側で固定。ブラウザから自由な文章は送れない
   ・在庫の商品名の一覧は «ヒント» として渡すだけ。どの在庫に結ぶかは画面で人が決める
   ・このPHPは何も保存しない（写真もサーバーに残さない）

   【設定】kemuriya-shuri.com/kemuri-private/config.php（/api/ai と共通）
     kemuri_pass       … 必須
     anthropic_api_key … Claude を使うときに必要（console.anthropic.com で作るキー）。これがあれば Claude を使う
     openai_api_key    … anthropic_api_key が無いときに使う（/api/ai と共通）
     nouhin_provider   … 任意。'openai' と書くと、Claude のキーがあっても OpenAI を使う（戻したいとき用）
     nouhin_model      … 任意。モデルを変えたいとき。無ければ Claude は claude-haiku-5-5、OpenAI は gpt-4o
                         （精度が足りなければ 'claude-sonnet-5-5'（1枚3〜4円）に上げられる）
                         （/api/ai の openai_model は見ない。gpt-4o-mini では精度が足りなかったため）
   ============================================================ */
declare(strict_types=1);
require __DIR__ . '/_common.php';

const DEFAULT_MODEL_OPENAI = 'gpt-4o';           /* 1枚 2〜3円ほど */
const DEFAULT_MODEL_CLAUDE = 'claude-haiku-5-5'; /* いちばん安い Claude。1枚 0.3円ほど（Opus は1枚10〜15円で高すぎたため・2026-12-17） */
const MAX_BODY = 5 * 1024 * 1024;   /* 写真込みで約5MB（画面側で長辺2200pxに縮めるので、ふつうは2MB未満） */
const MAX_OUT_TOKENS = 4000;        /* OpenAI 用 */
const MAX_OUT_TOKENS_CLAUDE = 16000; /* Claude は «考える» 分もこの中に入るので多めに */
const ANTHROPIC_VERSION = '2026-10-21';
const QTY_MAX = 9999;              /* 1行の数量の上限（画面側の NH_QTY_MAX と同じ） */
const YEN_MAX = 100000000;         /* 金額の上限（1億円）。これを超える・マイナスは読み間違いとして 0 にする */

function nh_str($v): string { return is_scalar($v) ? (string)$v : ''; }
function nh_cut(string $s, int $n): string { return mb_substr($s, 0, $n, 'UTF-8'); }
function nh_num($v): float {
  $s = preg_replace('/[,円¥\s]/u', '', nh_str($v));
  if (!is_numeric($s)) return 0.0;
  $n = (float)$s;
  return is_finite($n) ? $n : 0.0;
}
/* 0〜上限に入っていなければ null（読み間違いとして扱う） */
function nh_range(float $n, float $max): ?float { return ($n >= 0 && $n <= $max) ? $n : null; }
function nh_strip_fence(string $t): string {
  $s = trim($t);
  if (preg_match('/^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/u', $s, $m)) $s = trim($m[1]);
  if ($s === '' || $s[0] !== '{') {
    $i = strpos($s, '{'); $j = strrpos($s, '}');
    if ($i !== false && $j !== false && $j > $i) $s = substr($s, $i, $j - $i + 1);
  }
  return $s;
}

/* Claude の «決まった形のJSONで返す» 機能に渡す形。これに合わない返事は来ない */
function nh_schema(): array {
  $row = ['type' => 'object', 'additionalProperties' => false,
    'required' => ['name', 'qty', 'unit', 'price', 'amount', 'sure'],
    'properties' => ['name' => ['type' => 'string'], 'qty' => ['type' => 'number'], 'unit' => ['type' => 'string'],
      'price' => ['type' => 'number'], 'amount' => ['type' => 'number'], 'sure' => ['type' => 'boolean']]];
  return ['type' => 'object', 'additionalProperties' => false,
    'required' => ['supplier', 'date', 'rows', 'subtotal', 'tax', 'total', 'note'],
    'properties' => ['supplier' => ['type' => 'string'], 'date' => ['type' => 'string'],
      'rows' => ['type' => 'array', 'items' => $row],
      'subtotal' => ['type' => 'number'], 'tax' => ['type' => 'number'], 'total' => ['type' => 'number'],
      'note' => ['type' => 'string']]];
}

/* AIに送る。返すのは [返事の文字, 使ったモデル, 入力の量, 出力の量]。だめなときは kemuri_json で終わる */
function nh_post(string $url, array $headers, array $body, string $who): array {
  $ch = curl_init($url);
  curl_setopt_array($ch, [
    CURLOPT_POST => true, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 150, CURLOPT_CONNECTTIMEOUT => 10,
    CURLOPT_HTTPHEADER => array_merge(['Content-Type: application/json'], $headers),
    CURLOPT_POSTFIELDS => json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
  ]);
  $text = curl_exec($ch);
  $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
  curl_close($ch);
  if ($text === false) kemuri_json(502, ['error' => $who . 'に繋がりませんでした。少し待ってもう一度お試しください']);
  return [$status, $text];
}

function nh_call_claude(string $key, string $model, string $prompt, string $mime, string $b64): array {
  $body = [
    'model' => $model,
    'max_tokens' => MAX_OUT_TOKENS_CLAUDE,
    'thinking' => ['type' => 'adaptive'],
    /* 読み間違いを減らすのが目的なので、ていねいに見てもらう（high）。形は nh_schema() に固定 */
    'output_config' => ['effort' => 'high', 'format' => ['type' => 'json_schema', 'schema' => nh_schema()]],
    'system' => $prompt,
    'messages' => [['role' => 'user', 'content' => [
      ['type' => 'image', 'source' => ['type' => 'base64', 'media_type' => $mime, 'data' => $b64]],
      ['type' => 'text', 'text' => 'この納品書を読み取って、指定のJSONで返してください。'],
    ]]],
  ];
  $headers = ['x-api-key: ' . $key, 'anthropic-version: ' . ANTHROPIC_VERSION];
  /* 万一AIの安全確認で断られたときは、サーバー側で別のモデルが代わりに読む。
     Haiku にはこの仕組みが無いので、Opus / Sonnet / Fable のときだけ付ける */
  if (preg_match('/^claude-(opus|sonnet|fable)-/', $model)) {
    $body['fallbacks'] = 'default';
    $headers[] = 'anthropic-beta: server-side-fallback-2026-07-01';
  }
  [$status, $text] = nh_post('https://api.anthropic.com/v1/messages', $headers, $body, 'Claude');
  if ($status < 200 || $status >= 300) {
    $j = json_decode($text, true);
    $type = is_array($j) ? nh_str($j['error']['type'] ?? '') : '';
    $detail = is_array($j) ? nh_str($j['error']['message'] ?? '') : nh_cut($text, 200);
    $msg = $status === 401 ? 'Claudeのキーが正しくないようです。config.php の anthropic_api_key を確認してください'
      : ($status === 402 || $type === 'billing_error' || preg_match('/credit balance/i', $detail) ? 'Claudeの残高が足りません。console.anthropic.com でクレジットを追加してください'
      : ($status === 429 ? 'Claudeが混み合っているか、使える上限に達しました。少し待ってもう一度お試しください'
      : ($status === 529 || $status >= 500 ? 'Claudeが混み合っています。少し待ってもう一度お試しください'
      : ($status === 404 ? 'モデル「' . $model . '」が使えませんでした。config.php の nouhin_model で別のモデルを指定できます'
      : 'Claudeからエラーが返りました'))));
    kemuri_json(502, ['error' => $msg, 'status' => $status, 'detail' => nh_cut($detail, 300), 'model' => $model]);
  }
  $data = json_decode($text, true);
  if (!is_array($data)) kemuri_json(502, ['error' => 'Claudeの返事を読み取れませんでした']);
  $stop = nh_str($data['stop_reason'] ?? '');
  if ($stop === 'refusal') kemuri_json(502, ['error' => 'Claudeがこの写真の読み取りを断りました。撮り直してお試しください']);
  if ($stop === 'max_tokens') kemuri_json(502, ['error' => '行が多すぎて、AIの返事が途中で切れました。納品書を半分ずつ撮ってお試しください']);
  $out = '';
  foreach ((is_array($data['content'] ?? null) ? $data['content'] : []) as $b) {
    if (is_array($b) && ($b['type'] ?? '') === 'text') $out .= nh_str($b['text'] ?? '');   /* 考えた中身（thinking）は使わない */
  }
  if ($out === '') kemuri_json(502, ['error' => 'AIから中身が返りませんでした（' . ($stop ?: '理由不明') . '）']);
  $u = $data['usage'] ?? [];
  return [$out, nh_str($data['model'] ?? '') ?: $model, (int)($u['input_tokens'] ?? 0), (int)($u['output_tokens'] ?? 0)];
}

function nh_call_openai(string $key, string $model, string $prompt, string $img): array {
  $body = [
    'model' => $model,
    'max_tokens' => MAX_OUT_TOKENS,
    'temperature' => 0,
    'response_format' => ['type' => 'json_object'],
    'messages' => [
      ['role' => 'system', 'content' => $prompt],
      ['role' => 'user', 'content' => [
        ['type' => 'text', 'text' => 'この納品書を読み取って、指定のJSONで返してください。'],
        ['type' => 'image_url', 'image_url' => ['url' => $img, 'detail' => 'high']],
      ]],
    ],
  ];
  [$status, $text] = nh_post('https://api.openai.com/v1/chat/completions', ['Authorization: Bearer ' . $key], $body, 'OpenAI');
  if ($status < 200 || $status >= 300) {
    $j = json_decode($text, true);
    $detail = is_array($j) ? nh_str($j['error']['message'] ?? '') : nh_cut($text, 200);
    $msg = $status === 401 ? 'OpenAIのキーが正しくないようです。config.php の openai_api_key を確認してください'
      : ($status === 429 && preg_match('/quota|billing|insufficient/i', $detail) ? 'OpenAIの残高が足りません。platform.openai.com でクレジットを追加してください'
      : ($status === 429 ? 'OpenAIが混み合っています。少し待ってもう一度お試しください'
      : ($status === 404 || preg_match('/model/i', $detail) ? 'モデル「' . $model . '」が使えませんでした。config.php の nouhin_model で別のモデルを指定できます'
      : 'OpenAIからエラーが返りました')));
    kemuri_json(502, ['error' => $msg, 'status' => $status, 'detail' => nh_cut($detail, 300), 'model' => $model]);
  }
  $data = json_decode($text, true);
  if (!is_array($data)) kemuri_json(502, ['error' => 'OpenAIの返事を読み取れませんでした']);
  $choice = $data['choices'][0] ?? [];
  $finish = nh_str($choice['finish_reason'] ?? '');
  $content = $choice['message']['content'] ?? null;
  if (!is_string($content) || $content === '') kemuri_json(502, ['error' => 'AIから中身が返りませんでした（' . ($finish ?: '理由不明') . '）']);
  if ($finish === 'length') kemuri_json(502, ['error' => '行が多すぎて、AIの返事が途中で切れました。納品書を半分ずつ撮ってお試しください']);
  $u = $data['usage'] ?? [];
  return [$content, nh_str($data['model'] ?? '') ?: $model, (int)($u['prompt_tokens'] ?? 0), (int)($u['completion_tokens'] ?? 0)];
}

function nh_prompt(array $known): string {
  $lines = [
    'あなたは沖縄の串焼き居酒屋「串焼KEMURI屋」の仕入れを手伝うアシスタントです。',
    '写真は仕入先からの納品書（または請求書・レシート）です。書かれている内容を読み取ってください。',
    '出力は必ず次のJSONだけ（説明文は付けない）：',
    '{"supplier":"仕入先名","date":"YYYY-MM-DD","rows":[{"name":"商品名","qty":数値,"unit":"単位","price":数値,"amount":数値,"sure":true/false}],',
    ' "subtotal":数値,"tax":数値,"total":数値,"note":"気づいたこと"}',
    '・name … 納品書に書かれている商品名をそのまま（略さない・言い換えない）',
    '・qty … 数量。読めなければ 0',
    '・unit … 本 / 袋 / kg / ケース / 個 など。書かれていなければ ""',
    '・price … 単価（円）。書かれていなければ 0',
    '・amount … その行の金額（円）。書かれていなければ 0',
    '・sure … 数字までハッキリ読めれば true、かすれ・推測が入れば false',
    '・合計・小計・消費税・値引き・送料の行は rows に入れず、subtotal / tax / total に入れる（無ければ 0）',
    '  subtotal は «商品代金計»（税抜の商品の合計）、tax は消費税の合計、total は税込の合計金額',
    '・date … 納品日。年が無ければ今年（' . date('Y') . '年）として補う。読めなければ ""',
    '・数字は与えられた写真からだけ読む。勝手に作らない',
    '・写真が納品書でない、または読めないときは rows を空配列にして、note に理由を書く',
    '',
    '【読み方の決まり（とても大事）】',
    '・表は上から1行ずつ読む。行番号（1,2,3…）が書かれていれば、その番号の行を1つの rows にする。行を飛ばさない・まとめない・入れ替えない',
    '・1つの行の qty・price・amount は、必ずその商品名と «同じ高さ（同じ枠の中）» にある数字だけから取る。上や下の行の数字を使わない',
    '・2段に分かれて書かれた商品名（例：1段目「キス開き25尾550g」2段目「ベトナム/ネシア」）は、1つの name にまとめる',
    '・読んだら必ず確かめる：qty × price が amount とほぼ同じになるか（端数の四捨五入の差は可）。合わなければ、その行を見直し、それでも合わなければ sure を false にする',
    '・rows の amount を全部足したものが subtotal（商品代金計）と合うか確かめる。合わなければ、読み落とし・読み間違いの行がないか見直し、それでも合わなければ note に「行の合計が商品代金計と合わない」と書く',
    '・かすれた字・薄い字は、似た別の言葉に置き換えない（例：「ミニトマト」を「ミートトマト」にしない）。自信がなければ見えたとおりに書いて sure を false にする',
    '・納品書に無い商品名を作らない。下の在庫の商品名の一覧は «参考» で、そこから名前を借りてこないこと',
  ];
  if ($known) $lines[] = '・参考：お店の在庫の商品名は次のとおり。商品名は納品書の表記のまま書くこと（在庫名に書き換えない・ここから名前を作らない）：' . implode('、', $known);
  return implode("\n", $lines);
}

/* ---------- 本体 ---------- */
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'OPTIONS') { http_response_code(204); exit; }
if ($method !== 'POST') kemuri_json(405, ['error' => 'POSTで呼んでください']);

$cfg = kemuri_config();
$akey = trim(nh_str($cfg['anthropic_api_key'] ?? ''));
$okey = trim(nh_str($cfg['openai_api_key'] ?? ''));
$useClaude = $akey !== '' && strtolower(trim(nh_str($cfg['nouhin_provider'] ?? ''))) !== 'openai';
$pass = trim(nh_str($cfg['kemuri_pass'] ?? ''));
$SETUP = 'Xserverのファイルマネージャで kemuriya-shuri.com/kemuri-private/config.php を確認してください。';
if ($pass === '') kemuri_json(500, ['error' => 'サーバーに合言葉（kemuri_pass）が設定されていません。' . $SETUP, 'setup' => true]);
if (!$useClaude && $okey === '') kemuri_json(500, ['error' => 'サーバーにAIのキー（anthropic_api_key か openai_api_key）が設定されていません。' . $SETUP, 'setup' => true]);

$given = trim(nh_str($_SERVER['HTTP_X_KEMURI_PASS'] ?? ''));
if (!hash_equals($pass, $given)) kemuri_json(401, ['error' => '合言葉が違います。ダッシュボードの設定で入れた合言葉を確認してください', 'auth' => true]);

$raw = file_get_contents('php://input') ?: '';
if (strlen($raw) > MAX_BODY) kemuri_json(413, ['error' => '写真が大きすぎます。もう一度撮り直してください']);
if (kemuri_rate_limited('nouhin', 10, 60)) kemuri_json(429, ['error' => '短い時間に呼びすぎです。1分ほど待ってからもう一度お願いします']);

$req = json_decode($raw === '' ? '{}' : $raw, true);
if (!is_array($req)) kemuri_json(400, ['error' => '送られた内容を読み取れませんでした']);

$img = nh_str($req['image'] ?? '');
if (!preg_match('#^data:image/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$#', $img, $m)
    || base64_decode($m[2], true) === false) {
  kemuri_json(400, ['error' => '写真の形式が読めませんでした（JPEG/PNGで撮ってください）']);
}
$known = [];
foreach ((is_array($req['items'] ?? null) ? $req['items'] : []) as $s) {
  $s = trim(nh_cut(nh_str($s), 40));
  if ($s !== '') $known[] = $s;
  if (count($known) >= 300) break;
}

$model = trim(nh_str($cfg['nouhin_model'] ?? '')) ?: ($useClaude ? DEFAULT_MODEL_CLAUDE : DEFAULT_MODEL_OPENAI);
@set_time_limit(180);   /* Claude は考える分だけ時間がかかることがある */
[$content, $usedModel, $inTok, $outTok] = $useClaude
  ? nh_call_claude($akey, $model, nh_prompt($known), 'image/' . $m[1], $m[2])
  : nh_call_openai($okey, $model, nh_prompt($known), $img);

$result = json_decode(nh_strip_fence($content), true);
if (!is_array($result)) kemuri_json(502, ['error' => 'AIの返事が期待した形ではありませんでした', 'raw' => nh_cut($content, 400)]);

$rows = [];
foreach ((is_array($result['rows'] ?? null) ? $result['rows'] : []) as $r) {
  if (!is_array($r)) continue;
  $name = trim(nh_cut(nh_str($r['name'] ?? ''), 80));
  if ($name === '') continue;
  $qty = nh_range(nh_num($r['qty'] ?? 0), QTY_MAX);
  $price = nh_range(nh_num($r['price'] ?? 0), YEN_MAX);
  $amount = nh_range(nh_num($r['amount'] ?? 0), YEN_MAX);
  $rows[] = [
    'name' => $name,
    'qty' => $qty ?? 0.0, 'unit' => trim(nh_cut(nh_str($r['unit'] ?? ''), 20)),
    'price' => $price ?? 0.0, 'amount' => $amount ?? 0.0,
    /* おかしな数が混じっていたら «不確か» にして、人に見てもらう */
    'sure' => !(($r['sure'] ?? true) === false) && $qty !== null && $price !== null && $amount !== null,
  ];
  if (count($rows) >= 100) break;
}
$date = nh_str($result['date'] ?? '');
kemuri_json(200, [
  'ok' => true,
  'result' => [
    'supplier' => trim(nh_cut(nh_str($result['supplier'] ?? ''), 60)),
    'date' => preg_match('/^\d{4}-\d{2}-\d{2}$/', $date) ? $date : '',
    'rows' => $rows,
    'subtotal' => nh_range(nh_num($result['subtotal'] ?? 0), YEN_MAX) ?? 0.0,
    'tax' => nh_range(nh_num($result['tax'] ?? 0), YEN_MAX) ?? 0.0,
    'total' => nh_range(nh_num($result['total'] ?? 0), YEN_MAX) ?? 0.0,
    'note' => nh_cut(trim(nh_str($result['note'] ?? '')), 300),
  ],
  'model' => $usedModel,
  'usage' => ['in' => $inTok, 'out' => $outTok],
]);
