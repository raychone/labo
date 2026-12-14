-- A storno is an issued credit invoice, so its document and line amounts are
-- intentionally negative. The original billing constraints predate storno.
ALTER TABLE "billing_documents"
  DROP CONSTRAINT IF EXISTS "billing_documents_subtotal_minor_check",
  DROP CONSTRAINT IF EXISTS "billing_documents_discount_minor_check",
  DROP CONSTRAINT IF EXISTS "billing_documents_tax_minor_check",
  DROP CONSTRAINT IF EXISTS "billing_documents_total_minor_check";

ALTER TABLE "billing_document_lines"
  DROP CONSTRAINT IF EXISTS "billing_document_lines_unit_price_minor_check",
  DROP CONSTRAINT IF EXISTS "billing_document_lines_line_total_minor_check";
