import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCatalogIndex1795700000000 implements MigrationInterface {
  name = 'AddCatalogIndex1795700000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE INDEX ix_materials_catalog_price ON insulation_materials (status, price_rub_m2, insulation_material_id)');
    await queryRunner.query('CREATE INDEX ix_materials_catalog_type_price ON insulation_materials (status, insulation_type, price_rub_m2, insulation_material_id)');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX ix_materials_catalog_type_price');
    await queryRunner.query('DROP INDEX ix_materials_catalog_price');
  }
}
