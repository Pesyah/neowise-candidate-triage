import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createTriageServer } from "../server.mjs";

let browser;
let server;
let origin;

before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  server = createTriageServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
  }
});

async function openPage(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin);
  return page;
}

async function submit(page, text) {
  await page.getByLabel("Текст заявки").fill(text);
  await page.getByRole("button", { name: "Разобрать заявку" }).click();
}

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
  test(`после успешного разбора ${marker} открывает пустой редактор`, async (t) => {
    const page = await openPage(t);
    const topic = page.getByLabel("Тема", { exact: true });
    const draft = page.getByLabel("Черновик ответа");
    await submit(page, "Когда доставка?");
    await page.getByText("Черновик готов. Проверьте ответ.").waitFor();
    assert.equal(await topic.inputValue(), "delivery");
    assert.ok((await draft.inputValue()).trim());

    const source = `Уточнить цену ${marker}`;
    await submit(page, source);
    await page.getByText(/Нужен ручной разбор/).waitFor();
    assert.equal(await page.getByLabel("Текст заявки").inputValue(), source);
    assert.equal(await topic.inputValue(), "");
    assert.equal(await draft.inputValue(), "");
    await topic.selectOption("pricing");
    await draft.fill("Проверю цену и вернусь с ответом.");
    assert.equal(await draft.inputValue(), "Проверю цену и вернусь с ответом.");
  });
}

test("пустая заявка возвращает фокус в поле без запроса к API", async (t) => {
  const page = await openPage(t);
  let requests = 0;
  page.on("request", (request) => {
    if (request.url() === `${origin}/api/triage`) requests++;
  });
  await submit(page, "  \n  ");
  await page.getByText("Введите текст заявки.").waitFor();
  assert.equal(await page.locator("#message:focus").count(), 1);
  assert.equal(await page.getByLabel("Черновик ответа").isVisible(), false);
  assert.equal(requests, 0);
});

test("при разрыве соединения менеджер может продолжить вручную", async (t) => {
  const page = await openPage(t);
  await page.route("**/api/triage", (route) => route.abort("failed"));
  await submit(page, "Где моя доставка?");
  await page.getByText(/Нужен ручной разбор/).waitFor();
  assert.equal(await page.getByLabel("Черновик ответа").inputValue(), "");
  assert.equal(await page.getByLabel("Черновик ответа").isEditable(), true);
});

for (const late of [
  { status: "ready", topic: "delivery", draft: "Старый ответ" },
  { status: "manual_review", topic: null, draft: null },
]) {
  test(`запоздалый ${late.status} сохраняет правки к новой заявке`, async (t) => {
    const page = await openPage(t);
    let releaseOld;
    const holdOld = new Promise((resolve) => { releaseOld = resolve; });
    t.after(releaseOld);
    const oldText = "Первая заявка";
    const newResult = { status: "ready", topic: "pricing", draft: "Новый ответ" };
    await page.route("**/api/triage", async (route) => {
      const isOld = route.request().postDataJSON().text === oldText;
      if (isOld) await holdOld;
      await route.fulfill({ json: isOld ? late : newResult });
    });
    const firstRequest = page.waitForRequest(`${origin}/api/triage`);
    await submit(page, oldText);
    await firstRequest;
    await submit(page, "Вторая заявка");
    await page.getByText("Черновик готов. Проверьте ответ.").waitFor();
    const draft = page.getByLabel("Черновик ответа");
    assert.equal(await draft.inputValue(), "Новый ответ");
    await draft.fill("Правка менеджера");

    const oldFinished = page.waitForEvent("requestfinished", (request) =>
      request.url() === `${origin}/api/triage` && request.postDataJSON().text === oldText);
    releaseOld();
    await oldFinished;
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByLabel("Тема", { exact: true }).inputValue(), "pricing");
    assert.equal(await draft.inputValue(), "Правка менеджера");
  });
}
