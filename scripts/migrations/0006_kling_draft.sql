-- 0006_kling_draft.sql —— Kling 4.5 样片转正片：转正任务的源样片 draft_id 与样片任务产出的 sample_id
ALTER TABLE generation_records
  ADD COLUMN draft_id VARCHAR(64) NULL,
  ADD COLUMN sample_id VARCHAR(64) NULL;
