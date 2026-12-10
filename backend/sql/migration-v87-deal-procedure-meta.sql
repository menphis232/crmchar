-- Etiqueta de estado MX y nombre a quién queda el trámite (para el perito)
ALTER TABLE crm_deals
  ADD COLUMN procedure_state VARCHAR(64) NULL,
  ADD COLUMN procedure_holder_name VARCHAR(180) NULL;
