import { MigrationInterface, QueryRunner } from 'typeorm';

export const seedEnglishDescriptions = `
      UPDATE insulation_materials AS material SET short_description_en = seed.description
      FROM (VALUES
        ('technolight-optima-50.jpg', 'Cutaway of a wooden attic with yellow mineral wool between open ceiling joists.'),
        ('technolight-extra-50.jpg', 'Pitched roof cutaway with red tiles and a layer of yellow basalt wool insulation.'),
        ('rafinad-therm-50.jpg', 'Turquoise Rafinad packaging with black dots next to smooth white foam sheets.'),
        ('rafinad-facade-50.jpg', 'A stack of grooved white polystyrene facade boards beside turquoise Rafinad packs.'),
        ('logicpir-banya-50.jpg', 'Stacked green PIR insulation boards with printed silver foil facing for saunas.'),
        ('logicpir-skhm-50.jpg', 'Two green PIR foam insulation panels with plain silver foil facing and no print.')
      ) AS seed(image, description)
      WHERE material.insulation_material_id BETWEEN 1 AND 6
        AND material.short_description_en IS NULL
        AND material.image_url IN (seed.image, '/insulation-materials-assets/products/' || seed.image)
    `;

export class AddEnglishDescription1795800000000 implements MigrationInterface {
  name = 'AddEnglishDescription1795800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE insulation_materials
        ADD COLUMN short_description_en varchar(100),
        ADD CONSTRAINT ck_insulation_material_description_en CHECK (
          char_length(short_description_en) BETWEEN 50 AND 100
          AND short_description_en ~ '[A-Za-z]'
          AND short_description_en !~ '[^A-Za-z0-9 .,()/''-]'
        )
    `);
    await queryRunner.query(seedEnglishDescriptions);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE insulation_materials DROP COLUMN short_description_en');
  }
}
