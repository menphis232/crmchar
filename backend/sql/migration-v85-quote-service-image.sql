-- v85: foto personalizada del trámite en cada cotización
ALTER TABLE crm_quotes
  ADD COLUMN service_image_url VARCHAR(500) NULL;
