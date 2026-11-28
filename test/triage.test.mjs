import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createTriageServer } from "../server.mjs";

let server;
let origin;

before(async () => {
  server = createTriageServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

async function post(body, signal) {
  const response = await fetch(`${origin}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal,
  });
  assert.match(response.headers.get("content-type"), /application\/json/);
  return { status: response.status, body: await response.json() };
}

for (const [label, body] of [
  ["пустое тело", ""],
  ["битый JSON", "{broken"],
  ["нет поля text", "{}"],
  ["null вместо объекта", "null"],
  ["массив вместо объекта", "[]"],
  ["пустая строка", JSON.stringify({ text: "" })],
  ["только пробельные символы", JSON.stringify({ text: " \t\n\u00a0" })],
  ["число вместо текста", JSON.stringify({ text: 17 })],
  ["null вместо текста", JSON.stringify({ text: null })],
]) {
  test(`некорректный ввод: ${label}`, async () => {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  });
}

for (const [text, topic] of [
  ["  Где моя ДОСТАВКА? ", "delivery"],
  ["Какая цена заказа?", "pricing"],
  ["Хочу уточнить детали.", "other"],
]) {
  test(`готовый черновик: ${topic}`, async () => {
    const result = await post(JSON.stringify({ text }));
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.body).sort(), ["draft", "status", "topic"]);
    assert.equal(result.body.status, "ready");
    assert.equal(result.body.topic, topic);
    assert.equal(typeof result.body.draft, "string");
    assert.ok(result.body.draft.trim());
  });
}

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
  test(`ручной разбор: ${marker}`, async () => {
    // Имитатор ждёт 1,2 с. Оставляем запас на HTTP и загрузку CI.
    const signal = marker === "[timeout]" ? AbortSignal.timeout(900) : undefined;
    const result = await post(JSON.stringify({ text: `Доставка ${marker}` }), signal);
    assert.deepEqual(result, {
      status: 200,
      body: { status: "manual_review", topic: null, draft: null },
    });
  });
}

test("страница доступна, неизвестный маршрут возвращает 404", async () => {
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Разобрать заявку/);
  const missing = await fetch(`${origin}/api/missing`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { status: "not_found" });
});
