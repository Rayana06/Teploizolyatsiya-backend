import { MigrationInterface, QueryRunner } from 'typeorm';
import { seedEnglishDescriptions } from './1795800000000-add-english-description';

export class BackfillEnglishDescription1795900000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(seedEnglishDescriptions);
  }

  async down(): Promise<void> {
    // The catalog descriptions may have been edited after the backfill.
  }
}
