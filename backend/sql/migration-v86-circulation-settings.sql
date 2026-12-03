-- Día de restricción de circulación configurado por el gestor (aplica a sus clientes)
ALTER TABLE users ADD COLUMN circulation_settings JSON NULL;
