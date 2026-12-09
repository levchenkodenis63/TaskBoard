-- TaskBoard: одноразовые данные авторизации (ARCHITECTURE.md §3).
-- Миграция только вперёд; 0001_init.sql не изменяется.
-- В таблицах хранятся только хэши/производные значения: токены, cookie,
-- initData и телефоны здесь не сохраняются.

-- OIDC state flow: state одноразовый, привязан к браузеру через cookie,
-- содержит nonce и PKCE code_verifier до завершения callback.
CREATE TABLE auth_flows (
  state_hash TEXT NOT NULL PRIMARY KEY,
  binding_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_path TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Погашение initData Mini App: PK по хэшу подписи делает обмен одноразовым
-- даже при параллельных запросах и перезапуске Worker. exchange_id связывает
-- погашение с вставкой сессии в одном batch: сессия создаётся только для
-- строки, вставленной этим же запросом.
CREATE TABLE used_init_data (
  data_hash TEXT NOT NULL PRIMARY KEY,
  telegram_id TEXT NOT NULL,
  exchange_id TEXT NOT NULL,
  used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Fixed-window счётчик попыток входа: хранится только хэш ключа (IP),
-- сам адрес не сохраняется. Окна старше retention удаляются по ходу работы.
CREATE TABLE auth_rate_limits (
  key_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key_hash, window_start)
);

CREATE INDEX idx_auth_flows_expires_at ON auth_flows (expires_at);

CREATE INDEX idx_used_init_data_expires_at ON used_init_data (expires_at);

CREATE INDEX idx_auth_rate_limits_window_start ON auth_rate_limits (window_start);
