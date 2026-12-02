import { Client } from 'pg';
import { readFile } from 'node:fs/promises';
import Redis from 'ioredis';

if (process.env.POSTGRES_DB !== 'teploshchit_indexes' || Number(process.env.POSTGRES_PORT) !== 5544) {
  throw new Error('Заполнение разрешено только для отдельной БД teploshchit_indexes:5544');
}

const client = new Client({
  host: process.env.POSTGRES_HOST || '127.0.0.1',
  port: 5544,
  database: 'teploshchit_indexes',
  user: process.env.POSTGRES_USER || 'teploshchit_indexes',
  password: process.env.POSTGRES_PASSWORD || 'teploshchit_indexes',
});

// В карточках используются названия услуг и реальные характеристики, а не технические номера записей.
const catalogRows = `
  generated AS (
    SELECT n,
      (ARRAY['Минвата', 'Пенопласт', 'PIR-плита'])[1 + n % 3] AS insulation_type,
      (ARRAY[50, 80, 100, 120, 150])[1 + n % 5] AS thickness_mm,
      (ARRAY['фасада', 'кровли', 'пола', 'перекрытия', 'мансарды', 'цоколя', 'каркасной стены'])[1 + n % 7] AS application,
      (ARRAY['Технолайт Оптима', 'THERM FACADE', 'LOGICPIR Баня'])[1 + n % 3] AS product,
      (ARRAY['technolight-optima-50', 'rafinad-facade-50', 'logicpir-banya-50'])[1 + n % 3] AS media
    FROM generate_series(1, 100500) AS n
  ),
  catalog_rows AS (
    SELECT n,
      'Утепление ' || application || ' — ' || product || ', ' || thickness_mm || ' мм' AS name,
      'Монтаж теплоизоляции ' || product || ' для ' || application || '. Площадь работ: ' || (30 + n % 121) || ' м².' AS short_description,
      insulation_type, thickness_mm, application, product, media
    FROM generated
  )
`;

await client.connect();
try {
  const { rows: [{ old_count, total_count }] } = await client.query(`
    SELECT count(*) FILTER (WHERE name ~ '^Индекс-демо [0-9]{6}$')::int AS old_count,
      count(*)::int AS total_count FROM insulation_materials
  `);
  if (old_count > 0) {
    await client.query('BEGIN');
    const result = await client.query(`
      WITH ${catalogRows}
      UPDATE insulation_materials AS material SET
        name = rows.name,
        short_description = rows.short_description,
        image_url = '/insulation-materials-assets/products/' || rows.media || '.jpg',
        video_url = '/insulation-materials-assets/products/' || rows.media || '.mp4',
        brand = rows.product,
        application = 'Теплоизоляция ' || rows.application
      FROM catalog_rows AS rows
      WHERE material.name ~ '^Индекс-демо [0-9]{6}$'
        AND right(material.name, 6)::int = rows.n
    `);
    await client.query('COMMIT');
    console.log(`Переименованы ${result.rowCount} услуг в отдельной БД`);
  } else if (total_count < 100000) {
    await client.query('BEGIN');
    const { rows: [{ user_count }] } = await client.query('SELECT count(*)::int AS user_count FROM users');
    if (user_count === 0) await client.query(await readFile(new URL('../database/adminer-seed.sql', import.meta.url), 'utf8'));
    await client.query(`
      WITH ${catalogRows}
      INSERT INTO insulation_materials
        (name, short_description, status, image_url, video_url, insulation_type, thickness_mm,
         creator_id, published_at, price_rub_m2, brand, application)
      SELECT name, short_description, 'published'::insulation_material_status,
        '/insulation-materials-assets/products/' || media || '.jpg',
        '/insulation-materials-assets/products/' || media || '.mp4',
        insulation_type, thickness_mm, 1 + n % 25,
        now() - (n % 365) * interval '1 day',
        (100 + ((n * 73) % 147000) / 100.0)::numeric(10,2),
        product, 'Теплоизоляция ' || application
      FROM catalog_rows
    `);
    await client.query('COMMIT');
    console.log('Созданы 100500 услуг в отдельной БД');
  } else {
    console.log(`Каталог уже заполнен: ${total_count} услуг`);
  }
  await client.query('ANALYZE insulation_materials');
  const redis = new Redis({ host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6380) });
  try {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', 'feed:*', 'COUNT', 100);
      cursor = nextCursor;
      for (const key of keys) {
        if (key.endsWith(':state') || await redis.type(key) !== 'list') continue;
        const firstCard = await redis.lindex(key, 0);
        if (firstCard && JSON.parse(firstCard).name?.startsWith('Индекс-демо ')) await redis.del(key, `${key}:state`);
      }
    } while (cursor !== '0');
  } finally {
    await redis.quit();
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
