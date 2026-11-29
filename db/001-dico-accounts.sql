CREATE TABLE dico_accounts (
  id uuid PRIMARY KEY,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  nome text NOT NULL,
  tipo text NOT NULL CHECK (tipo IN ('cliente', 'profissional')),
  email text NOT NULL UNIQUE,
  salt text NOT NULL,
  hash text NOT NULL
);

CREATE TABLE dico_professional_profiles (
  account_id uuid PRIMARY KEY REFERENCES dico_accounts (id),
  regiao text NOT NULL,
  servicos text[] NOT NULL,
  whatsapp text NOT NULL,
  sobre text
);

CREATE TABLE dico_projects (
  id uuid PRIMARY KEY,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  obra text NOT NULL,
  nome text NOT NULL,
  cliente uuid NOT NULL REFERENCES dico_accounts (id),
  profissional uuid NOT NULL REFERENCES dico_accounts (id),
  estado text NOT NULL CHECK (estado IN ('pendente', 'andamento', 'recusado', 'finalizado')),
  CHECK (cliente <> profissional),
  UNIQUE (cliente, obra, profissional)
);

CREATE INDEX dico_projects_profissional_idx ON dico_projects (profissional);

CREATE TABLE dico_reviews (
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  project_id uuid NOT NULL REFERENCES dico_projects (id),
  author_id uuid NOT NULL REFERENCES dico_accounts (id),
  target_id uuid NOT NULL REFERENCES dico_accounts (id),
  nota integer NOT NULL CHECK (nota BETWEEN 1 AND 5),
  comentario text NOT NULL,
  CHECK (author_id <> target_id),
  PRIMARY KEY (project_id, author_id)
);

CREATE INDEX dico_reviews_target_idx ON dico_reviews (target_id);

CREATE TABLE dico_sessions (
  hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES dico_accounts (id),
  expires_at timestamptz NOT NULL
);

CREATE INDEX dico_sessions_expires_idx ON dico_sessions (expires_at);
