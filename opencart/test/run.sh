#!/usr/bin/env bash
# Інтеграційний тест lirik-price-sync.php на справжніх OpenCart у Docker.
#   OpenCart 3.0.4.0 (префікс oc_, є українська мова) — Apache + HTTPS, PHP 7.4, і PHP 5.6 (вбудований сервер)
#   OpenCart 4.1.0.3 (префікс lk_, лише англійська)    — Apache + HTTPS, PHP 8.2
# Потрібно: docker, openssl, curl, unzip і PHP CLI на хості (mysqli, gd, curl, zip, pdo_mysql) для інсталятора OpenCart і тестів.
# Запуск: bash opencart/test/run.sh   (прибирання: bash opencart/test/run.sh clean)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../lirik-price-sync.php"
WORK="${WORK:-/tmp/lps-test}"
TOKEN="$(openssl rand -hex 32)"
DOCKER="${DOCKER:-docker}"
DBPW=rootpw

clean() {
  $DOCKER rm -f lps-db lps-oc3-php74 lps-oc4-php82 lps-oc3-php56 >/dev/null 2>&1 || true
  $DOCKER network rm lps-net >/dev/null 2>&1 || true
}
if [[ "${1:-}" == "clean" ]]; then clean; rm -rf "$WORK"; exit 0; fi
clean
mkdir -p "$WORK"; cd "$WORK"

# --- OpenCart ---
for v in 3.0.4.0 4.1.0.3; do
  [[ -f "oc-$v.zip" ]] || curl -fsSL -o "oc-$v.zip" "https://github.com/opencart/opencart/releases/download/$v/opencart-$v.zip"
done

# --- Образи PHP з pdo_mysql і HTTPS ---
openssl req -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=localhost -keyout key.pem -out cert.pem 2>/dev/null
for tag in 7.4-apache 8.2-apache; do
  cat > Dockerfile.$tag <<EOF
FROM php:$tag
RUN docker-php-ext-install mysqli pdo_mysql >/dev/null && a2enmod ssl >/dev/null && a2ensite default-ssl >/dev/null \
 && sed -ri 's#/var/www/html#/site#g' /etc/apache2/sites-available/*.conf \
 && printf '<Directory /site>\nAllowOverride All\nRequire all granted\n</Directory>\n' > /etc/apache2/conf-enabled/site.conf
EOF
  $DOCKER build -q -t "lps-php:$tag" -f Dockerfile.$tag . >/dev/null
done
printf 'FROM php:5.6-cli\nRUN docker-php-ext-install pdo_mysql >/dev/null\n' > Dockerfile.5.6
$DOCKER build -q -t lps-php:5.6 -f Dockerfile.5.6 . >/dev/null

# --- База ---
$DOCKER network create lps-net >/dev/null
$DOCKER run -d --name lps-db --network lps-net -p 127.0.0.1:33306:3306 -e MARIADB_ROOT_PASSWORD=$DBPW mariadb:10.11 >/dev/null
for i in $(seq 1 60); do $DOCKER exec lps-db mariadb -uroot -p$DBPW -e 'select 1' >/dev/null 2>&1 && break; sleep 1; done
$DOCKER exec lps-db mariadb -uroot -p$DBPW -e 'create database oc3; create database oc4;'

install_oc() { # версія, каталог, база, префікс
  rm -rf "$2"; mkdir -p "$2.tmp"; unzip -q "oc-$1.zip" -d "$2.tmp"; mv "$2.tmp/upload" "$2"; rm -rf "$2.tmp"
  cp "$2/config-dist.php" "$2/config.php"; cp "$2/admin/config-dist.php" "$2/admin/config.php"
  (cd "$2/install" && php cli_install.php install --db_hostname 127.0.0.1 --db_port 33306 --db_username root --db_password $DBPW \
     --db_database "$3" --db_prefix "$4" --db_driver mysqli --username admin --password admin12345 --email a@example.com \
     --http_server https://localhost/ >/dev/null)
  # Каталоги в config.php абсолютні: монтуємо сайт у контейнер за тим самим шляхом.
  sed -i "s/'DB_HOSTNAME', '127.0.0.1'/'DB_HOSTNAME', 'lps-db'/; s/'DB_PORT', '33306'/'DB_PORT', '3306'/" "$2/config.php"
  sed "s/ВСТАВТЕ_ТОКЕН_СЮДИ/$TOKEN/" "$SCRIPT" > "$2/lirik-price-sync.php"
  cp "$SCRIPT" "$2/lirik-price-sync-unconfigured.php"
  chmod -R a+rwX "$2/system/storage" 2>/dev/null || true
}
install_oc 3.0.4.0 "$WORK/oc3" oc3 oc_
install_oc 4.1.0.3 "$WORK/oc4" oc4 lk_

# OC3: українська мова, назви і статуси наявності українською.
$DOCKER exec -i lps-db mariadb -uroot -p$DBPW oc3 <<'SQL'
SET SESSION sql_mode = '';
INSERT INTO oc_language (name, code, locale, image, directory, sort_order, status) VALUES ('Українська', 'uk-ua', 'uk_UA.UTF-8,uk_UA,uk', '', 'uk-ua', 2, 1);
SET @uk = LAST_INSERT_ID();
INSERT INTO oc_product_description (product_id, language_id, name, description, tag, meta_title, meta_description, meta_keyword)
  SELECT product_id, @uk, CONCAT('UA ', name, ' &quot;тест&quot;'), '', '', meta_title, '', '' FROM oc_product_description WHERE language_id = 1;
INSERT INTO oc_stock_status (stock_status_id, language_id, name) VALUES (5, @uk, 'Немає в наявності'), (6, @uk, '2-3 дні'), (7, @uk, 'В наявності'), (8, @uk, 'Передзамовлення');
UPDATE oc_product SET sku = CONCAT('ART-', product_id);
SQL

# OC4.1: спецціна зберігається в product_discount з прапорцем special.
$DOCKER exec -i lps-db mariadb -uroot -p$DBPW oc4 <<'SQL'
SET SESSION sql_mode = '';
INSERT INTO lk_product_discount (product_id, customer_group_id, quantity, priority, price, special, date_start, date_end) VALUES (40, 1, 0, 1, 90, 1, '2000-01-01', '2099-01-01');
SQL

# --- Сервери ---
run_apache() { # ім'я, образ, сайт, https-порт, http-порт
  $DOCKER run -d --name "$1" --network lps-net -p "127.0.0.1:$4:443" -p "127.0.0.1:$5:80" -v "$3:$3" -v "$3:/site" \
    -v "$WORK/cert.pem:/etc/ssl/certs/ssl-cert-snakeoil.pem:ro" -v "$WORK/key.pem:/etc/ssl/private/ssl-cert-snakeoil.key:ro" "$2" >/dev/null
}
run_apache lps-oc3-php74 lps-php:7.4-apache "$WORK/oc3" 8443 8080
run_apache lps-oc4-php82 lps-php:8.2-apache "$WORK/oc4" 8444 8081
$DOCKER run -d --name lps-oc3-php56 --network lps-net -p 127.0.0.1:8056:8000 -v "$WORK/oc3:$WORK/oc3" -w "$WORK/oc3" lps-php:5.6 \
  php -S 0.0.0.0:8000 -t "$WORK/oc3" >/dev/null
sleep 3

# --- Тести ---
export LPS_TOKEN="$TOKEN" LPS_DB="127.0.0.1:33306" LPS_DBPW="$DBPW"
php "$HERE/test.php" "OC 3.0.4.0 / PHP 7.4 / HTTPS" https://127.0.0.1:8443 http://127.0.0.1:8080 "$WORK/oc3" oc3 oc_ 3.0.4.0 uk-ua
php "$HERE/test.php" "OC 4.1.0.3 / PHP 8.2 / HTTPS" https://127.0.0.1:8444 http://127.0.0.1:8081 "$WORK/oc4" oc4 lk_ 4.1.0.3 en-gb
php "$HERE/test.php" "OC 3.0.4.0 / PHP 5.6 / проксі X-Forwarded-Proto" proxy:http://127.0.0.1:8056 http://127.0.0.1:8056 "$WORK/oc3" oc3 oc_ 3.0.4.0 uk-ua
echo "Усі тести пройдено."
