-- media-wishlist-service's item table, written by hand (generating it from
-- spec/entities/item.yaml is out of scope). Run as the table owner. The
-- service logs in as :service_login, which owns nothing.
--
-- tenant_id defaults to the transaction's tenant, so handlers never name it.
-- Kind and status hold the entity spec's own values, in lower case.

CREATE TABLE item (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  title text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('movie', 'show', 'game')),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'searching', 'obtaining', 'obtained')),
  PRIMARY KEY (tenant_id, id),
  -- entities.item.identity: the same title is the same item, within a tenant.
  CONSTRAINT item_title_key UNIQUE (tenant_id, title)
);

ALTER TABLE item ENABLE ROW LEVEL SECURITY;
ALTER TABLE item FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_wall ON item AS RESTRICTIVE
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON item USING (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON item TO :service_login;
