-- 0004_gpt_image_26.sql —— GPT Image 2.6 输出格式、规划力度、GIF 与透明背景参数
ALTER TABLE generation_records
  ADD COLUMN image_output_format VARCHAR(16) NULL,
  ADD COLUMN image_complexity VARCHAR(16) NULL,
  ADD COLUMN image_frame_count INT NULL,
  ADD COLUMN image_frame_duration_ms INT NULL,
  ADD COLUMN image_background VARCHAR(16) NULL;
