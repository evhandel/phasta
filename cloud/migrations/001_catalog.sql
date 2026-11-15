CREATE TABLE tracks (
    id text PRIMARY KEY,
    name text NOT NULL
);
CREATE TABLE configurations (
    id text PRIMARY KEY,
    track_id text NOT NULL REFERENCES tracks(id),
    name text NOT NULL,
    UNIQUE(track_id, name)
);
INSERT INTO tracks VALUES ('pomposa', 'Pomposa'), ('rus', 'RUS'), ('rim', 'RIM');
INSERT INTO configurations VALUES ('pomposa-k2','pomposa','K2'), ('rus-right','rus','right'), ('rim-sport','rim','sport');

CREATE TABLE publications (
    id uuid PRIMARY KEY,
    owner_subject text NOT NULL,
    request_id uuid NOT NULL,
    manifest_sha256 char(64) NOT NULL,
    configuration_id text NOT NULL REFERENCES configurations(id),
    nickname text NOT NULL,
    state text NOT NULL CHECK (state IN ('draft','published','withdrawn')),
    published_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_subject, request_id)
);
CREATE INDEX published_by_configuration ON publications(configuration_id, published_at DESC, id)
    WHERE state='published';
CREATE TABLE laps (
    publication_id uuid NOT NULL REFERENCES publications(id),
    lap integer NOT NULL CHECK(lap > 0),
    sha256 char(64) NOT NULL,
    size integer NOT NULL CHECK(size BETWEEN 1 AND 262144),
    duration_ms bigint,
    has_rpm boolean,
    PRIMARY KEY(publication_id, lap)
);
