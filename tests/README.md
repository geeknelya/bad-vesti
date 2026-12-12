# Регрессионные тесты BAD VESTI 2.2

Набор `regression.mjs` создан при передаче проекта 12.12.2026 на основе текущего Worker и прошлых mock-сценариев. При переносе из пакета передачи изменён только путь к `worker.js`, расположенному в корне репозитория.

## Запуск

Из корня репозитория, с Node.js 22 (проверено на 22.16.0), без сторонних зависимостей:

```bash
node --input-type=module --check < worker.js
node tests/regression.mjs
node tests/deduplication.mjs
node tests/group-history.mjs
```

Ожидаемый результат на исходной версии 2.2: 46/46 локальных проверок, код выхода 0. Синтетические ошибки в mock-сценариях ожидаемы.

Все обращения к Telegram, Gemini и Cloudflare SQL API подменяются mock; KV имитируется в памяти. Рабочие секреты и данные не требуются. Проверки охватывают маршрутизацию, авторизацию, TTL metadata, cron, кэш, метрики и обработку ошибок.

Это не проверка реального production, распределённой согласованности KV, фактического истечения TTL или квот API. Известные дефекты версии 2.2 остаются предметом отдельных задач. Не подключайте рабочие секреты для запуска тестов.

D1 проверяется через встроенный `node:sqlite` (Node.js 22.13+), без удалённой базы. Схема берётся из `migrations/0001_telegram_updates.sql`. Тесты не подтверждают поведение сетевого слоя D1. Регистрация до обработки обеспечивает at-most-once в пределах срока хранения записи, но авария после регистрации или потеря подтверждения записи может оставить обновление без ответа. Миграция в production выполняется отдельно, не CI.

## Group history migration

Apply `migrations/0002_group_history.sql` to production D1 separately before deploying this Worker. CI never applies remote migrations. The first new group message imports the existing KV array in a D1 batch, with a persistent marker preventing repeat imports. KV history is left untouched and will expire under its existing TTL. Active D1 history expires seven days after the latest save; expired rows are cleaned by the existing health cron. Tests use synthetic data and transactional SQLite, not distributed D1/KV. A failed save can still lose an individual message because the webhook ID has already been claimed. Before rollback, pause incoming processing and restore active D1 history to KV with its remaining TTL, then switch code; do not simply roll back the Worker and assume new history is visible. This restoration procedure has not yet been implemented or tested and is a release blocker.
