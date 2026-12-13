import type { ServixConfig } from './types.ts';

export const DEFAULT_CONFIG: ServixConfig = {
  wizard: {
    path: '/c0nfig',
  },
  dashboard: {
    retention_hours: 24,
  },
  servers: [],
};

export const CONFIG_PATH = 'servix.json';
