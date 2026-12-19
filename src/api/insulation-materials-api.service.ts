import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Redis from 'ioredis';
import { InsulationMaterialLike } from '../database/entities/insulation-materials-like.entity';
import { InsulationMaterial, InsulationMaterialStatus } from '../database/entities/insulation-materials.entity';
import { MinioStorageService, UploadedMediaFile } from '../storage/minio-storage.service';
import { InsulationMaterialSerializer } from './insulation-material.serializer';

interface CreateMaterialInput {
  name?: string;
  shortDescription?: string;
  insulationType?: string;
  thicknessMm?: string | number;
  [key: string]: unknown;
}

@Injectable()
export class InsulationMaterialsApiService implements OnModuleDestroy {
  private readonly serializer: InsulationMaterialSerializer;
  private readonly feedRedis = new Redis({ host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379), lazyConnect: true, maxRetriesPerRequest: 1 });

  constructor(
    // ДЛЯ ЗАЩИТЫ: Repository — это ORM TypeORM. Через него код работает с таблицами без ручного SQL.
    @InjectRepository(InsulationMaterial) private readonly materials: Repository<InsulationMaterial>,
    @InjectRepository(InsulationMaterialLike) private readonly likes: Repository<InsulationMaterialLike>,
    private readonly dataSource: DataSource,
    private readonly storage: MinioStorageService,
  ) {
    this.serializer = new InsulationMaterialSerializer(storage);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.feedRedis.status !== 'end') await this.feedRedis.quit();
  }

  private rejectSystemFields(body: Record<string, unknown>): void {
    // Системные поля нельзя присылать с клиента: их рассчитывает бизнес-логика сервера.
    const forbidden = [
      'id', 'insulationMaterialId', 'insulation_material_id', 'status',
      'creatorId', 'creator_id', 'moderatorId', 'moderator_id',
      'createdAt', 'created_at', 'publishedAt', 'published_at', 'completedAt', 'completed_at',
    ];
    const received = forbidden.filter(field => body[field] !== undefined);
    if (received.length) throw new BadRequestException(`Системные поля запрещены: ${received.join(', ')}`);
  }

  private publishedQuery(): SelectQueryBuilder<InsulationMaterial> {
    // Общая часть запросов каталога и ленты: draft и deleted никогда не уходят клиенту.
    return this.materials.createQueryBuilder('material')
      .where('material.status = :status', { status: InsulationMaterialStatus.Published });
  }

  private async likeCounts(entities: InsulationMaterial[]): Promise<Map<number, number>> {
    if (!entities.length) return new Map();
    const rows = await this.likes.createQueryBuilder('like')
      .innerJoin('like.insulationMaterial', 'material')
      .select('material.insulationMaterialId', 'materialId')
      .addSelect('COUNT(like.insulationMaterialLikeId)', 'likeCount')
      .where('material.insulationMaterialId IN (:...ids)', { ids: entities.map(entity => entity.insulationMaterialId) })
      .groupBy('material.insulationMaterialId')
      .getRawMany<{ materialId: string; likeCount: string }>();
    return new Map(rows.map(row => [Number(row.materialId), Number(row.likeCount)]));
  }

  private async serializeList(entities: InsulationMaterial[], currentUserId?: number, rich = false) {
    // Для каталога считаем лайки, но не ищем liked: этот признак относится к ленте.
    const likeCounts = await this.likeCounts(entities);
    return entities.map(material => this.serializer.serializeList(material, {
      currentUserId,
      likeCount: likeCounts.get(material.insulationMaterialId) ?? 0,
    }, rich));
  }

  private async serializeFeed(query: SelectQueryBuilder<InsulationMaterial>, currentUserId?: number, rich = false) {
    // Лента возвращает один элемент и отдельный признак liked: 0/1 для текущего пользователя.
    const entities = await query.getMany();
    const likeCounts = await this.likeCounts(entities);
    const likedRows = entities.length && currentUserId !== undefined ? await this.likes.createQueryBuilder('like')
      .innerJoin('like.insulationMaterial', 'material')
      .select('material.insulationMaterialId', 'materialId')
      .where('like.user = :currentUserId', { currentUserId })
      .andWhere('material.insulationMaterialId IN (:...ids)', { ids: entities.map(entity => entity.insulationMaterialId) })
      .getRawMany<{ materialId: number }>() : [];
    const likedIds = new Set(likedRows.map(row => Number(row.materialId)));
    return entities.map(material => this.serializer.serializeFeed(material, {
      currentUserId,
      likeCount: likeCounts.get(material.insulationMaterialId) ?? 0,
      liked: likedIds.has(material.insulationMaterialId),
    }, rich));
  }

  async list(query: Record<string, string | undefined>, currentUserId?: number) {
    // Фильтрация выполняется на бэкенде до чтения результата из БД.
    const page = query.page === undefined ? 1 : Number(query.page);
    const limit = query.limit === undefined ? 12 : Number(query.limit);
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (page - 1) * limit > 2_000_000) {
      throw new BadRequestException('page: положительное целое, limit: от 1 до 100');
    }
    if (query.indexMode !== undefined && query.indexMode !== 'on' && query.indexMode !== 'off') throw new BadRequestException('indexMode: on или off');
    const builder = this.publishedQuery().orderBy('material.priceRubM2', 'ASC', 'NULLS LAST').addOrderBy('material.insulationMaterialId', 'ASC');
    if (query.maxThicknessMm !== undefined) {
      const value = Number(query.maxThicknessMm);
      if (!Number.isInteger(value) || value < 1 || value > 1000) throw new BadRequestException('maxThicknessMm: целое число от 1 до 1000');
      builder.andWhere('material.thicknessMm <= :maxThicknessMm', { maxThicknessMm: value });
    }
    if (query.hasEnglishDescription === 'true') builder.andWhere('material.shortDescriptionEn IS NOT NULL');
    if (query.insulationType?.trim()) builder.andWhere('material.insulationType = :insulationType', { insulationType: query.insulationType.trim() });
    if (query.search?.trim()) builder.andWhere('LOWER(material.name) LIKE LOWER(:search)', { search: `%${query.search.trim()}%` });
    if (query.maxPriceRubM2 !== undefined) {
      const maxPriceRubM2 = Number(query.maxPriceRubM2);
      if (!Number.isFinite(maxPriceRubM2) || maxPriceRubM2 < 0) throw new BadRequestException('Некорректная максимальная цена');
      builder.andWhere('material.priceRubM2 <= :maxPriceRubM2', { maxPriceRubM2 });
    }
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      if (query.indexMode === 'off') {
        await runner.query('SET LOCAL enable_indexscan = off');
        await runner.query('SET LOCAL enable_indexonlyscan = off');
        await runner.query('SET LOCAL enable_bitmapscan = off');
      } else if (query.indexMode === 'on') {
        await runner.query('SET LOCAL enable_seqscan = off');
      }
      builder.setQueryRunner(runner);
      const total = await builder.getCount();
      const start = performance.now();
      const entities = await builder.skip((page - 1) * limit).take(limit).getMany();
      const queryMs = Math.round((performance.now() - start) * 100) / 100;
      const items = await this.serializeList(entities, currentUserId, query.view === 'rich');
      const [sql, params] = builder.getQueryAndParameters();
      const explain = await runner.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
      await runner.commitTransaction();
      const plan = JSON.stringify(explain[0]['QUERY PLAN'][0].Plan);
      return { items, count: items.length, total, page, limit, totalPages: Math.ceil(total / limit), queryMs, indexMode: query.indexMode || 'auto', plan: plan.match(/Index Only Scan|Index Scan|Bitmap Index Scan|Seq Scan/)?.[0] || 'другой план' };
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  async feed(rawId?: string, next?: string, currentUserId?: number, rich = false, feedSessionId?: string) {
    // Без id и параметров начинается просмотр случайной партии из 100 опубликованных услуг.
    // Для кнопки «Далее» обязательны одновременно id текущего элемента и next=true.
    if (next !== undefined && next !== 'true') throw new BadRequestException('next может быть только true');
    if (rawId !== undefined && !/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Услуга не найдена');
    const id = rawId ? Number(rawId) : undefined;
    if (id !== undefined && next !== 'true') throw new BadRequestException('Для URL с id требуется параметр next=true');
    if (id === undefined && next === 'true') throw new BadRequestException('Для next=true требуется id текущей услуги в URL');
    if (!feedSessionId) throw new BadRequestException('Нет сессии ленты');
    const key = `feed:${feedSessionId}`;
    const stateKey = `${key}:state`;
    let state = await this.feedRedis.hgetall(stateKey);
    let cards = await this.feedRedis.lrange(key, 0, -1);
    const needBatch = !cards.length || state.position === undefined || (next === 'true' && Number(state.position) >= cards.length - 1);
    if (cards.length && state.position !== undefined && next === 'true' && Number(JSON.parse(cards[Number(state.position)]).id) !== id) throw new BadRequestException('Лента изменилась: перезагрузите страницу');
    if (needBatch) {
      const rows = await this.dataSource.query(`SELECT insulation_material_id AS id FROM insulation_materials WHERE status = 'published' ORDER BY random() LIMIT 100`);
      const ids = rows.map((row: { id: number }) => Number(row.id));
      if (!ids.length) throw new NotFoundException('Услуга не найдена');
      const entities = await this.materials.createQueryBuilder('material').where('material.insulationMaterialId IN (:...ids)', { ids }).getMany();
      const byId = new Map(entities.map(entity => [entity.insulationMaterialId, entity]));
      const counts = await this.likeCounts(entities);
      const liked = currentUserId === undefined ? new Set<number>() : new Set((await this.likes.createQueryBuilder('like').innerJoin('like.insulationMaterial', 'material').select('material.insulationMaterialId', 'id').where('like.user = :currentUserId', { currentUserId }).andWhere('material.insulationMaterialId IN (:...ids)', { ids }).getRawMany<{ id: number }>()).map(row => Number(row.id)));
      cards = ids.map((cardId: number) => {
        const material = byId.get(cardId)!;
        return JSON.stringify(this.serializer.serializeFeed(material, { currentUserId, likeCount: counts.get(cardId) ?? 0, liked: liked.has(cardId) }, true));
      });
      const batch = Number(state.batch || 0) + 1;
      const tx = this.feedRedis.multi().del(key).rpush(key, ...cards).expire(key, 3600).hset(stateKey, 'batch', batch, 'position', 0).expire(stateKey, 3600);
      await tx.exec();
      state = { batch: String(batch), position: '0' };
    }
    const position = next === 'true' && !needBatch ? Number(state.position) + 1 : Number(state.position);
    if (position >= cards.length) throw new NotFoundException('Услуга не найдена');
    await this.feedRedis.hset(stateKey, 'position', position);
    await this.feedRedis.expire(stateKey, 3600);
    await this.feedRedis.expire(key, 3600);
    const card = JSON.parse(cards[position]);
    if (!rich) for (const field of ['brand', 'application', 'priceRubM2', 'publishedAt']) delete card[field];
    return { ...card, feedPosition: position + 1, feedBatch: Number(state.batch), feedBatchSize: cards.length, feedSequence: (Number(state.batch) - 1) * 100 + position + 1 };
  }

  async media(rawId: string, kind: 'image' | 'video') {
    const notFound = () => new NotFoundException('Медиафайл не найден');
    if (!/^[1-9]\d{0,9}$/.test(rawId) || Number(rawId) > 2147483647) throw notFound();

    const material = await this.publishedQuery()
      .andWhere('material.insulationMaterialId = :id', { id: Number(rawId) })
      .getOne();
    const name = kind === 'image' ? material?.imageUrl : material?.videoUrl;
    const types: Record<string, string> = kind === 'image'
      ? { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' }
      : { mp4: 'video/mp4', webm: 'video/webm' };
    const staticPrefix = '/insulation-materials-assets/products/';
    const isStatic = name?.startsWith(staticPrefix);
    const filename = isStatic ? name!.slice(staticPrefix.length) : name;
    const extension = filename?.match(/^[a-z0-9._-]+\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    if (!filename || !extension || !Object.hasOwn(types, extension)) throw notFound();

    try {
      const stream = isStatic
        ? (await open(join(__dirname, '..', '..', 'public', 'products', filename))).createReadStream()
        : await this.storage.readObject(filename);
      return { stream, type: types[extension] };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'NoSuchKey' || code === 'ENOENT') throw notFound();
      throw error;
    }
  }

  async details(rawId: string, currentUserId?: number) {
    if (!/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Услуга не найдена');
    const material = await this.materials.findOneBy({ insulationMaterialId: Number(rawId), status: InsulationMaterialStatus.Published });
    if (!material) throw new NotFoundException('Услуга не найдена');
    const counts = await this.likeCounts([material]);
    return this.serializer.serializeList(material, { currentUserId, likeCount: counts.get(material.insulationMaterialId) ?? 0 }, true);
  }

  async draft(currentUserId: number) {
    // Частичный уникальный индекс в БД и эта проверка обеспечивают не более одного черновика.
    const material = await this.materials.findOneBy({ creatorId: currentUserId, status: InsulationMaterialStatus.Draft });
    return material ? this.serializer.serialize(material, { currentUserId }) : null;
  }

  async startDraft(currentUserId: number, body: Record<string, unknown>, image?: UploadedMediaFile, video?: UploadedMediaFile) {
    this.rejectSystemFields(body);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) throw new BadRequestException('Укажите название длиной до 120 символов');
    if (await this.materials.exist({ where: { creatorId: currentUserId, status: InsulationMaterialStatus.Draft } })) {
      throw new ConflictException('У пользователя уже есть черновик');
    }
    const imageName = image ? await this.storage.upload(image, 'image') : null;
    let videoName: string | null = null;
    try {
      videoName = video ? await this.storage.upload(video, 'video') : null;
      const material = await this.materials.save(this.materials.create({
        name, imageUrl: imageName, videoUrl: videoName, creatorId: currentUserId, status: InsulationMaterialStatus.Draft,
      }));
      return this.serializer.serialize(material, { currentUserId });
    } catch (error) {
      await Promise.all([this.storage.remove(imageName), this.storage.remove(videoName)]);
      throw error;
    }
  }

  async updateDraft(currentUserId: number, rawId: string, body: Record<string, unknown>) {
    this.rejectSystemFields(body);
    if (!/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Черновик не найден');
    const material = await this.materials.findOneBy({ insulationMaterialId: Number(rawId), status: InsulationMaterialStatus.Draft });
    if (!material) throw new NotFoundException('Черновик не найден');
    if (material.creatorId !== currentUserId) throw new ForbiddenException('Можно изменить только свой черновик');
    const shortDescription = typeof body.shortDescription === 'string' ? body.shortDescription.trim() : '';
    const insulationType = typeof body.insulationType === 'string' ? body.insulationType.trim() : '';
    const thicknessMm = Number(body.thicknessMm);
    const priceRubM2 = Number(body.priceRubM2);
    if (!shortDescription || shortDescription.length > 300) throw new BadRequestException('Описание: 1–300 символов');
    if (!insulationType || insulationType.length > 50) throw new BadRequestException('Тип: 1–50 символов');
    if (!Number.isInteger(thicknessMm) || thicknessMm < 1 || thicknessMm > 1000) throw new BadRequestException('Толщина: 1–1000 мм');
    if (!Number.isFinite(priceRubM2) || priceRubM2 <= 0) throw new BadRequestException('Цена должна быть больше нуля');
    material.shortDescription = shortDescription;
    material.insulationType = insulationType;
    material.thicknessMm = thicknessMm;
    material.priceRubM2 = priceRubM2.toFixed(2);
    material.brand = typeof body.brand === 'string' && body.brand.trim() ? body.brand.trim().slice(0, 100) : 'ТЕПЛОЩИТ';
    material.application = typeof body.application === 'string' && body.application.trim() ? body.application.trim().slice(0, 150) : 'Теплоизоляция здания';
    await this.materials.save(material);
    return this.serializer.serialize(material, { currentUserId });
  }

  async create(currentUserId: number, body: CreateMaterialInput, image: UploadedMediaFile | undefined, video: UploadedMediaFile | undefined) {
    this.rejectSystemFields(body);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const shortDescription = typeof body.shortDescription === 'string' ? body.shortDescription.trim() : '';
    const insulationType = typeof body.insulationType === 'string' ? body.insulationType.trim() : '';
    const thicknessMm = Number(body.thicknessMm);
    if (!name || name.length > 120) throw new BadRequestException('name: обязательная строка до 120 символов');
    if (!shortDescription || shortDescription.length > 300) throw new BadRequestException('shortDescription: обязательная строка до 300 символов');
    if (!insulationType || insulationType.length > 50) throw new BadRequestException('insulationType: обязательная строка до 50 символов');
    if (!Number.isInteger(thicknessMm) || thicknessMm < 1 || thicknessMm > 1000) throw new BadRequestException('thicknessMm: целое число от 1 до 1000');
    if (!image || !video) throw new BadRequestException('Передайте файлы image и video');
    const existing = await this.materials.findOneBy({ creatorId: currentUserId, status: InsulationMaterialStatus.Draft });
    if (existing) throw new ConflictException('У пользователя уже есть черновик');

    // Сначала файлы загружаются в MinIO, затем их сгенерированные имена сохраняются в PostgreSQL.
    const imageName = await this.storage.upload(image, 'image');
    let videoName: string | null = null;
    try {
      videoName = await this.storage.upload(video, 'video');
      const material = await this.materials.save(this.materials.create({
        name, shortDescription, insulationType, thicknessMm,
        imageUrl: imageName, videoUrl: videoName,
        creatorId: currentUserId, status: InsulationMaterialStatus.Draft,
      }));
      return this.serializer.serialize(material, { currentUserId });
    } catch (error) {
      // Компенсация: если видео или запись БД не сохранились, уже загруженные файлы удаляются из MinIO.
      await Promise.all([this.storage.remove(imageName), this.storage.remove(videoName)]);
      throw error;
    }
  }

  async publish(currentUserId: number, rawId: string, body: Record<string, unknown>) {
    this.rejectSystemFields(body);
    if (!/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Черновик не найден');
    if (Object.keys(body).length) throw new BadRequestException('Публикация не принимает изменяемые поля');
    const material = await this.materials.findOneBy({ insulationMaterialId: Number(rawId), status: InsulationMaterialStatus.Draft });
    if (!material) throw new NotFoundException('Черновик не найден');
    if (material.creatorId !== currentUserId) throw new ForbiddenException('Можно публиковать только свою услугу');
    // Разрешённый переход статуса только draft -> published, причём только для автора услуги.
    material.status = InsulationMaterialStatus.Published;
    material.publishedAt = new Date();
    await this.materials.save(material);
    return this.serializer.serialize(material, { currentUserId });
  }

  async softDelete(currentUserId: number, rawId: string) {
    if (!/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Услуга не найдена');
    const material = await this.materials.findOneBy({ insulationMaterialId: Number(rawId) });
    if (!material || material.status === InsulationMaterialStatus.Deleted) throw new NotFoundException('Услуга не найдена');
    if (material.creatorId !== currentUserId) throw new ForbiddenException('Можно удалять только свою услугу');
    // DELETE не удаляет строку физически: ORM выполняет UPDATE статуса и даты завершения.
    const result = await this.materials.createQueryBuilder()
      .update(InsulationMaterial)
      .set({ status: InsulationMaterialStatus.Deleted, completedAt: new Date() })
      .where('insulation_material_id = :id', { id: Number(rawId) })
      .andWhere('creator_id = :creatorId', { creatorId: currentUserId })
      .andWhere('status IN (:...statuses)', { statuses: [InsulationMaterialStatus.Draft, InsulationMaterialStatus.Published] })
      .execute();
    if (!result.affected) throw new NotFoundException('Услуга этого пользователя не найдена');
  }

  async setLike(currentUserId: number, rawId: string, rawLiked: unknown) {
    if (!/^[1-9]\d*$/.test(rawId)) throw new NotFoundException('Услуга не найдена');
    if (rawLiked !== 0 && rawLiked !== 1) throw new BadRequestException('liked должен быть числом 0 или 1');
    const material = await this.materials.findOneBy({ insulationMaterialId: Number(rawId), status: InsulationMaterialStatus.Published });
    if (!material) throw new NotFoundException('Опубликованная услуга не найдена');
    const userId = currentUserId;
    // ДЛЯ ЗАЩИТЫ: лайки хранятся в связующей таблице insulation_material_likes.
    // Транзакция гарантирует целостное добавление или удаление лайка.
    await this.dataSource.transaction(async manager => {
      if (rawLiked === 1) {
        // Уникальный индекс и orIgnore не дают одному пользователю поставить два одинаковых лайка.
        await manager.createQueryBuilder().insert().into(InsulationMaterialLike)
          .values({ user: { userId }, insulationMaterial: { insulationMaterialId: material.insulationMaterialId } })
          .orIgnore().execute();
      } else {
        await manager.createQueryBuilder().delete().from(InsulationMaterialLike)
          .where('user_id = :userId AND insulation_material_id = :materialId', { userId, materialId: material.insulationMaterialId }).execute();
      }
    });
    const likeCount = await this.likes.createQueryBuilder('like')
      .where('like.insulationMaterial = :materialId', { materialId: material.insulationMaterialId }).getCount();
    return { id: material.insulationMaterialId, liked: rawLiked, likeCount };
  }
}
