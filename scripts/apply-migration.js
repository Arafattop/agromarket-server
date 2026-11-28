// Применяет один SQL-файл к базе из DATABASE_URL.
// Использование: node scripts/apply-migration.js db/migrations/013_shop_orders.sql
import 'dotenv/config';
import fs from 'node:fs';
import pg from 'pg';

const file = process.argv[2];
if (!file || !process.env.DATABASE_URL) {
  console.error('Нужны путь к файлу миграции и DATABASE_URL (в .env)');
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
console.log('База:', new URL(process.env.DATABASE_URL).host); // проверьте, КУДА применяете
await client.connect();
try {
  await client.query(fs.readFileSync(file, 'utf8'));
  console.log('Применено:', file);
} catch (err) {
  console.error('Ошибка миграции:', err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
