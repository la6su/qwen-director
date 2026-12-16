#!/usr/bin/env node
/**
 * : браузерная проверка мастера Solar blocking (запускает координатор).
 *
 * Окружение:
 *   BASE_URL        — обязателен; только loopback (127.0.0.1/localhost),
 *                     изолированный web dev server. PROXY-цель dev server
 *                     должна указывать на свободный/недоступный порт, чтобы
 *                     в рабочий API не ушло ни одного запроса.
 *   SCREENSHOT_DIR  — каталог скриншотов (по умолчанию .data/smoke-solar-wizard).
 *   PLAYWRIGHT_PATH — локальный путь к пакету playwright (абсолютный), если
 *                     зависимость не установлена в проект; без установки.
 *
 * Скрипт открывает мастер, загружает встроенный пресет «Blender → SolarRenderer
 * H3 · Steppe ×2» (ожидая новый шаг через locator заголовка, без sleep),
 * подтверждает read-only привязки UI с реальными ID (LoadVideo 8, LoadImage 10,
 * SaveVideo 22), ясный блок Steppe ×2 без отказов на успешном пути,
 * сохраняет скриншот .wizard-panel и проверяет, что страница не отправляла
 * POST/PUT/PATCH/DELETE.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const baseUrl = process.env.BASE_URL?.trim() ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(baseUrl)) {
  console.error('BASE_URL должен быть задан и указывать на loopback изолированного web dev server (например, http://127.0.0.1:5173).');
  process.exit(2);
}
const screenshotDir = resolve(process.env.SCREENSHOT_DIR?.trim() || '.data/smoke-solar-wizard');
const playwrightPath = process.env.PLAYWRIGHT_PATH?.trim();
if (playwrightPath && !isAbsolute(playwrightPath)) {
  console.error('PLAYWRIGHT_PATH должен быть абсолютным путём к локальному playwright.');
  process.exit(2);
}
await mkdir(screenshotDir, { recursive: true });

const { chromium } = await import(playwrightPath || 'playwright');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  page.setDefaultTimeout(20_000);
  const writeMethods = [];
  page.on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writeMethods.push(`${request.method()} ${request.url()}`);
  });

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  // панель «Инструменты» → мастер импорта workflow. Координатор проверил:
  // «Инструменты» — это getByRole('button'), не link; локатор #tools-offcanvas
  // не используется, кнопка мастера ищется по роли во всей странице.
  await page.getByRole('button', { name: 'Инструменты', exact: true }).first().click();
  await page.getByRole('button', { name: 'Импортировать workflow' }).first().click();
  // встроенный пресет без ручного JSON
  await page.getByRole('button', { name: /Blender → SolarRenderer H3 · Steppe ×2/ }).first().click();

  // Пресет подгружается через async import: сразу после клика в DOM ещё старый
  // экран. Ждём видимость нового шага через locator заголовка, без sleep.
  await page.locator('.wizard-panel h3', { hasText: 'Блокинг в Blender' }).first().waitFor({ state: 'visible', timeout: 20_000 });

  // Заголовок solar-шага короткий; название профиля с Steppe — в поле ввода.
  const heading = (await page.locator('.wizard-panel h3').innerText()).trim();
  assert.equal(heading, 'Блокинг в Blender', `заголовок мастера: ${heading}`);
  const profileName = await page.locator('.wizard-panel input').first().inputValue();
  assert.equal(profileName, 'Blender → SolarRenderer H3 · Steppe ×2');

  // Read-only привязки с реальными ID узлов пресета (8/10/22); на solar-пути
  // редактируемых полей ID больше нет.
  const rows = page.locator('.wizard-panel .solar-binding-row');
  assert.equal(await rows.count(), 3, 'три read-only строки привязок');
  const rowTexts = await rows.allInnerTexts();
  assert.match(rowTexts[0], /Блокинг/); assert.match(rowTexts[0], /LoadVideo 8/, 'единственный LoadVideo пресета — узел 8');
  assert.match(rowTexts[1], /Стартовый кадр/); assert.match(rowTexts[1], /LoadImage 10/, 'единственный LoadImage пресета — узел 10');
  assert.match(rowTexts[2], /Результат/); assert.match(rowTexts[2], /SaveVideo 22/, 'единственный SaveVideo пресета — узел 22');
  assert.equal(await page.locator('.wizard-panel label', { hasText: 'Image node IDs' }).count(), 0, 'на solar-пути нет поля Image node IDs');
  assert.equal(await page.locator('.wizard-panel label', { hasText: 'Video node IDs' }).count(), 0, 'на solar-пути нет поля Video node IDs');

  // Steppe ×2 уже в пресетe: один ясный блок, без «повторный апскейл
  // отклоняется»/двойного увеличения на успешном пути.
  const summary = await page.locator('.wizard-panel').innerText();
  const steppeBlock = (await page.locator('.wizard-panel .solar-binding-block').innerText()).trim();
  assert.equal(steppeBlock, 'Steppe ×2 · 1280×2304 · 24 кадр/с · без звука');
  assert.equal(await page.locator('.wizard-panel .solar-binding-block').count(), 1, 'блок Steppe не дублируется');
  assert.doesNotMatch(summary, /отклоняется|двойн|уже есть узлы/, 'на успешном пути нет отказов апскейла');

  await page.locator('.wizard-panel').screenshot({ path: resolve(screenshotDir, 'solar-wizard-preset.png') });
  assert.deepEqual(writeMethods, [], `страница не должна отправлять записи в API: ${writeMethods.join('; ')}`);
  console.log(`OK: solar wizard preset smoke; скриншот ${resolve(screenshotDir, 'solar-wizard-preset.png')}`);
} finally {
  await browser.close();
}