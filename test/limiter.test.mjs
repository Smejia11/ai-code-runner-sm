// Cola de arranques: cuántos sandboxes arrancan a la vez y en qué orden.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setImmediate } from "node:timers";
import { LaunchLimiter } from "../dist/limiter.js";

const turn = () => new Promise((r) => setImmediate(r));
const turns = async (n) => { for (let i = 0; i < n; i++) await turn(); };

describe("LaunchLimiter", () => {
  test("nunca concede más turnos que el máximo y sigue al liberar", async () => {
    const l = new LaunchLimiter(2);
    const got = [];
    for (let i = 0; i < 5; i++) l.acquire("run").then((release) => got.push(release));
    await turns(10);
    assert.equal(got.length, 2);
    got[0]();
    got[0](); // liberar dos veces no concede un turno de más
    await turns(10);
    assert.equal(got.length, 3);
    got[1]();
    got[2]();
    await turns(10);
    assert.equal(got.length, 5);
  });

  test("concede uno por vuelta del event loop, para no encadenar spawn", async () => {
    const l = new LaunchLimiter(10);
    let n = 0;
    let max = 0;
    let inTurn = 0;
    for (let i = 0; i < 10; i++) l.acquire("run").then(() => { n++; max = Math.max(max, ++inTurn); });
    while (n < 10) { inTurn = 0; await turn(); }
    assert.equal(max, 1);
  });

  test("las ejecuciones pasan antes que la reposición del pool", async () => {
    const l = new LaunchLimiter(1);
    const order = [];
    const first = await l.acquire("run");
    for (const p of ["refill", "refill", "run", "run"]) l.acquire(p).then((release) => { order.push(p); release(); });
    first();
    await turns(20);
    assert.deepEqual(order, ["run", "run", "refill", "refill"]);
  });

  test("un arranque colgado libera su turno al vencer el plazo", async () => {
    const l = new LaunchLimiter(1, 30);
    await l.acquire("run");
    const release = await l.acquire("run");
    release();
  });

  test("una ejecución en cola mantiene vivo al programa; una reposición no", () => {
    const code = (p) => `import { LaunchLimiter } from ${JSON.stringify(new URL("../dist/limiter.js", import.meta.url).href)};
      const l = new LaunchLimiter(1, 200); await l.acquire("run");
      l.acquire("${p}").then(() => console.log("concedido"));`;
    const out = (p) => spawnSync(process.execPath, ["--input-type=module", "-e", code(p)], { encoding: "utf8" }).stdout;
    assert.equal(out("run"), "concedido\n");
    assert.equal(out("refill"), "");
  });

  test("cancelar saca de la cola sin gastar turno", async () => {
    const l = new LaunchLimiter(1);
    const first = await l.acquire("run");
    const c = new AbortController();
    const cancelled = l.acquire("refill", c.signal);
    c.abort();
    assert.equal(await cancelled, undefined);
    assert.equal(await l.acquire("refill", c.signal), undefined);
    first();
    (await l.acquire("run"))();
  });

  test("rechaza un máximo inválido", () => {
    for (const n of [0, 1.5, NaN]) assert.throws(() => new LaunchLimiter(n), TypeError);
  });
});
