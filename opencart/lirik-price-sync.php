<?php
/**
 * lirik-price-sync.php — ендпоінт оновлення цін і наявності для liriksolar.com (OpenCart 2.x / 3.x / 4.x).
 *
 * Окремий файл: не модуль і не правка ядра, оновлення OpenCart його не зачіпають.
 * Кладеться в корінь сайту поруч із config.php. Читає з config.php лише параметри БД і шлях до кешу.
 *
 *   GET  → JSON: товари, курси валют, статуси наявності, базова валюта, версія OpenCart.
 *   POST → JSON-масив змін (див. нижче). Спершу перевіряються всі позиції: якщо хоч одна некоректна,
 *          не змінюється нічого. Далі — одна транзакція (InnoDB) або блокування таблиці (MyISAM, OC 2.x/3.x).
 *
 * Змінює ТІЛЬКИ таблицю product, поля: price, quantity, stock_status_id, date_modified.
 *
 * Формат POST (тіло — JSON, до 2000 позицій):
 *   [ {"product_id": 42, "price": 512.5},
 *     {"product_id": 43, "out_of_stock": true},
 *     {"product_id": 44, "quantity": 10, "stock_status_id": 7} ]
 * або {"items": [...]} . Параметр ?dry_run=1 — усе перевірити й показати, що змінилося б, нічого не записуючи.
 *   price            — нова ціна в базовій валюті магазину, > 0;
 *   out_of_stock     — true: quantity = 0 і stock_status_id = статус «Немає в наявності»;
 *   quantity         — нова кількість (ціле, 0…1 000 000);
 *   stock_status_id  — статус, що показується при quantity <= 0 (має існувати в stock_status).
 *
 * Захист: лише HTTPS, заголовок «Authorization: Bearer <токен>» (або X-Lirik-Token), порівняння через hash_equals;
 * ціну не можна змінити більш ніж у LPS_MAX_PRICE_RATIO раза за один запит; кожна зміна пишеться в журнал.
 * Сумісність: PHP 5.6 … 8.4, MySQL / MariaDB.
 */

// ===== Налаштування (вписує розробник сайту) ===================================================

// Токен доступу: довгий випадковий рядок (не менше 32 символів), який вам передасть замовник.
define('LPS_TOKEN', 'ВСТАВТЕ_ТОКЕН_СЮДИ');

// Шлях до config.php магазину. За замовчуванням — той самий каталог, що й цей файл.
define('LPS_CONFIG', __DIR__ . '/config.php');

// ID статусу «Немає в наявності». 0 — визначити автоматично за назвою статусу.
define('LPS_OUT_OF_STOCK_STATUS_ID', 0);

// Запобіжник: нова ціна має бути не менша за стару / N і не більша за стару × N.
// Захищає від помилки в прайсі й від підміни цін, якщо токен колись потрапить у чужі руки.
// Товари з поточною ціною 0 не обмежуються. 0 — вимкнути запобіжник.
define('LPS_MAX_PRICE_RATIO', 3);

// =================================================================================================

// Попередження PHP не показуються у відповіді (у них можуть бути шляхи до файлів сервера).
@ini_set('display_errors', '0');

define('LPS_VERSION', '1.1.0');
define('LPS_MAX_ITEMS', 2000);
define('LPS_MAX_BODY', 2 * 1024 * 1024);
define('LPS_MAX_PRICE', 100000000);
define('LPS_MAX_QUANTITY', 1000000);

function lps_respond($status, $data) {
    if (!headers_sent()) {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        header('X-Robots-Tag: noindex, nofollow');
    }
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION);
    exit;
}

function lps_fail($status, $message, $extra = array()) {
    lps_respond($status, array_merge(array('ok' => false, 'error' => $message), $extra));
}

function lps_log($line) {
    if (!defined('DIR_LOGS') || !is_dir(DIR_LOGS) || !is_writable(DIR_LOGS)) return;
    $ip = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '-';
    @file_put_contents(DIR_LOGS . 'lirik-price-sync.log', date('Y-m-d H:i:s') . ' ' . $ip . ' ' . $line . "\n", FILE_APPEND | LOCK_EX);
}

function lps_is_https() {
    if (!empty($_SERVER['HTTPS']) && strtolower($_SERVER['HTTPS']) !== 'off') return true;
    if (isset($_SERVER['SERVER_PORT']) && (int)$_SERVER['SERVER_PORT'] === 443) return true;
    // Сайт за проксі / Cloudflare: TLS завершується на проксі.
    if (!empty($_SERVER['HTTP_X_FORWARDED_PROTO']) && strtolower($_SERVER['HTTP_X_FORWARDED_PROTO']) === 'https') return true;
    if (!empty($_SERVER['HTTP_X_FORWARDED_SSL']) && strtolower($_SERVER['HTTP_X_FORWARDED_SSL']) === 'on') return true;
    if (!empty($_SERVER['HTTP_CF_VISITOR']) && strpos($_SERVER['HTTP_CF_VISITOR'], 'https') !== false) return true;
    return false;
}

// Деякі хостинги (PHP-FPM/CGI) не передають заголовок Authorization — тоді беремо його з інших місць.
// Запасний заголовок X-Lirik-Token потрібен, коли хостинг вирізає Authorization або коли Authorization
// зайнятий паролем Basic auth із .htaccess (додатковий захист, див. INSTALL.md).
function lps_auth_header() {
    $auth = '';
    foreach (array('HTTP_AUTHORIZATION', 'REDIRECT_HTTP_AUTHORIZATION') as $key) {
        if (!empty($_SERVER[$key])) { $auth = $_SERVER[$key]; break; }
    }
    if ($auth === '' && function_exists('apache_request_headers')) {
        foreach (apache_request_headers() as $name => $value) {
            if (strtolower($name) === 'authorization') { $auth = $value; break; }
        }
    }
    if (stripos(trim($auth), 'Bearer ') === 0) return $auth;
    if (!empty($_SERVER['HTTP_X_LIRIK_TOKEN'])) return 'Bearer ' . $_SERVER['HTTP_X_LIRIK_TOKEN'];
    return $auth;
}

function lps_check_token() {
    $token = (string)LPS_TOKEN;
    if (strlen($token) < 32 || strpos($token, 'ВСТАВТЕ') !== false) {
        lps_fail(503, 'not configured: set LPS_TOKEN (32+ characters)');
    }
    $header = trim(lps_auth_header());
    $given = '';
    if (stripos($header, 'Bearer ') === 0) $given = trim(substr($header, 7));
    if ($given === '' || !hash_equals($token, $given)) {
        usleep(300000); // уповільнює перебір
        lps_log('AUTH FAIL');
        header('WWW-Authenticate: Bearer');
        lps_fail(401, 'unauthorized');
    }
}

function lps_db() {
    foreach (array('DB_HOSTNAME', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE', 'DB_PREFIX') as $c) {
        if (!defined($c)) lps_fail(500, 'config.php: ' . $c . ' is not defined');
    }
    $host = DB_HOSTNAME;
    $port = defined('DB_PORT') && DB_PORT ? (int)DB_PORT : 3306;
    $last = null;
    foreach (array('utf8mb4', 'utf8') as $charset) {
        try {
            $pdo = new PDO('mysql:host=' . $host . ';port=' . $port . ';dbname=' . DB_DATABASE . ';charset=' . $charset, DB_USERNAME, DB_PASSWORD, array(
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
                PDO::MYSQL_ATTR_FOUND_ROWS => true,
            ));
            $pdo->exec("SET SESSION sql_mode = ''");
            return $pdo;
        } catch (PDOException $e) {
            $last = $e;
        }
    }
    lps_log('DB CONNECT FAIL ' . $last->getMessage());
    lps_fail(500, 'database connection failed');
}

function lps_t($name) {
    return '`' . DB_PREFIX . $name . '`';
}

function lps_setting(PDO $db, $key) {
    $st = $db->prepare('SELECT `value` FROM ' . lps_t('setting') . ' WHERE `store_id` = 0 AND `key` = ? LIMIT 1');
    $st->execute(array($key));
    $v = $st->fetchColumn();
    return $v === false ? null : $v;
}

// Мова для назв: українська, якщо є; інакше мова вітрини за замовчуванням; інакше перша.
function lps_language(PDO $db) {
    $langs = $db->query('SELECT `language_id`, `code`, `status` FROM ' . lps_t('language') . ' ORDER BY `sort_order`, `language_id`')->fetchAll();
    $wanted = isset($_GET['lang']) ? strtolower((string)$_GET['lang']) : '';
    foreach (array($wanted, 'uk', 'ua') as $prefix) {
        if ($prefix === '') continue;
        foreach ($langs as $l) {
            if (strpos(strtolower($l['code']), $prefix) === 0) return array((int)$l['language_id'], $l['code']);
        }
    }
    foreach (array('config_language', 'config_language_catalog') as $key) {
        $def = lps_setting($db, $key);
        foreach ($langs as $l) {
            if ($def !== null && $l['code'] === $def) return array((int)$l['language_id'], $l['code']);
        }
    }
    if ($langs) return array((int)$langs[0]['language_id'], $langs[0]['code']);
    return array(1, null);
}

function lps_opencart_version() {
    foreach (array(__DIR__ . '/index.php', dirname(LPS_CONFIG) . '/index.php') as $file) {
        if (!is_readable($file)) continue;
        $head = (string)@file_get_contents($file, false, null, 0, 4096);
        if (preg_match("/define\\(\\s*'VERSION'\\s*,\\s*'([^']+)'/", $head, $m)) return $m[1];
    }
    return null;
}

function lps_cache_dir() {
    if (defined('DIR_CACHE')) return DIR_CACHE;
    if (defined('DIR_STORAGE')) return rtrim(DIR_STORAGE, '/') . '/cache/';
    if (defined('DIR_SYSTEM')) return rtrim(DIR_SYSTEM, '/') . '/storage/cache/';
    return null;
}

// Видаляє файловий кеш товарів OpenCart (cache.product*). Інші кеші (LiteSpeed, NitroPack тощо) не чіпає.
function lps_clear_product_cache() {
    $dir = lps_cache_dir();
    if ($dir === null || !is_dir($dir)) return array('dir_found' => false, 'deleted' => 0);
    $deleted = 0;
    $files = glob(rtrim($dir, '/') . '/cache.product*');
    if ($files) {
        foreach ($files as $f) {
            if (is_file($f) && @unlink($f)) $deleted++;
        }
    }
    return array('dir_found' => true, 'deleted' => $deleted);
}

function lps_out_of_stock_status(PDO $db) {
    if ((int)LPS_OUT_OF_STOCK_STATUS_ID > 0) return (int)LPS_OUT_OF_STOCK_STATUS_ID;
    $rows = $db->query('SELECT `stock_status_id`, `name` FROM ' . lps_t('stock_status'))->fetchAll();
    foreach (array('/нема[єе]\s+в\s+наявност/iu', '/нет\s+в\s+наличии/iu', '/out\s+of\s+stock/i') as $re) {
        foreach ($rows as $r) {
            if (preg_match($re, $r['name'])) return (int)$r['stock_status_id'];
        }
    }
    return 0;
}

function lps_table_exists(PDO $db, $name) {
    $st = $db->prepare('SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?');
    $st->execute(array(DB_PREFIX . $name));
    return (int)$st->fetchColumn() > 0;
}

function lps_table_engine(PDO $db, $name) {
    $st = $db->prepare('SELECT `ENGINE` FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?');
    $st->execute(array(DB_PREFIX . $name));
    return strtolower((string)$st->fetchColumn());
}

function lps_column_exists(PDO $db, $table, $column) {
    $st = $db->prepare('SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?');
    $st->execute(array(DB_PREFIX . $table, $column));
    return (int)$st->fetchColumn() > 0;
}

// Кількість спеццін і знижок на товар. OC 2.x/3.x/4.0: таблиці product_special і product_discount;
// OC 4.1+: лише product_discount з прапорцем special.
function lps_special_counts(PDO $db) {
    $specials = array();
    $discounts = array();
    if (lps_table_exists($db, 'product_special')) {
        foreach ($db->query('SELECT `product_id`, COUNT(*) AS n FROM ' . lps_t('product_special') . ' GROUP BY `product_id`') as $r) {
            $specials[(int)$r['product_id']] = (int)$r['n'];
        }
    }
    if (lps_table_exists($db, 'product_discount')) {
        $flag = lps_column_exists($db, 'product_discount', 'special');
        $sql = 'SELECT `product_id`, ' . ($flag ? '`special`' : '0') . ' AS is_special, COUNT(*) AS n FROM ' . lps_t('product_discount') . ' GROUP BY `product_id`, is_special';
        foreach ($db->query($sql) as $r) {
            $id = (int)$r['product_id'];
            if ((int)$r['is_special']) {
                $specials[$id] = (isset($specials[$id]) ? $specials[$id] : 0) + (int)$r['n'];
            } else {
                $discounts[$id] = (int)$r['n'];
            }
        }
    }
    return array($specials, $discounts);
}

function lps_get(PDO $db) {
    list($languageId, $languageCode) = lps_language($db);

    $st = $db->prepare(
        'SELECT p.`product_id`, p.`sku`, p.`model`, pd.`name`, m.`name` AS manufacturer, p.`price`, p.`quantity`,'
        . ' p.`stock_status_id`, p.`status`'
        . ' FROM ' . lps_t('product') . ' p'
        . ' LEFT JOIN ' . lps_t('product_description') . ' pd ON pd.`product_id` = p.`product_id` AND pd.`language_id` = ?'
        . ' LEFT JOIN ' . lps_t('manufacturer') . ' m ON m.`manufacturer_id` = p.`manufacturer_id`'
        . ' ORDER BY p.`product_id`'
    );
    $st->execute(array($languageId));
    list($specials, $discounts) = lps_special_counts($db);
    $products = array();
    while ($r = $st->fetch()) {
        $id = (int)$r['product_id'];
        $products[] = array(
            'product_id' => (int)$r['product_id'],
            'sku' => (string)$r['sku'],
            'model' => (string)$r['model'],
            'name' => $r['name'] === null ? null : html_entity_decode($r['name'], ENT_QUOTES, 'UTF-8'),
            'manufacturer' => $r['manufacturer'] === null ? null : html_entity_decode($r['manufacturer'], ENT_QUOTES, 'UTF-8'),
            'price' => (float)$r['price'],
            'quantity' => (int)$r['quantity'],
            'stock_status_id' => (int)$r['stock_status_id'],
            'status' => (int)$r['status'],
            'specials' => isset($specials[$id]) ? $specials[$id] : 0,
            'discounts' => isset($discounts[$id]) ? $discounts[$id] : 0,
        );
    }

    $currencies = array();
    foreach ($db->query('SELECT `currency_id`, `title`, `code`, `value`, `status`, `date_modified` FROM ' . lps_t('currency') . ' ORDER BY `currency_id`') as $r) {
        $currencies[] = array(
            'currency_id' => (int)$r['currency_id'],
            'title' => $r['title'],
            'code' => $r['code'],
            'value' => (float)$r['value'],
            'status' => (int)$r['status'],
            'date_modified' => $r['date_modified'],
        );
    }

    $st = $db->prepare('SELECT `stock_status_id`, `name` FROM ' . lps_t('stock_status') . ' WHERE `language_id` = ? ORDER BY `stock_status_id`');
    $st->execute(array($languageId));
    $statuses = array();
    foreach ($st->fetchAll() as $r) {
        $statuses[] = array('stock_status_id' => (int)$r['stock_status_id'], 'name' => $r['name']);
    }

    lps_respond(200, array(
        'ok' => true,
        'script_version' => LPS_VERSION,
        'opencart_version' => lps_opencart_version(),
        'php_version' => PHP_VERSION,
        'base_currency' => lps_setting($db, 'config_currency'),
        'language' => $languageCode,
        'out_of_stock_status_id' => lps_out_of_stock_status($db),
        'cache_dir_found' => is_dir((string)lps_cache_dir()),
        'products' => $products,
        'currencies' => $currencies,
        'stock_statuses' => $statuses,
    ));
}

function lps_is_int_like($v) {
    if (is_int($v)) return true;
    if (is_float($v)) return floor($v) == $v;
    return is_string($v) && preg_match('/^\d+$/', $v);
}

// Перевіряє всі позиції; повертає [нормалізовані позиції, помилки]. Нічого не пише.
function lps_validate($items, $validStatuses, $outOfStockId) {
    $errors = array();
    $clean = array();
    $seen = array();
    foreach ($items as $i => $item) {
        $errorsBefore = count($errors);
        $where = 'item ' . $i;
        if (!is_array($item)) { $errors[] = $where . ': must be an object'; continue; }
        if (!isset($item['product_id']) || !lps_is_int_like($item['product_id']) || (int)$item['product_id'] <= 0) {
            $errors[] = $where . ': product_id must be a positive integer';
            continue;
        }
        $id = (int)$item['product_id'];
        $where .= ' (product_id ' . $id . ')';
        if (isset($seen[$id])) { $errors[] = $where . ': duplicate product_id'; continue; }
        $seen[$id] = true;

        $row = array('product_id' => $id);
        if (array_key_exists('price', $item)) {
            $p = $item['price'];
            if (!(is_int($p) || is_float($p)) || is_nan((float)$p) || (float)$p <= 0 || (float)$p > LPS_MAX_PRICE) {
                $errors[] = $where . ': price must be a number > 0';
            } else {
                $row['price'] = round((float)$p, 4);
            }
        }
        if (array_key_exists('out_of_stock', $item)) {
            if ($item['out_of_stock'] !== true) {
                $errors[] = $where . ': out_of_stock must be true when present';
            } elseif (array_key_exists('quantity', $item) || array_key_exists('stock_status_id', $item)) {
                $errors[] = $where . ': out_of_stock cannot be combined with quantity / stock_status_id';
            } elseif ($outOfStockId <= 0) {
                $errors[] = $where . ': out-of-stock status not found, set LPS_OUT_OF_STOCK_STATUS_ID';
            } else {
                $row['quantity'] = 0;
                $row['stock_status_id'] = $outOfStockId;
            }
        }
        if (array_key_exists('quantity', $item) && !array_key_exists('out_of_stock', $item)) {
            $q = $item['quantity'];
            if (!lps_is_int_like($q) || (int)$q < 0 || (int)$q > LPS_MAX_QUANTITY) {
                $errors[] = $where . ': quantity must be an integer 0..' . LPS_MAX_QUANTITY;
            } else {
                $row['quantity'] = (int)$q;
            }
        }
        if (array_key_exists('stock_status_id', $item) && !array_key_exists('out_of_stock', $item)) {
            $s = $item['stock_status_id'];
            if (!lps_is_int_like($s) || !isset($validStatuses[(int)$s])) {
                $errors[] = $where . ': unknown stock_status_id';
            } else {
                $row['stock_status_id'] = (int)$s;
            }
        }
        if (count($row) === 1 && count($errors) === $errorsBefore) {
            $errors[] = $where . ': nothing to change (expected price, out_of_stock, quantity or stock_status_id)';
        }
        $clean[] = $row;
    }
    return array($clean, $errors);
}

function lps_post(PDO $db) {
    $len = isset($_SERVER['CONTENT_LENGTH']) ? (int)$_SERVER['CONTENT_LENGTH'] : 0;
    if ($len > LPS_MAX_BODY) lps_fail(413, 'body too large');
    $raw = file_get_contents('php://input', false, null, 0, LPS_MAX_BODY + 1);
    if ($raw === false || strlen($raw) > LPS_MAX_BODY) lps_fail(413, 'body too large');
    $data = json_decode($raw, true);
    if (!is_array($data)) lps_fail(400, 'body must be JSON');
    if (isset($data['items'])) $data = $data['items'];
    if (!is_array($data) || ($data && array_keys($data) !== range(0, count($data) - 1))) lps_fail(400, 'expected a JSON array of items');
    if (!$data) lps_fail(400, 'no items');
    if (count($data) > LPS_MAX_ITEMS) lps_fail(413, 'too many items: max ' . LPS_MAX_ITEMS . ' per request');

    $validStatuses = array();
    foreach ($db->query('SELECT DISTINCT `stock_status_id` FROM ' . lps_t('stock_status')) as $r) {
        $validStatuses[(int)$r['stock_status_id']] = true;
    }
    list($items, $errors) = lps_validate($data, $validStatuses, lps_out_of_stock_status($db));
    if ($errors) lps_fail(422, 'validation failed, nothing changed', array('errors' => array_slice($errors, 0, 100), 'error_count' => count($errors)));

    $dryRun = !empty($_GET['dry_run']) && $_GET['dry_run'] !== '0';
    $ids = array();
    foreach ($items as $it) $ids[] = $it['product_id'];

    $updated = array();
    $unchanged = array();
    $notFound = array();
    // OC 4.x створює таблиці InnoDB — звичайна транзакція. OC 2.x/3.x — MyISAM, транзакцій немає:
    // тоді таблиця product блокується на запис (LOCK TABLES) на час оновлення. В обох випадках усі
    // позиції перевірені заздалегідь, тож у запис ідуть лише коректні значення.
    $transactional = lps_table_engine($db, 'product') === 'innodb';
    $locked = false;
    try {
        if ($transactional) {
            $db->beginTransaction();
        } else {
            $db->exec('LOCK TABLES ' . lps_t('product') . ' WRITE');
            $locked = true;
        }

        $before = array();
        foreach (array_chunk($ids, 500) as $chunk) {
            $st = $db->prepare('SELECT `product_id`, `price`, `quantity`, `stock_status_id` FROM ' . lps_t('product')
                . ' WHERE `product_id` IN (' . implode(',', array_fill(0, count($chunk), '?')) . ') FOR UPDATE');
            $st->execute($chunk);
            foreach ($st->fetchAll() as $r) $before[(int)$r['product_id']] = $r;
        }

        // Запобіжник від надто різкої зміни ціни: перевіряємо всі позиції до першого запису.
        $ratio = (float)LPS_MAX_PRICE_RATIO;
        $tooFar = array();
        if ($ratio > 0) {
            foreach ($items as $it) {
                $id = $it['product_id'];
                if (!isset($it['price']) || !isset($before[$id])) continue;
                $old = (float)$before[$id]['price'];
                if ($old > 0 && ($it['price'] > $old * $ratio || $it['price'] < $old / $ratio)) {
                    $tooFar[] = 'product_id ' . $id . ': price ' . $old . ' -> ' . $it['price'] . ' changes more than ' . LPS_MAX_PRICE_RATIO . 'x';
                }
            }
        }
        if ($tooFar) {
            if ($transactional) $db->rollBack();
            else { $db->exec('UNLOCK TABLES'); $locked = false; }
            lps_log('PRICE GUARD ' . count($tooFar) . ' items, nothing changed');
            lps_fail(422, 'validation failed, nothing changed', array(
                'errors' => array_slice($tooFar, 0, 100),
                'error_count' => count($tooFar),
                'hint' => 'change these prices in OpenCart admin or raise LPS_MAX_PRICE_RATIO',
            ));
        }

        $statements = array();
        foreach ($items as $it) {
            $id = $it['product_id'];
            if (!isset($before[$id])) { $notFound[] = $id; continue; }
            $old = $before[$id];
            $changes = array();
            if (isset($it['price']) && abs((float)$old['price'] - $it['price']) >= 0.00005) $changes['price'] = $it['price'];
            if (isset($it['quantity']) && (int)$old['quantity'] !== $it['quantity']) $changes['quantity'] = $it['quantity'];
            if (isset($it['stock_status_id']) && (int)$old['stock_status_id'] !== $it['stock_status_id']) $changes['stock_status_id'] = $it['stock_status_id'];
            if (!$changes) { $unchanged[] = $id; continue; }

            $cols = array_keys($changes);
            $key = implode(',', $cols);
            if (!isset($statements[$key])) {
                $set = array();
                foreach ($cols as $c) $set[] = '`' . $c . '` = ?';
                $statements[$key] = $db->prepare('UPDATE ' . lps_t('product') . ' SET ' . implode(', ', $set) . ', `date_modified` = NOW() WHERE `product_id` = ?');
            }
            $params = array_values($changes);
            $params[] = $id;
            if (!$dryRun) $statements[$key]->execute($params);

            $entry = array('product_id' => $id);
            foreach ($changes as $c => $v) {
                $entry[$c] = array('old' => $c === 'price' ? (float)$old[$c] : (int)$old[$c], 'new' => $v);
            }
            $updated[] = $entry;
        }

        if ($transactional) {
            if ($dryRun) $db->rollBack(); else $db->commit();
        } else {
            $db->exec('UNLOCK TABLES');
            $locked = false;
        }
    } catch (Exception $e) {
        if ($transactional && $db->inTransaction()) $db->rollBack();
        if ($locked) $db->exec('UNLOCK TABLES');
        lps_log('POST FAIL ' . $e->getMessage());
        if ($transactional || !$updated) lps_fail(500, 'database error, nothing changed');
        // MyISAM: частину рядків уже записано — повідомляємо, які саме.
        lps_fail(500, 'database error, partially applied', array('partial' => true, 'updated' => $updated));
    }

    $cache = array('dir_found' => null, 'deleted' => 0);
    if (!$dryRun && $updated) $cache = lps_clear_product_cache();

    // Повний перелік змін (старе → нове) — щоб за журналом можна було все повернути.
    if (!$dryRun && $updated) lps_log('CHANGES ' . json_encode($updated, JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION));
    lps_log(($dryRun ? 'DRY-RUN ' : 'POST ') . 'items=' . count($items) . ' updated=' . count($updated)
        . ' unchanged=' . count($unchanged) . ' not_found=' . count($notFound) . ' cache_deleted=' . $cache['deleted']);

    lps_respond(200, array(
        'ok' => true,
        'dry_run' => $dryRun,
        'transactional' => $transactional,
        'received' => count($items),
        'updated_count' => count($updated),
        'updated' => $updated,
        'unchanged' => $unchanged,
        'not_found' => $notFound,
        'cache' => $cache,
    ));
}

// ===== Точка входу ===============================================================================

if (!lps_is_https()) lps_fail(403, 'https required');
if (!is_readable(LPS_CONFIG)) lps_fail(500, 'config.php not found: ' . basename(LPS_CONFIG));
require_once LPS_CONFIG; // лише define(...) — потрібен для журналу й БД
lps_check_token();

$method = isset($_SERVER['REQUEST_METHOD']) ? $_SERVER['REQUEST_METHOD'] : 'GET';
if ($method === 'GET') {
    lps_get(lps_db());
} elseif ($method === 'POST') {
    lps_post(lps_db());
} else {
    header('Allow: GET, POST');
    lps_fail(405, 'method not allowed');
}
