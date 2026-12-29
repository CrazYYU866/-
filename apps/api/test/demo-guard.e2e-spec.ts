import type { INestApplication } from '@nestjs/common';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { createApp } from '../src/app.factory';
import { DB, type Database } from '../src/database/database.module';
import { assertEmptyForDemo, assertNotProduction } from '../src/demo/guard';
import { resetTestDatabase } from './db';

/** Решение 10 (Т-9), С-1: демо-загрузчик, демо-техника, демо-машинисты и демо-тариф 100 ₽/км не попадают в рабочую базу. */
describe('Демо-данные не попадают в production (Т-9)', () => {
  let pool: Pool;
  let app: INestApplication;
  let db: Database;

  beforeAll(async () => {
    pool = await resetTestDatabase();
    app = await createApp();
    await app.init();
    db = app.get(DB);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('при NODE_ENV=production загрузчик отказывается работать', () => {
    expect(() => assertNotProduction('production')).toThrow('нельзя загружать в production');
    expect(() => assertNotProduction('development')).not.toThrow();
    expect(() => assertNotProduction('test')).not.toThrow();
  });

  it('проверка production стоит в загрузчике до любых записей', () => {
    const src = readFileSync(join(__dirname, '../src/demo/seed.cli.ts'), 'utf8');
    const guard = src.indexOf("assertNotProduction(process.env['NODE_ENV'])");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(src.indexOf('INSERT'));
    expect(guard).toBeLessThan(src.indexOf('NestFactory.create'));
    expect(src.indexOf('await assertEmptyForDemo(db)')).toBeLessThan(src.indexOf('createAdmin('));
  });

  it('после миграций база пустая — первичная загрузка разрешена', async () => {
    await expect(assertEmptyForDemo(db)).resolves.toBeUndefined();
  });

  it('база с реальными пользователями, организациями или заказами — загрузка запрещена', async () => {
    await pool.query("INSERT INTO users (phone) VALUES ('+79001234567')");
    await expect(assertEmptyForDemo(db)).rejects.toThrow('пользователей с реальными телефонами: 1');
    await pool.query("DELETE FROM users WHERE phone = '+79001234567'");
    // Демо-телефоны (+7 900 000-XX-XX) сами по себе не мешают.
    await pool.query("INSERT INTO users (phone) VALUES ('+79000000105')");
    await expect(assertEmptyForDemo(db)).resolves.toBeUndefined();
    await pool.query("DELETE FROM users WHERE phone = '+79000000105'");
  });

  it('миграции не содержат демо-данных: ни демо-техники, ни демо-машинистов, ни тарифа доставки', () => {
    const dir = join(__dirname, '../migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql'))) {
      const s = readFileSync(join(dir, f), 'utf8');
      expect({ f, demo: /ДЕМО|\+79000000|demo\.kovsh/.test(s) }).toEqual({ f, demo: false });
      expect({ f, units: /INSERT INTO equipment_units/i.test(s) }).toEqual({ f, units: false });
      expect({ f, members: /INSERT INTO organization_members/i.test(s) }).toEqual({ f, members: false });
    }
  });

  it('после миграций нет тарифов доставки, техники, организаций и пользователей', async () => {
    const r = (await pool.query(`SELECT
      (SELECT count(*)::int FROM tariffs WHERE kind = 'delivery_km') AS km,
      (SELECT count(*)::int FROM equipment_units) AS units,
      (SELECT count(*)::int FROM organizations) AS orgs,
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM admin_users) AS admins`)).rows[0];
    expect(r).toEqual({ km: 0, units: 0, orgs: 0, users: 0, admins: 0 });
  });

  it('демо-загрузчик не входит в рабочий запуск API и не вызывается из него', () => {
    const main = readFileSync(join(__dirname, '../src/main.ts'), 'utf8');
    const factory = readFileSync(join(__dirname, '../src/app.factory.ts'), 'utf8');
    expect(main).not.toMatch(/demo/);
    expect(factory).not.toMatch(/demo\/seed/);
    const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> };
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      if (name !== 'demo:seed') expect({ name, seed: cmd.includes('seed') }).toEqual({ name, seed: false });
    }
  });
});
