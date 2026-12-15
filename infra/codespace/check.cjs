#!/usr/bin/env node
/**
 * Проверка перед раздачей приложений на телефоны (Expo Go). Ничего не меняет, кроме двух тестовых входов.
 *   node infra/codespace/check.cjs                — стенд (API, база, демо-учётные записи)
 *   node infra/codespace/check.cjs app partner    — приложение: открывается ли по публичному адресу и то ли это приложение
 *
 * 1. API работает с тестовой базой этого Codespace и тестовыми провайдерами (SMS, оплата, push, телефония).
 * 2. В базе нет посторонних пользователей и реальных платежей.
 * 3. Демо-учётные записи на месте; вход по коду работает в обоих приложениях.
 * 4. API открывается по публичному адресу без входа в GitHub — значит, доступен с мобильного интернета.
 * 5. По адресу QR-кода отдаётся нужное приложение (заказчика или партнёра) с правильным адресом API.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const need = (m) => require(path.join(ROOT, 'apps/api/node_modules', m));
const { Client } = need('pg');
const Redis = need('ioredis');

const publicUrl = (port) =>
  process.env.CODESPACE_NAME
    ? `https://${process.env.CODESPACE_NAME}-${port}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'}`
    : process.env[`KOVSH_PUBLIC_URL_${port}`] || `http://localhost:${port}`;

const APPS = {
  client: { port: 8081, name: 'Ковш на Час', slug: 'kovsh-na-chas' },
  partner: { port: 8082, name: 'Ковш на Час Партнёр', slug: 'kovsh-na-chas-partner' },
};
const DEMO = {
  client: [['+79000000501', 'заказчик (частное лицо)'], ['+79000000601', 'заказчик, руководитель организации']],
  partner: [['+79000000101', 'руководитель компании', 'owner'], ['+79000000102', 'диспетчер', 'dispatcher'], ['+79000000103', 'машинист', 'operator'], ['+79000000401', 'независимый диспетчер', 'owner']],
};
// Вход проверяется на запасных номерах, чтобы не включать паузу между кодами на основных номерах тестировщика.
const LOGIN_CHECK = { client: '+79000000601', partner: '+79000000104' };

let failed = 0;
const ok = (t) => console.log(`  ✔ ${t}`);
const bad = (t) => { failed++; console.log(`  ✘ ${t}`); };
const info = (t) => console.log(`    ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Окружение запущенного процесса API — то, с чем он работает на самом деле. */
function apiEnv() {
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' '); } catch { continue; }
    if (!/^node\s.*\bdist\/main\.js\b/.test(cmd)) continue;
    try {
      const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
      return Object.fromEntries(raw.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    } catch { /* процесс завершился */ }
  }
  return null;
}

async function http(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* не JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function main() {
  const [mode, app] = process.argv.slice(2);
  const API = publicUrl(3000);
  if (mode === 'app') return checkApp(app, API);

  console.log('\n1. Тестовая база и тестовые провайдеры');
  const env = apiEnv();
  if (!env) { bad('API не запущен — выполните: bash infra/codespace/start.sh'); return; }
  const db = new URL(env.DATABASE_URL);
  const local = ['127.0.0.1', 'localhost'].includes(db.hostname);
  (local ? ok : bad)(`база: ${db.pathname.slice(1)} на ${db.hostname}:${db.port || 5432} ${local ? '(внутри этого Codespace, тестовая)' : '— НЕ локальная база!'}`);
  (env.NODE_ENV !== 'production' ? ok : bad)(`режим сервера: ${env.NODE_ENV}`);
  for (const k of ['SMS_PROVIDER', 'PAYMENT_PROVIDER', 'PUSH_PROVIDER', 'TELEPHONY_PROVIDER']) {
    (env[k] === 'dev' ? ok : bad)(`${k} = ${env[k] ?? '(не задан)'}${env[k] === 'dev' ? ' — тестовый, ничего не отправляет и не списывает' : ''}`);
  }

  const pg = new Client({ connectionString: env.DATABASE_URL });
  await pg.connect();
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
  try {
    console.log('\n2. Нет реальных пользователей и платежей');
    const strangers = (await pg.query(String.raw`SELECT count(*)::int AS n FROM users WHERE phone !~ '^\+79000000[0-9]{3}$'`)).rows[0].n;
    (strangers === 0 ? ok : bad)(strangers === 0 ? 'все пользователи — демо-номера +7 900 000-xx-xx' : `пользователей не из демо-набора: ${strangers} (номера не показываю) — проверьте, откуда они`);
    const pays = (await pg.query('SELECT provider, count(*)::int AS n FROM payments GROUP BY provider')).rows;
    const real = pays.filter((p) => p.provider !== 'dev');
    (real.length === 0 ? ok : bad)(real.length === 0 ? `платежи только тестовые (${pays.reduce((s, p) => s + p.n, 0)} шт., провайдер dev, без денег)` : `платежи не тестового провайдера: ${real.map((p) => `${p.provider} — ${p.n}`).join(', ')}`);

    console.log('\n3. Тестовые учётные записи');
    for (const [phone, who] of DEMO.client) {
      const u = (await pg.query('SELECT status FROM users WHERE phone = $1', [phone])).rows[0];
      (u?.status === 'active' ? ok : bad)(`«Ковш на Час»: ${phone} — ${who}${u ? '' : ' — не найден'}`);
    }
    for (const [phone, who, role] of DEMO.partner) {
      const m = (await pg.query(`SELECT m.role, m.status, o.status AS org FROM users u JOIN organization_members m ON m.user_id = u.id
        JOIN organizations o ON o.id = m.org_id WHERE u.phone = $1 AND m.role = $2 AND m.status = 'active' LIMIT 1`, [phone, role])).rows[0];
      (m ? ok : bad)(`«Партнёр»: ${phone} — ${who}${m ? '' : ' — нет активного участия в компании'}`);
    }
    for (const [appName, phone] of Object.entries(LOGIN_CHECK)) {
      const label = appName === 'client' ? '«Ковш на Час»' : '«Партнёр»';
      const req = await http('POST', `${API}/api/v1/auth/otp/request`, { phone, app: appName });
      if (req.status >= 300) { bad(`${label}: запрос кода для ${phone} — ответ ${req.status} ${req.json?.message ?? ''}`); continue; }
      let code = null;
      for (let i = 0; i < 20 && !code; i++) {
        const last = (await redis.lrange('dev:sms:outbox', 0, 20)).map((r) => JSON.parse(r)).find((m) => m.phone === phone);
        code = last?.text.match(/(\d{6})/)?.[1] ?? null;
        if (!code) await sleep(300);
      }
      if (!code) { bad(`${label}: код для ${phone} не найден в «Тестовых SMS»`); continue; }
      const ver = await http('POST', `${API}/api/v1/auth/otp/verify`, { phone, app: appName, code });
      if (!ver.json?.accessToken) { bad(`${label}: вход ${phone} — ответ ${ver.status} ${ver.json?.message ?? ''}`); continue; }
      const probe = appName === 'client' ? '/api/v1/me' : '/api/v1/partner/memberships';
      const me = await http('GET', `${API}${probe}`, null, { authorization: `Bearer ${ver.json.accessToken}` });
      (me.status === 200 ? ok : bad)(`${label}: вход по коду работает (проверено на ${phone})`);
      await http('POST', `${API}/api/v1/auth/logout`, { refreshToken: ver.json.refreshToken }, { authorization: `Bearer ${ver.json.accessToken}` });
    }
    info('коды входа для телефонов — в админке: Система → Тестовые SMS');
  } finally {
    await pg.end();
    redis.disconnect();
  }

  console.log('\n4. Доступ к API из интернета');
  const h = await http('GET', `${API}/api/v1/health`).catch((e) => ({ status: 0, text: String(e) }));
  if (h.json?.status === 'ok') ok(`${API} отвечает без входа в GitHub (${process.env.CODESPACE_NAME ? 'запрос прошёл через публичный адрес GitHub — так же пойдёт запрос с телефона' : 'локальная проверка'})`);
  else if (h.status === 302 || h.status === 401 || /github\.com\/login/.test(h.headers?.get?.('location') ?? '')) bad(`${API} требует вход в GitHub — порт 3000 не публичный (вкладка PORTS → правый клик → Port Visibility → Public)`);
  else bad(`${API} не отвечает: ${h.status} ${String(h.text).slice(0, 120)}`);
  if (!process.env.CODESPACE_NAME) info('не в Codespaces: доступность с мобильного интернета здесь не проверить');

}

/** 5. По публичному адресу QR-кода отдаётся нужное приложение, и оно обращается к API этого стенда. */
async function checkApp(app, API) {
  {
    const a = APPS[app];
    if (!a) { bad('укажите приложение: client или partner'); return; }
    const url = publicUrl(a.port);
    console.log(`\n5. Приложение «${a.name}» по адресу ${url}`);
    let man = null;
    for (let i = 0; i < 90 && !man; i++) {
      const r = await http('GET', url, null, { accept: 'application/expo+json,application/json', 'expo-platform': 'ios' }).catch(() => null);
      if (r?.json) man = r.json;
      else await sleep(2000);
    }
    if (!man) { bad(`по адресу ${url} приложение не отдаётся — порт ${a.port} не публичный или сервер Expo ещё не запустился`); return; }
    const cfg = man.extra?.expoClient ?? man;
    (cfg.name === a.name && cfg.slug === a.slug ? ok : bad)(`по этому адресу открывается «${cfg.name}» (${cfg.slug})`);
    const bundle = String(man.launchAsset?.url ?? '');
    (bundle.startsWith(url) ? ok : bad)(`код приложения загружается с ${bundle.split('/').slice(0, 3).join('/') || '(нет адреса)'}`);
    // Адрес API зашит в код приложения при сборке — убеждаемся, что это API этого Codespace.
    const js = bundle ? await fetch(bundle).then((r) => r.text()).catch(() => '') : '';
    (js.includes(API) ? ok : bad)(js.includes(API) ? `приложение обращается к ${API}` : `в коде приложения не найден адрес ${API}`);
  }
}

main()
  .catch((e) => { failed++; console.log(`  ✘ ошибка проверки: ${e.message}`); })
  .finally(() => {
    console.log(failed ? `\nПроверка НЕ пройдена: замечаний — ${failed}. Не раздавайте приложения, пока не исправлено.\n` : '\nПроверка пройдена.\n');
    process.exitCode = failed ? 1 : 0;
  });
