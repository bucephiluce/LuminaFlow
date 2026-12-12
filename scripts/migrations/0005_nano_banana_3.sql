-- 0005_nano_banana_3.sql —— Nano Banana 3 原生比例、位图分层与多图片产物
ALTER TABLE generation_records
  ADD COLUMN image_aspect_ratio VARCHAR(16) NULL,
  ADD COLUMN image_layer_count INT NULL,
  ADD COLUMN image_assets JSON NULL;
