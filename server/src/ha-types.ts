// Shapes of Home Assistant websocket replies (no runtime imports, shared with the web app types).
export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}

export interface HaArea {
  area_id: string;
  name: string;
  icon?: string | null;
}

export interface HaDevice {
  id: string;
  name: string | null;
  name_by_user: string | null;
  manufacturer: string | null;
  model: string | null;
  area_id: string | null;
  config_entries: string[];
  configuration_url: string | null;
}

export interface HaEntity {
  entity_id: string;
  name: string | null;
  original_name?: string | null;
  platform: string;
  device_id: string | null;
  area_id: string | null;
  config_entry_id: string | null;
  disabled_by: string | null;
  hidden_by: string | null;
  unique_id?: string;
}

export interface HaConfigEntry {
  entry_id: string;
  domain: string;
  title: string;
  state?: string;
  data?: Record<string, unknown>;
}

export interface HaEvent {
  event_type: string;
  data: Record<string, unknown>;
}
