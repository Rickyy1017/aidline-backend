ALTER TABLE pledges DROP CONSTRAINT pledges_status_check;
ALTER TABLE pledges
  ADD CONSTRAINT pledges_status_check
  CHECK (status IN ('active', 'pulled', 'skipped', 'settled', 'cancelled'));
