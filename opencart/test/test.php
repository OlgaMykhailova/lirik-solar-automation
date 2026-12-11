<?php
// Тести lirik-price-sync.php через HTTP. Викликається з run.sh:
//   php test.php <назва> <url|proxy:url> <http-url> <каталог сайту> <база> <префікс> <версія OC> <мова>
list(, $title, $base, $plainBase, $siteDir, $dbName, $prefix, $ocVersion, $lang) = $argv;
$token = getenv('LPS_TOKEN');
$viaProxy = strpos($base, 'proxy:') === 0;
if ($viaProxy) $base = substr($base, 6);
$url = $base . '/lirik-price-sync.php';

list($dbHost, $dbPort) = explode(':', getenv('LPS_DB'));
$pdo = new PDO("mysql:host=$dbHost;port=$dbPort;dbname=$dbName;charset=utf8mb4", 'root', getenv('LPS_DBPW'), array(PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC));

$passed = 0;
echo "\n== $title ==\n";

function check($cond, $name, $detail = '') {
    global $passed;
    if (!$cond) { fwrite(STDERR, "  FAIL: $name " . (is_string($detail) ? $detail : json_encode($detail, JSON_UNESCAPED_UNICODE)) . "\n"); exit(1); }
    $passed++;
    echo "  ok  $name\n";
}

function call($method, $body = null, $opts = array()) {
    global $url, $token, $viaProxy;
    $target = isset($opts['url']) ? $opts['url'] : $url;
    if (!empty($opts['query'])) $target .= '?' . $opts['query'];
    $headers = array();
    $auth = array_key_exists('auth', $opts) ? $opts['auth'] : 'Bearer ' . $token;
    if ($auth !== null) $headers[] = 'Authorization: ' . $auth;
    if (!empty($opts['headers'])) $headers = array_merge($headers, $opts['headers']);
    if ($viaProxy && empty($opts['noproxy'])) $headers[] = 'X-Forwarded-Proto: https';
    $ch = curl_init($target);
    curl_setopt_array($ch, array(
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_SSL_VERIFYPEER => false, // самопідписаний сертифікат тестового контейнера
        CURLOPT_SSL_VERIFYHOST => 0,
        CURLOPT_TIMEOUT => 60,
    ));
    if ($body !== null) {
        $headers[] = 'Content-Type: application/json';
        curl_setopt($ch, CURLOPT_POSTFIELDS, is_string($body) ? $body : json_encode($body));
    }
    curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
    $raw = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return array($status, json_decode($raw, true), $raw);
}

function product($id) {
    global $pdo, $prefix;
    $st = $pdo->prepare("SELECT price, quantity, stock_status_id, date_modified FROM {$prefix}product WHERE product_id = ?");
    $st->execute(array($id));
    return $st->fetch();
}

// --- Транспорт і авторизація ---
list($s) = call('GET', null, array('url' => $plainBase . '/lirik-price-sync.php', 'noproxy' => true));
check($s === 403, 'HTTP без TLS → 403', $s);
list($s) = call('GET', null, array('auth' => null));
check($s === 401, 'без токена → 401', $s);
list($s) = call('GET', null, array('auth' => 'Bearer ' . str_repeat('a', 64)));
check($s === 401, 'чужий токен → 401', $s);
list($s) = call('GET', null, array('auth' => $token));
check($s === 401, 'токен без «Bearer» → 401', $s);
list($s) = call('GET', null, array('auth' => null, 'headers' => array('X-Lirik-Token: ' . $token)));
check($s === 200, 'запасний заголовок X-Lirik-Token → 200', $s);
list($s) = call('GET', null, array('auth' => 'Basic ' . base64_encode('user:pass'), 'headers' => array('X-Lirik-Token: ' . $token)));
check($s === 200, 'Basic auth у Authorization + X-Lirik-Token → 200', $s);
list($s) = call('GET', null, array('auth' => 'Bearer ' . str_repeat('a', 64), 'headers' => array('X-Lirik-Token: ' . $token)));
check($s === 401, 'чужий Bearer не підміняється X-Lirik-Token → 401', $s);
list($s, $j) = call('GET', null, array('url' => $base . '/lirik-price-sync-unconfigured.php'));
check($s === 503 && strpos($j['error'], 'not configured') === 0, 'токен не вписано → 503', $j);
list($s) = call('PUT', '[]');
check($s === 405, 'PUT → 405', $s);

// --- GET ---
list($s, $j) = call('GET');
check($s === 200 && $j['ok'] === true, 'GET → 200');
check($j['opencart_version'] === $ocVersion, "версія OpenCart = $ocVersion", $j['opencart_version']);
check($j['base_currency'] === 'USD', 'базова валюта USD', $j['base_currency']);
check($j['language'] === $lang, "мова назв = $lang", $j['language']);
check(count($j['products']) >= 10, 'товари: ' . count($j['products']));
$p0 = $j['products'][0];
foreach (array('product_id', 'sku', 'model', 'name', 'manufacturer', 'price', 'quantity', 'stock_status_id', 'status', 'specials', 'discounts') as $k) {
    if (!array_key_exists($k, $p0)) check(false, "поле товару $k");
}
check(true, 'усі поля товару на місці');
check(is_int($p0['product_id']) && is_float($p0['price']), 'типи product_id/price');
if ($lang === 'uk-ua') {
    check(strpos($p0['name'], 'UA ') === 0 && strpos($p0['name'], '"тест"') !== false, 'назва українською, HTML-сутності розкодовано', $p0['name']);
    check(strpos($p0['sku'], 'ART-') === 0, 'артикул sku', $p0['sku']);
}
$codes = array_map(function ($c) { return $c['code']; }, $j['currencies']);
check(in_array('USD', $codes) && in_array('EUR', $codes), 'курси валют', $codes);
check(count($j['stock_statuses']) >= 4, 'довідник статусів наявності');
check($j['out_of_stock_status_id'] === 5, 'статус «Немає в наявності» знайдено автоматично (5)', $j['out_of_stock_status_id']);
check($j['cache_dir_found'] === true, 'каталог кешу знайдено');
$withSpecials = array_filter($j['products'], function ($p) { return $p['specials'] > 0 || $p['discounts'] > 0; });
check(count($withSpecials) > 0, 'лічильник спеццін/знижок');

// Тестові товари: перші чотири активні.
$ids = array();
foreach ($j['products'] as $p) if (count($ids) < 4 && $p['price'] > 0) $ids[] = $p['product_id'];
list($A, $B, $C, $D) = $ids;
$before = array();
foreach ($ids as $id) $before[$id] = product($id);

// --- Валідація: будь-яка помилка → нічого не змінено ---
$bad = array(
    'ціна 0' => array(array('product_id' => $A, 'price' => 555.5), array('product_id' => $B, 'price' => 0)),
    'від’ємна ціна' => array(array('product_id' => $A, 'price' => -1)),
    'ціна рядком' => array(array('product_id' => $A, 'price' => '100')),
    'дубль product_id' => array(array('product_id' => $A, 'price' => 1), array('product_id' => $A, 'price' => 2)),
    'немає дії' => array(array('product_id' => $A)),
    'out_of_stock=false' => array(array('product_id' => $A, 'out_of_stock' => false)),
    'out_of_stock + quantity' => array(array('product_id' => $A, 'out_of_stock' => true, 'quantity' => 5)),
    'невідомий статус' => array(array('product_id' => $A, 'stock_status_id' => 9999)),
    'дробова кількість' => array(array('product_id' => $A, 'quantity' => 1.5)),
    'product_id 0' => array(array('product_id' => 0, 'price' => 1)),
);
foreach ($bad as $name => $body) {
    list($s, $r) = call('POST', $body);
    check($s === 422 && $r['ok'] === false && !empty($r['errors']), "422: $name", array($s, $r));
}
check(product($A) == $before[$A], 'після помилок товар не змінено');
list($s, $r) = call('POST', array(array('product_id' => $B, 'price' => round($before[$B]['price'] * 1.2, 2)), array('product_id' => $A, 'price' => round($before[$A]['price'] * 10, 2))));
check($s === 422 && strpos($r['errors'][0], 'more than 3x') !== false, '422: ціна ×10 (запобіжник)', array($s, $r));
list($s, $r) = call('POST', array(array('product_id' => $A, 'price' => round($before[$A]['price'] / 10, 2))));
check($s === 422, '422: ціна ÷10 (запобіжник)', array($s, $r));
check(product($A) == $before[$A] && product($B) == $before[$B], 'після запобіжника нічого не змінено');
list($s) = call('POST', '{not json');
check($s === 400, 'не JSON → 400', $s);
list($s) = call('POST', '[]');
check($s === 400, 'порожній масив → 400', $s);
list($s) = call('POST', '{"product_id": 1, "price": 2}');
check($s === 400, 'об’єкт замість масиву → 400', $s);
$many = array();
for ($i = 1; $i <= 2001; $i++) $many[] = array('product_id' => $i, 'price' => 1);
list($s) = call('POST', $many);
check($s === 413, '2001 позиція → 413', $s);

// --- dry_run ---
$newPrice = round($before[$A]['price'] + 11.1111, 4);
list($s, $r) = call('POST', array(array('product_id' => $A, 'price' => $newPrice)), array('query' => 'dry_run=1'));
check($s === 200 && $r['dry_run'] === true && $r['updated_count'] === 1, 'dry_run показує зміну', $r);
check(product($A) == $before[$A], 'dry_run нічого не записав');

// --- Реальне оновлення ---
$cacheDir = "$siteDir/system/storage/cache/";
@mkdir($cacheDir, 0777, true);
file_put_contents($cacheDir . 'cache.product.bestseller.1.5.9999999999', '[]');
file_put_contents($cacheDir . 'cache.product.special.1.5.9999999999', '[]');
file_put_contents($cacheDir . 'cache.currency.9999999999', '[]');
chmod($cacheDir . 'cache.product.bestseller.1.5.9999999999', 0666);
chmod($cacheDir . 'cache.product.special.1.5.9999999999', 0666);
sleep(1);

$body = array('items' => array(
    array('product_id' => $A, 'price' => $newPrice),
    array('product_id' => $B, 'out_of_stock' => true),
    array('product_id' => $C, 'quantity' => 7, 'stock_status_id' => 7, 'price' => $priceC = round($before[$C]['price'] * 0.8, 2)),
    array('product_id' => $D, 'price' => (float)$before[$D]['price']),
    array('product_id' => 987654, 'price' => 10),
));
list($s, $r) = call('POST', $body);
check($s === 200 && $r['ok'] && !$r['dry_run'], 'POST → 200', array($s, $r));
check($r['updated_count'] === 3, '3 товари оновлено', $r);
check($r['transactional'] === ($ocVersion[0] === '4'), $r['transactional'] ? 'InnoDB: транзакція' : 'MyISAM: блокування таблиці', $r['transactional']);
check($r['unchanged'] === array($D), 'незмінна ціна → unchanged', $r['unchanged']);
check($r['not_found'] === array(987654), 'неіснуючий товар → not_found', $r['not_found']);
check(abs($r['updated'][0]['price']['old'] - $before[$A]['price']) < 0.0001 && $r['updated'][0]['price']['new'] == $newPrice, 'у відповіді стара/нова ціна', $r['updated'][0]);

$a = product($A); $b = product($B); $c = product($C); $d = product($D);
check(abs($a['price'] - $newPrice) < 0.00005, "ціна A = $newPrice", $a);
check($a['quantity'] == $before[$A]['quantity'] && $a['stock_status_id'] == $before[$A]['stock_status_id'], 'у A змінилась лише ціна');
check($a['date_modified'] !== $before[$A]['date_modified'], 'date_modified оновлено');
check($b['quantity'] == 0 && $b['stock_status_id'] == 5 && $b['price'] == $before[$B]['price'], 'B: немає в наявності, ціна та сама', $b);
check($c['quantity'] == 7 && $c['stock_status_id'] == 7 && abs($c['price'] - $priceC) < 0.00005, 'C: кількість, статус і ціна', $c);
check($d == $before[$D], 'D не чіпали (навіть date_modified)');
check($r['cache']['deleted'] >= 2, 'кеш товарів видалено', $r['cache']);
check(!file_exists($cacheDir . 'cache.product.bestseller.1.5.9999999999') && file_exists($cacheDir . 'cache.currency.9999999999'), 'видалено лише cache.product*');
@unlink($cacheDir . 'cache.currency.9999999999');

list($s, $j2) = call('GET');
foreach ($j2['products'] as $p) if ($p['product_id'] === $A) check(abs($p['price'] - $newPrice) < 0.00005, 'GET бачить нову ціну');

$log = @file_get_contents("$siteDir/system/storage/logs/lirik-price-sync.log");
check($log && strpos($log, 'POST items=5 updated=3') !== false && strpos($log, 'AUTH FAIL') !== false && strpos($log, 'CHANGES [{"product_id":' . $A . ',"price":{"old":') !== false && strpos($log, 'PRICE GUARD') !== false, 'журнал lirik-price-sync.log');

// Повернути як було, щоб наступний прогін стартував з того ж стану.
$restore = array();
foreach ($before as $id => $row) $restore[] = array('product_id' => $id, 'price' => (float)$row['price'], 'quantity' => (int)$row['quantity'], 'stock_status_id' => (int)$row['stock_status_id']);
list($s, $r) = call('POST', $restore);
check($s === 200, 'відновлення початкових значень');

// 2000 позицій за раз — у межах ліміту, одна транзакція.
$all = array();
foreach ($j2['products'] as $p) $all[] = $p['price'] > 0 ? array('product_id' => $p['product_id'], 'price' => $p['price']) : array('product_id' => $p['product_id'], 'quantity' => $p['quantity']);
while (count($all) < 2000) $all[] = array('product_id' => 1000000 + count($all), 'price' => 1);
$t = microtime(true);
list($s, $r) = call('POST', $all);
check($s === 200 && count($r['not_found']) === 2000 - count($j2['products']), sprintf('2000 позицій за %.2f с', microtime(true) - $t), array($s, isset($r['error']) ? $r : ''));

echo "  $passed перевірок пройдено\n";
