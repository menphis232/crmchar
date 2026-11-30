-- Guarda el servicio del catálogo en el trámite para que la foto/docs
-- sigan resolviendo aunque el título se personalice.
ALTER TABLE crm_deals ADD COLUMN gestor_service_id VARCHAR(36) NULL;
CREATE INDEX idx_crm_deals_gestor_service ON crm_deals (gestor_service_id);
