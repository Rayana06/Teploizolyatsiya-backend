import assert from 'node:assert/strict';
import Redis from 'ioredis';

const base = 'http://127.0.0.1:3101/api';
const query = 'page=1&limit=12&maxPriceRubM2=250&insulationType=Минвата&view=rich';
const get = async (path, cookie) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
const on = await (await get(`/insulation-materials?${query}&indexMode=on`)).json();
const off = await (await get(`/insulation-materials?${query}&indexMode=off`)).json();
assert.equal(on.count, 12);
assert.ok(on.total > 1000);
assert.equal(on.total, off.total);
assert.equal(on.plan, 'Index Scan');
assert.equal(off.plan, 'Seq Scan');
const page2 = await (await get(`/insulation-materials?${query.replace('page=1', 'page=2')}&indexMode=on`)).json();
assert.equal(page2.page, 2);
assert.ok(!page2.items.some((card) => on.items.some((first) => first.id === card.id)));
const details = await (await get(`/insulation-materials/${page2.items[0].id}`)).json();
assert.equal(details.id, page2.items[0].id);
assert.equal((await get('/insulation-materials?limit=101')).status, 400);

const firstResponse = await get('/insulation-materials/feed?view=rich');
assert.equal(firstResponse.status, 200);
const cookie = firstResponse.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie?.startsWith('feedSessionId='));
let card = await firstResponse.json();
const ids = new Set([card.id]);
assert.equal(card.feedPosition, 1);
const redis = new Redis({ host: '127.0.0.1', port: 6380 });
try {
  assert.equal(await redis.llen(`feed:${cookie.split('=')[1]}`), 100);
  for (let position = 2; position <= 100; position++) {
    const response = await get(`/insulation-materials/feed/${card.id}?next=true&view=rich`, cookie);
    assert.equal(response.status, 200);
    card = await response.json();
    assert.equal(card.feedPosition, position);
    assert.ok(!ids.has(card.id));
    ids.add(card.id);
  }
  const next = await (await get(`/insulation-materials/feed/${card.id}?next=true&view=rich`, cookie)).json();
  assert.equal(next.feedPosition, 1);
  assert.equal(next.feedBatch, 2);
  assert.equal(next.feedSequence, 101);
  assert.equal(await redis.llen(`feed:${cookie.split('=')[1]}`), 100);

  const login = await fetch(`${base}/users/authenticate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'user1@teploshchit.local', password: 'Teplo123!' }) });
  assert.equal(login.status, 200);
  const authCookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(authCookie?.startsWith('indexSessionId='));
  const authCard = await (await get('/insulation-materials/feed?view=rich', authCookie)).json();
  assert.equal(authCard.feedPosition, 1);
  assert.equal(await redis.llen(`feed:${authCookie.split('=')[1]}`), 100);
  console.log({ total: on.total, indexed: `${on.queryMs} мс / ${on.plan}`, withoutIndex: `${off.queryMs} мс / ${off.plan}`, guestCards: ids.size, nextBatch: next.feedBatch, authenticatedFeed: true });
} finally {
  await redis.quit();
}
