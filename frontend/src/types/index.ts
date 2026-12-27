// Shared type definitions for Meridian frontend

export interface ModuleStatus {
  status: string;
  variant?: string;
  missing?: string[];
  waiting_on?: string[] | null;
}

export interface Subject {
  id: string;
  has_preprocessed: boolean;
  pending_tractograms: number;
  modules?: Record<string, ModuleStatus>;
  created_at?: number;
  modified_at?: number;
}

export interface MenuItem {
  index: number;
  label: string;
  modules: string[];
}

export interface ModuleOption {
  type: 'choice' | 'input' | 'multi-select';
  label?: string;
  choices?: { value: string; label: string; meta?: string }[];
  placeholder?: string;
  default?: string | string[];
  description?: string;
}

export interface RunInfo {
  run_id: string;
  status: 'queued' | 'running' | 'completed' | 'error' | 'cancelled';
  subject: string;
  modules: string[];
  algorithm?: string;
  module_progress?: Array<{
    module: string;
    status: string;
    elapsed?: number;
  }>;
  started?: number;
  queue_position?: number;
  elapsed?: number;
}

export interface NotificationProps {
  id: string;
  type: 'success' | 'error' | 'warning' | 'info';
  message: string;
  duration?: number;
}

export type ViewType = 'home' | 'subjects' | 'add-subject' | 'recap' | 'detail' | 'viz' | 'analysis' | 'longitudinal' | 'settings';
