import type { GitWtConfig, PortsConfig } from "../../src/types.js";

export const DEFAULT_PORTS_CONFIG: PortsConfig = {
  enabled: true,
  basePort: 3000,
  increment: 100,
  envVars: ["PORT", "WS_PORT"],
};

export const MINIMAL_CONFIG: GitWtConfig = {
  worktreeDir: "../{repo}--{branch}",
  files: [],
  ports: { enabled: false, basePort: 3000, increment: 100, envVars: [] },
  postCreate: [],
};

export const FULL_CONFIG: GitWtConfig = {
  worktreeDir: "../{repo}--{branch}",
  files: [
    { pattern: ".env", strategy: "copy" },
    { pattern: ".env.*", strategy: "copy" },
    { pattern: "apps/*/.env*", strategy: "copy" },
    { pattern: ".vscode", strategy: "symlink" },
  ],
  ports: DEFAULT_PORTS_CONFIG,
  postCreate: ["{pm} install"],
};

export const SAMPLE_ENV_CONTENT = `# App config
PORT=3000
WS_PORT=4001
DATABASE_URL=postgres://localhost:5432/mydb
REDIS_URL=redis://localhost:6379
`;

export const SAMPLE_ENV_LOCAL = `SECRET_KEY=abc123
PORT=3000
`;

export const SAMPLE_ENV_WITH_URLS = `WS_PORT=4001
REALTIME_URL=http://localhost:4001
NEXT_PUBLIC_REALTIME_WS_URL=ws://localhost:4001
GMAIL_REDIRECT_URI=http://localhost:3000/api/cb
`;
