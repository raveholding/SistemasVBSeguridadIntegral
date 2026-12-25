-- ═══════════════════════════════════════════════════════════════════════════
--  Sistemas VB Seguridad · Control de acceso unificado — esquema PostgreSQL
--  Versión en la nube (multi-cliente / SaaS Vincular Business).
--  La instalación local usa el mismo modelo en archivos JSON (data/access-control.json);
--  este esquema permite centralizar varios clientes. Probado con PostgreSQL 15+.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Clientes (cada comercio, gimnasio, estacionamiento, barrio…)
CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text UNIQUE NOT NULL CHECK (slug ~ '^[a-z0-9-]{3,40}$'),   -- rave.vincularbusiness.com.ar
  name          text NOT NULL,
  template      text NOT NULL DEFAULT 'comercio' CHECK (template IN ('comercio','gimnasio','consultorio','oficina','estacionamiento','barrio')),
  brand         jsonb NOT NULL DEFAULT '{}',          -- logo, colores (WCAG AA)
  rules         jsonb NOT NULL DEFAULT '{}',          -- gym, clinic, staff, parking, remote
  timezone      text NOT NULL DEFAULT 'America/Argentina/Salta',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Puntos de acceso
CREATE TYPE access_type AS ENUM ('PEDESTRIAN','VEHICULAR');
CREATE TYPE access_dir  AS ENUM ('ENTRY','EXIT','BIDIRECTIONAL');
CREATE TYPE access_mode AS ENUM ('GENERAL','GYM','CLINIC','STAFF','PARKING','RESIDENTIAL');
CREATE TABLE access_points (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  access_type   access_type NOT NULL DEFAULT 'PEDESTRIAN',
  direction     access_dir  NOT NULL DEFAULT 'BIDIRECTIONAL',
  business_mode access_mode NOT NULL DEFAULT 'GENERAL',
  geo_lat       double precision CHECK (geo_lat BETWEEN -90 AND 90),
  geo_lng       double precision CHECK (geo_lng BETWEEN -180 AND 180),
  geo_radius_m  smallint CHECK (geo_radius_m BETWEEN 10 AND 200),
  relay         jsonb NOT NULL DEFAULT '{"kind":"main"}',  -- {kind: esp32|shelly|shelly2|http|mqtt, url, token_ref, channel}
  pulse_ms      integer NOT NULL DEFAULT 3000 CHECK (pulse_ms BETWEEN 500 AND 10000),
  camera_channel smallint,
  antipassback  boolean NOT NULL DEFAULT false,
  remote_enabled boolean NOT NULL DEFAULT true,
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON access_points (tenant_id);

-- Personas (personal, socios, pacientes, residentes, abonados, clientes, proveedores)
CREATE TABLE people (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  role          text NOT NULL CHECK (role IN ('Dueño','Empleado','Proveedor','Socio','Cliente','Paciente','Residente','Abonado')),
  doc           text,
  phone         text,
  paid_until    date,                 -- cuota / abono
  medical_until date,                 -- apto físico
  schedule      jsonb,                -- franjas propias del personal {0:[{from,to}],…}
  allowed_points uuid[] NOT NULL DEFAULT '{}',   -- vacío = todos
  pin_hash      text,                 -- scrypt
  nfc_uid       text,
  enabled       boolean NOT NULL DEFAULT true,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, nfc_uid)
);
CREATE INDEX ON people (tenant_id, role);

CREATE TABLE person_plates (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plate         text NOT NULL CHECK (plate ~ '^[A-Z0-9]{5,8}$'),
  person_id     uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, plate)
);

-- Passkeys (WebAuthn). Solo la clave pública: la huella nunca sale del celular.
CREATE TABLE webauthn_credentials (
  id            text PRIMARY KEY,                 -- credentialId (base64url)
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id     uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  public_key    bytea NOT NULL,                   -- SPKI DER
  alg           smallint NOT NULL CHECK (alg IN (-7,-257)),
  rp_id         text NOT NULL,
  origin        text NOT NULL,
  sign_count    bigint NOT NULL DEFAULT 0,
  device        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX ON webauthn_credentials (person_id);

-- Desafíos de un solo uso (30 s)
CREATE TABLE webauthn_challenges (
  challenge     text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purpose       text NOT NULL CHECK (purpose IN ('enroll','auth')),
  session_id    text NOT NULL,
  point_id      uuid REFERENCES access_points(id) ON DELETE CASCADE,
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '30 seconds'
);

-- Invitaciones para vincular el celular (un uso, 72 h)
CREATE TABLE access_invites (
  code_hash     text PRIMARY KEY,                 -- sha256 del código
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id     uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);

-- Plantillas faciales (solo personal, con consentimiento; nunca fotos)
CREATE TABLE biometric_profiles (
  person_id     uuid PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  consent_at    timestamptz NOT NULL,
  face_templates jsonb NOT NULL,                  -- 3 a 10 vectores de 128 valores (cifrado en reposo recomendado)
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Turnos (consultorio)
CREATE TABLE appointments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id     uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  starts_at     timestamptz NOT NULL,
  professional  text,
  note          text,
  cancelled     boolean NOT NULL DEFAULT false
);
CREATE INDEX ON appointments (tenant_id, starts_at);

-- Estacionamiento
CREATE TYPE ticket_status AS ENUM ('ACTIVE','PAID','EXITED');
CREATE TABLE parking_tickets (
  id              text NOT NULL,                  -- código corto (6) que ve el conductor
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash      text NOT NULL,                  -- sha256 del token de 128 bits del celular
  plate           text NOT NULL,
  plate_format    text,
  entry_point_id  uuid REFERENCES access_points(id),
  entry_at        timestamptz NOT NULL DEFAULT now(),
  foto_ingreso_url text,
  status          ticket_status NOT NULL DEFAULT 'ACTIVE',
  tarifa_aplicada jsonb NOT NULL,                 -- copia de la tarifa al ingresar
  paid_at         timestamptz,
  monto_cobrado   numeric(12,2) NOT NULL DEFAULT 0,
  payment_method  text CHECK (payment_method IN ('efectivo','tarjeta','transferencia','mercadopago')),
  payment_ref     text,                           -- id de pago de Mercado Pago
  exit_point_id   uuid REFERENCES access_points(id),
  exit_at         timestamptz,
  foto_egreso_url text,
  created_by      text,                           -- celular | lpr | nombre del cajero
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX ON parking_tickets (tenant_id, plate) WHERE status <> 'EXITED';

-- Asistencia del personal (fichaje automático)
CREATE TABLE attendance (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  person_id     uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  at            timestamptz NOT NULL DEFAULT now(),
  direction     text NOT NULL CHECK (direction IN ('in','out')),
  point_id      uuid REFERENCES access_points(id),
  method        text
);
CREATE INDEX ON attendance (tenant_id, at);

-- Registro unificado (encadenado: cada fila guarda el hash de la anterior → se nota si se borra o edita)
CREATE TABLE access_logs (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  at            timestamptz NOT NULL DEFAULT now(),
  point_id      uuid REFERENCES access_points(id),
  person_id     uuid REFERENCES people(id) ON DELETE SET NULL,
  ticket_id     text,
  plate         text,
  method        text NOT NULL,                    -- celular | pin | nfc | patente | ticket | caja | manual | prueba
  direction     text CHECK (direction IN ('in','out')),
  result        text NOT NULL CHECK (result IN ('OK','DENIED','RELAY_FAIL','PAID','ENROLLED')),
  reason        text,
  amount        numeric(12,2),
  photo_url     text,
  prev_hash     text,
  row_hash      text
);
CREATE INDEX ON access_logs (tenant_id, at DESC);

CREATE OR REPLACE FUNCTION access_logs_chain() RETURNS trigger AS $$
BEGIN
  SELECT row_hash INTO NEW.prev_hash FROM access_logs WHERE tenant_id = NEW.tenant_id ORDER BY id DESC LIMIT 1;
  NEW.row_hash := encode(digest(coalesce(NEW.prev_hash,'') || NEW.tenant_id || NEW.at || coalesce(NEW.person_id::text,'') || coalesce(NEW.plate,'') || NEW.method || NEW.result || coalesce(NEW.reason,''), 'sha256'), 'hex');
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER access_logs_chain BEFORE INSERT ON access_logs FOR EACH ROW EXECUTE FUNCTION access_logs_chain();

-- Aislamiento por cliente (Row Level Security): la app fija SET app.tenant_id = '<uuid>' por conexión
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['access_points','people','person_plates','webauthn_credentials','webauthn_challenges','access_invites','biometric_profiles','appointments','parking_tickets','attendance','access_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'')::uuid)', t);
  END LOOP;
END $$;

-- Ocupación del estacionamiento
CREATE VIEW parking_occupancy AS
SELECT t.id AS tenant_id,
       (t.rules->'parking'->>'capacity')::int AS capacity,
       (SELECT count(*) FROM parking_tickets p WHERE p.tenant_id = t.id AND p.status <> 'EXITED') AS tickets_inside
FROM tenants t;
