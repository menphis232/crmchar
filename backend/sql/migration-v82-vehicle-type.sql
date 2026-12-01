-- Tipo de vehículo en cartera: auto (default) o moto
ALTER TABLE contact_vehicles
  ADD COLUMN vehicle_type VARCHAR(10) NOT NULL DEFAULT 'auto'
  AFTER year;

CREATE INDEX idx_contact_vehicles_type ON contact_vehicles (user_id, vehicle_type);
