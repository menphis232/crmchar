-- v83: fecha en que la gestoría marcó como pagado el servicio al perito (módulo Finanzas del perito)
ALTER TABLE crm_deals
  ADD COLUMN perito_service_paid_at DATETIME NULL AFTER perito_service_receipt_name;
