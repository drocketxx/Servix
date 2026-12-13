/**
 * Dockerfile presets for projects that don't ship their own Dockerfile.
 * A preset is a template that generates a Dockerfile from a few overridable fields.
 */

export interface DockerPresetField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select';
  default: string;
  options?: string[];
  placeholder?: string;
}

export interface DockerPreset {
  id: string;
  name: string;
  description: string;
  fields: DockerPresetField[];
  /** Generate Dockerfile content from the field values. */
  render: (values: Record<string, string>) => string;
}

export const DOCKER_PRESETS: DockerPreset[] = [
  {
    id: 'node',
    name: 'Node.js',
    description: 'Node.js application (npm install + npm start)',
    fields: [
      { key: 'base_image', label: 'Base image', type: 'select', default: 'node:20-alpine', options: ['node:20-alpine', 'node:18-alpine', 'node:16-alpine', 'node:14'] },
      { key: 'port', label: 'Port', type: 'number', default: '3000' },
      { key: 'install_cmd', label: 'Install command', type: 'text', default: 'npm install' },
      { key: 'start_cmd', label: 'Start command', type: 'text', default: 'npm start' },
      { key: 'build_cmd', label: 'Build command (optional)', type: 'text', default: '' },
    ],
    render: (v) => {
      const build = v.build_cmd?.trim();
      return `FROM ${v.base_image || 'node:20-alpine'}
WORKDIR /app
COPY package*.json ./
RUN ${v.install_cmd || 'npm install'}
COPY . .
${build ? `RUN ${build}\n` : ''}EXPOSE ${v.port || '3000'}
CMD ["sh", "-c", "${(v.start_cmd || 'npm start').replace(/"/g, '\\"')}"]
`;
    },
  },
  {
    id: 'python',
    name: 'Python',
    description: 'Python application (pip install + run)',
    fields: [
      { key: 'base_image', label: 'Base image', type: 'select', default: 'python:3.12-slim', options: ['python:3.12-slim', 'python:3.11-slim', 'python:3.10-slim', 'python:3.9-slim'] },
      { key: 'port', label: 'Port', type: 'number', default: '8000' },
      { key: 'install_cmd', label: 'Install command', type: 'text', default: 'pip install -r requirements.txt' },
      { key: 'start_cmd', label: 'Start command', type: 'text', default: 'python app.py' },
    ],
    render: (v) => `FROM ${v.base_image || 'python:3.12-slim'}
WORKDIR /app
COPY requirements.txt ./
RUN ${v.install_cmd || 'pip install -r requirements.txt'}
COPY . .
EXPOSE ${v.port || '8000'}
CMD ["sh", "-c", "${(v.start_cmd || 'python app.py').replace(/"/g, '\\"')}"]
`,
  },
  {
    id: 'static',
    name: 'Static (nginx)',
    description: 'Serve static files with nginx',
    fields: [
      { key: 'port', label: 'Port', type: 'number', default: '80' },
      { key: 'web_root', label: 'Web root folder', type: 'text', default: '/usr/share/nginx/html' },
      { key: 'source_dir', label: 'Source dir to copy', type: 'text', default: '.' },
    ],
    render: (v) => `FROM nginx:alpine
COPY ${v.source_dir || '.'} ${v.web_root || '/usr/share/nginx/html'}
EXPOSE ${v.port || '80'}
`,
  },
];

export function getPreset(id: string): DockerPreset | null {
  return DOCKER_PRESETS.find((p) => p.id === id) ?? null;
}

export function isPresetId(dockerfile: string): boolean {
  return dockerfile.startsWith('preset:');
}

export function presetId(dockerfile: string): string {
  return dockerfile.replace(/^preset:/, '');
}
