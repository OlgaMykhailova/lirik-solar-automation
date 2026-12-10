# lirik-solar-automation

Telegram-бот: генерує рахунок на оплату або видаткову накладну (.docx) для ФОП Несходовський / ФОП Дриженко.
Стек: TypeScript, grammY (вебхук), docx, Upstash Redis, Vercel.

## Нумерація
`ДД-ММ-N`, N щодня починається з 10 (1–9 вільні для ручних документів). Лічильник окремий для кожного ФОП і типу документа. Дата за Києвом.

## Гарантійний талон
У гілці накладної останнім питанням бот запитує «Генерувати гарантійний талон?» (Так / Ні). Якщо «Так», після накладної створюється гарантійний талон з тими самими позиціями (назва, а при кількості більше однієї ще й «N шт.»), датою й покупцем «Кінцевий споживач», з окремою нумерацією `ДД-ММ-N` (з 10) для кожного ФОП. Термін гарантії береться з шаблону (60 місяців), серійні номери залишаються порожніми для заповнення вручну. Талон теж зберігається у ту саму папку на Диску.

Шаблон: [templates/warranty.docx](templates/warranty.docx). Після будь-яких змін у ньому виконайте `npm run build-template`, щоб оновити вбудовану копію `src/generators/warranty-template.ts` (її перевіряє тест).

## Універсальний комплект документів
Окремий пункт головного меню. Ті самі кроки (ФОП, замовник, позиції, курс), але для кожної позиції бот питає одиницю виміру: `шт`, `комплект`, `м. пог.`, `послуга` (кнопки) або будь-яку іншу текстом. Повертає:
1. Рахунок — на всі позиції.
2. Видаткову накладну — на позиції, де одиниця не «послуга».
3. Акт виконаних робіт — на позиції з одиницею «послуга»; підстава — рахунок із цього ж комплекту.
4. Гарантійний талон — на позиції з одиницею «шт».

Документ, для якого немає позицій, не створюється. Нумерація кожного типу та сама, що й в окремих флоу.

## Налаштування
1. Створіть бота в @BotFather, отримайте токен.
2. Vercel: імпортуйте цей репозиторій, у Storage/Marketplace підключіть Upstash Redis.
3. Vercel → Settings → Environment Variables: `BOT_TOKEN`, `WEBHOOK_SECRET` (довільний довгий рядок), `ALLOWED_USER_IDS` (Telegram ID через кому). Змінні Redis додаються автоматично.
4. Після деплою зареєструйте вебхук (локально, `.env` за зразком `.env.example`):
   `npm run set-webhook -- https://<проєкт>.vercel.app/`

## Розробка
`npm test` — тести, `npm run typecheck` — типи, `npm run sample` — тестові .docx у `out/`.

## Доставка документів: Google Диск
Прямі завантаження файлів у Telegram для цього бота зависають (504), тому `.docx` кладеться на Google Диск власника, а в чат приходять кнопки «Відкрити» / «Завантажити». Файли бачать лише ті, кому дано доступ до папки. Без налаштувань Google (або при збої Диска) бот використовує запасну доставку (тимчасове посилання на 15 хвилин), а причину пише в підписі до файлу.

Налаштування (OAuth, без скриптів):

Бот сам створює папку «Рахунки та накладні» (доступ `drive.file`: бачить лише створені ним файли). Після першого документа поділіться цією папкою на Диску з потрібними поштами.
1. [Google Cloud Console](https://console.cloud.google.com/): проєкт → **APIs & Services → Library** → **Google Drive API** → Enable.
2. **Google Auth Platform → Branding**: *App name*, *User support email*, *Developer contact*, *Application home page* `https://<проєкт>.vercel.app/`, *Privacy policy link* `https://<проєкт>.vercel.app/privacy`. **Save**.
3. **Data Access → Add or remove scopes** → `https://www.googleapis.com/auth/drive.file` → Update → Save.
4. **Audience → External → Publish app** (*In production*; інакше токен діє лише 7 днів).
5. **Clients → Create client → Web application**, у *Authorized redirect URIs* додайте `https://developers.google.com/oauthplayground`. Збережіть Client ID і Client secret.
6. [OAuth Playground](https://developers.google.com/oauthplayground): шестірня → **Use your own OAuth credentials** → Client ID/secret → Step 1 введіть `https://www.googleapis.com/auth/drive.file` → Authorize APIs (акаунт, на Диску якого мають лежати файли) → Step 2 **Exchange authorization code for tokens** → скопіюйте **Refresh token**.
7. У Vercel додайте `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` і (за бажанням) `CONTACT_EMAIL` (показується на сторінці `/privacy`), потім Redeploy.

## Оновлення цін: ендпоінт OpenCart
[opencart/lirik-price-sync.php](opencart/lirik-price-sync.php) — окремий PHP-файл, який розробник сайту кладе в корінь liriksolar.com (інструкція: [opencart/INSTALL.md](opencart/INSTALL.md)). `GET` віддає товари, курси й статуси наявності; `POST` оновлює лише `price` / `quantity` / `stock_status_id` у таблиці `product` і чистить кеш `cache.product*`. Доступ: HTTPS + `Authorization: Bearer <токен>`.

Тест на справжніх OpenCart 3.0.4.0 і 4.1.0.3 у Docker (PHP 5.6, 7.4, 8.2): `bash opencart/test/run.sh` (потрібні docker і PHP CLI з mysqli/gd на хості; прибирання — `bash opencart/test/run.sh clean`).

## Оновлення цін: таблиця і пробний запуск
`src/prices/run.ts` збирає 6 прайсів, зіставляє позиції з асортиментом «Ціни нові» (збережені відповідності в Redis → точний код моделі → OpenAI пакетами з оцінкою впевненості; сумнівні пари — на підтвердження менеджеру й до підтвердження не використовуються), враховує склад і формує звіт. Сайт OpenCart на цьому кроці не змінюється.

```bash
npm run price-setup                                   # план налаштування таблиці (нічого не змінює)
npm run price-setup -- --apply --sheet <id копії>     # вписати Altek і Сучасна Енергія в порожні блоки, додати «Ціна сайту (авто)»
npm run prices                                        # лише читання: звіт у консоль і out/prices-*.json
npm run prices -- --write --sheet <id копії>          # записати колонки постачальників і «Ціна сайту (авто)» у копію
npm run prices -- --only dolya,helius --no-ai         # частина постачальників, без OpenAI
```

Запис у робочу таблицю — лише з прапорцем `--live`. Збій одного прайсу не зупиняє запуск, і його колонки не очищаються; так само не очищаються колонки постачальника, якщо частину його позицій не вдалося перевірити AI. Звіт у бот — `--telegram` (`BOT_TOKEN`, отримувачі `PRICES_REPORT_CHAT_IDS` або `ALLOWED_USER_IDS`).

Змінні: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_PRICES_REFRESH_TOKEN`, `OPENAI_API_KEY`, `OPENAI_MODEL` (типово `gpt-6-luna`), `OPENAI_MAX_COST_USD` (межа на запуск, типово 2), `KV_REST_API_URL` / `KV_REST_API_TOKEN` (або `UPSTASH_REDIS_REST_*`), `SOLARVERSE_URL`, `SUCASNA_PRICE_URL`, `PLAYWRIGHT_CHANNEL=chrome` локально.
