-- v84: catálogo personalizado de marcas, modelos, submodelos y años de vehículos
CREATE TABLE IF NOT EXISTS vehicle_catalog_entries (
  id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  vehicle_type VARCHAR(10) NOT NULL DEFAULT 'auto',
  make VARCHAR(100) NOT NULL,
  model VARCHAR(120) NOT NULL,
  submodel VARCHAR(120) NULL,
  year_from SMALLINT NULL,
  year_to SMALLINT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_vcat_user (user_id),
  INDEX idx_vcat_type_make (vehicle_type, make)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
