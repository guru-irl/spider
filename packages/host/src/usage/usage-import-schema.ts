export const USAGE_IMPORT_SCHEMA: string = `
CREATE TABLE usage_import_peer (
  peer TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, generation TEXT NOT NULL,
  enrollment TEXT NOT NULL, request_id TEXT NOT NULL, request TEXT NOT NULL,
  stage TEXT NOT NULL, active TEXT, through INTEGER, highest INTEGER NOT NULL DEFAULT 0,
  known_through INTEGER NOT NULL DEFAULT 0,
  last_success INTEGER, failure TEXT, CHECK (through IS NULL OR through<=highest),
  CHECK ((active IS NULL) = (through IS NULL)), CHECK ((through IS NULL) = (last_success IS NULL))
);

CREATE INDEX usage_import_stream ON usage_import_peer(source,generation,through);

CREATE TABLE usage_import_receipt (
  id TEXT PRIMARY KEY NOT NULL, enrollment TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL
);

CREATE TABLE usage_import_version (
  source TEXT NOT NULL, generation TEXT NOT NULL, revision INTEGER NOT NULL,
  kind TEXT NOT NULL, key TEXT NOT NULL, fact TEXT,
  refs INTEGER NOT NULL DEFAULT 1 CHECK (refs>=0),
  PRIMARY KEY (source, generation, revision)
);
CREATE INDEX usage_import_history ON usage_import_version(source, generation, kind, key, revision);
CREATE TABLE usage_import_storage(source TEXT PRIMARY KEY NOT NULL, records INTEGER NOT NULL CHECK(records>0));
CREATE TRIGGER usage_import_storage_insert AFTER INSERT ON usage_import_version BEGIN
  INSERT INTO usage_import_storage(source,records) VALUES(NEW.source,1)
    ON CONFLICT(source) DO UPDATE SET records=records+1;
END;
CREATE TRIGGER usage_import_storage_delete AFTER DELETE ON usage_import_version BEGIN
  DELETE FROM usage_import_storage WHERE source=OLD.source AND records=1;
  UPDATE usage_import_storage SET records=records-1 WHERE source=OLD.source AND records>1;
END;

-- Only revisions displaced from every head enter the projection writer's queue.
CREATE INDEX usage_import_unlinked ON usage_import_version(source,generation,revision) WHERE refs=0;

-- Snapshot pages build a new image. Delta pages edit the current image but
-- retain the published revision until the whole batch advances through.
CREATE TABLE usage_import_head (
  image TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  latest INTEGER NOT NULL, previous INTEGER,
  PRIMARY KEY (image, kind, key)
) WITHOUT ROWID;
CREATE TABLE usage_import_retired (
  image TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, generation TEXT NOT NULL
);
CREATE TRIGGER usage_import_release AFTER DELETE ON usage_import_head BEGIN
  UPDATE usage_import_version SET refs=refs-1
    WHERE (source,generation)=(SELECT source,generation FROM usage_import_retired WHERE image=OLD.image)
      AND revision IN (OLD.latest,OLD.previous);
  DELETE FROM usage_import_retired WHERE image=OLD.image AND NOT EXISTS
    (SELECT 1 FROM usage_import_head WHERE image=OLD.image);
END;

CREATE VIEW usage_import_active AS
  SELECT p.peer,p.source,p.generation,h.kind,h.key,v.revision,v.fact
  FROM usage_import_peer p JOIN usage_import_head h ON h.image=p.active
  JOIN usage_import_version v ON v.source=p.source AND v.generation=p.generation
    AND v.revision=CASE WHEN h.latest<=p.through THEN h.latest ELSE h.previous END
  WHERE v.fact IS NOT NULL;
`;
