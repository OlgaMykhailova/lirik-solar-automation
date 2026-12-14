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

## Оновлення цін: доступ до Google
Скрипти цін (`src/prices`) входять у Google як **службовий акаунт**: окремий технічний користувач, який бачить лише ті таблиці й папки, якими з ним поділилися. Решта Диска власника йому недоступна. Доставки документів ботом це не стосується.

1. [Google Cloud Console](https://console.cloud.google.com/) → той самий проєкт → **APIs & Services → Library**: увімкніть **Google Sheets API** і **Google Drive API**.
2. **IAM & Admin → Service accounts → Create service account**, назва, наприклад, `lirik-prices` → Done (ролі проєкту не потрібні).
3. Відкрийте акаунт → **Keys → Add key → Create new key → JSON**. Завантажиться файл ключа. Зберігайте його поза папкою репозиторію.
4. `GOOGLE_SERVICE_ACCOUNT_JSON` у `.env`: шлях до файлу ключа (або весь його вміст одним рядком, так зручніше у Vercel).
5. Поділіться з адресою службового акаунта (`client_email` у ключі, `…@….iam.gserviceaccount.com`), прибравши галочку «Сповістити»:

| Що | Роль |
|---|---|
| [папка прайсів SUNFIX](https://drive.google.com/drive/folders/1T6pWfaaKosvY50P-Ht9WrT49P1V8WD82) | Читач |
| [папка прайсів Altek](https://drive.google.com/drive/folders/1e4PqqUor4AGzS_hX0dWL3qtw40bzkygc) | Читач |
| [таблиця Dolya](https://docs.google.com/spreadsheets/d/1Mt-FMjFO6p96hL_hJ-0SVuzupsf9wFeuN2OIo0oNq18) | Читач |
| [таблиця Helius](https://docs.google.com/spreadsheets/d/1OpG0sPkM8oFXYCNgVCUp-EZx5AIhj0aS_WGVQahWrt8) | Читач |
| [таблиця «Склад»](https://docs.google.com/spreadsheets/d/1-LgCn_4YaYnIBO1INxg6X2_RGh9GfsD_elCoUHAoKyo) | Читач |
| [таблиця «Ціни нові»](https://docs.google.com/spreadsheets/d/1ZlK9kqAlU4JXYPVClp3wFTGFvUDFH9uDSRxMLfwiDQ8) і її тестові копії | Редактор |

Якщо файл не відкрито, скрипт так і напише й назве адресу, з якою треба поділитися. Старий `GOOGLE_PRICES_REFRESH_TOKEN` більше не потрібен: видаліть його і відкличте старий дозвіл на [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
