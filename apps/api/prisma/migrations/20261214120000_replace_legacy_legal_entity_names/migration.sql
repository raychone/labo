-- Keep the two legal/financial contexts and their records intact, but present
-- them exclusively by their canonical codes: CDT and NG.

UPDATE "legal_entities"
SET
  "display_name" = "code",
  "updated_at" = CURRENT_TIMESTAMP
WHERE "code" IN ('CDT', 'NG')
  AND "display_name" IS DISTINCT FROM "code";

UPDATE "legal_entity_settings" AS settings
SET
  "legal_name" = entity."code",
  "updated_at" = CURRENT_TIMESTAMP
FROM "legal_entities" AS entity
WHERE settings."legal_entity_id" = entity."id"
  AND entity."code" IN ('CDT', 'NG')
  AND settings."legal_name" IS DISTINCT FROM entity."code";

UPDATE "work_cycles" AS cycle
SET
  "execution_legal_entity_name_snapshot" = entity."code",
  "execution_snapshot_json" = CASE
    WHEN cycle."execution_snapshot_json" #> '{executionLegalEntity,displayName}' IS NULL
      THEN cycle."execution_snapshot_json"
    ELSE jsonb_set(
      cycle."execution_snapshot_json",
      '{executionLegalEntity,displayName}',
      to_jsonb(entity."code"),
      false
    )
  END,
  "updated_at" = CURRENT_TIMESTAMP
FROM "legal_entities" AS entity
WHERE cycle."execution_legal_entity_id" = entity."id"
  AND entity."code" IN ('CDT', 'NG');

UPDATE "work_execution_snapshots" AS snapshot
SET "context_snapshot_json" = CASE
  WHEN snapshot."context_snapshot_json" #> '{executionLegalEntity,displayName}' IS NULL
    THEN snapshot."context_snapshot_json"
  ELSE jsonb_set(
    snapshot."context_snapshot_json",
    '{executionLegalEntity,displayName}',
    to_jsonb(entity."code"),
    false
  )
END
FROM "legal_entities" AS entity
WHERE snapshot."execution_legal_entity_id" = entity."id"
  AND entity."code" IN ('CDT', 'NG');

UPDATE "billing_documents" AS document
SET
  "legal_entity_name_snapshot" = entity."code",
  "updated_at" = CURRENT_TIMESTAMP
FROM "legal_entities" AS entity
WHERE document."legal_entity_id" = entity."id"
  AND entity."code" IN ('CDT', 'NG')
  AND document."legal_entity_name_snapshot" IS DISTINCT FROM entity."code";
